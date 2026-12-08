/**
 * Integration tests for `close_market`.
 *
 * One timeline, like bet_vault.ts: the markets are opened in `before`, then
 * the chain clock is driven past their expiry with `advanceChainTo` (surfpool
 * produces a block per transaction). Runs after bet_vault.ts, so every
 * timestamp is read from the chain clock, never from `Date.now()`.
 *
 * Market M: Alice (authority) and Bob provide liquidity, Carol buys YES, Dave
 * buys NO; YES wins. close_market must refuse until every winning token is
 * redeemed and every LP position has nothing left to claim, then return the
 * Market + vault rent and sweep the vault's rounding dust. Dave never redeems
 * his (worthless) NO tokens, which must not block the close.
 * Market E: never funded; it closes with no LP positions at all.
 */

import * as anchor from "@anchor-lang/core";
import { Program } from "@anchor-lang/core";
import { PmAmm } from "../../target/types/pm_amm";
import {
  PublicKey,
  SystemProgram,
  Keypair,
  Transaction,
  ComputeBudgetProgram,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createMint,
  getAccount,
  getMint,
  getOrCreateAssociatedTokenAccount,
  mintTo,
} from "@solana/spl-token";
import { assert } from "chai";

const METAPLEX = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const PROTOCOL_DAO = new PublicKey("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");
const MARKET_SECS = 330; // initialize_market needs end_ts > now + 300
const ONE = 1_000_000; // 1 USDC (6 dp)
const DUST = 100; // raw units tolerated as rounding dust
const CU = ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const u64 = (n: number) => new anchor.BN(n).toArrayLike(Buffer, "le", 8);
const pda = (seeds: Buffer[], programId: PublicKey) =>
  PublicKey.findProgramAddressSync(seeds, programId)[0];
const byAddress = (a: PublicKey, b: PublicKey) => Buffer.compare(a.toBuffer(), b.toBuffer());

type User = { kp: Keypair; usdc: PublicKey };

describe("close_market", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.pmAmm as Program<PmAmm>;
  const conn = provider.connection;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const m = program.methods as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const payer = (provider.wallet as any).payer as Keypair;
  const pid = program.programId;

  let usdcMint: PublicKey;
  let daoUsdc: PublicKey;
  let alice: User, bob: User, carol: User, dave: User, mallory: User;
  let nextId = Math.floor(Math.random() * 1e9) + 9_000_000_000;
  let marketEnd = 0;
  let mId = 0;
  let market: PublicKey; // M: funded and traded
  let empty: PublicKey; // E: never funded

  // ---------------------------------------------------------------- helpers

  const marketPdas = (mk: PublicKey) => {
    const yesMint = pda([Buffer.from("yes_mint"), mk.toBuffer()], pid);
    const noMint = pda([Buffer.from("no_mint"), mk.toBuffer()], pid);
    const meta = (mint: PublicKey) =>
      pda([Buffer.from("metadata"), METAPLEX.toBuffer(), mint.toBuffer()], METAPLEX);
    return {
      yesMint,
      noMint,
      vault: pda([Buffer.from("vault"), mk.toBuffer()], pid),
      yesMetadata: meta(yesMint),
      noMetadata: meta(noMint),
    };
  };
  const lpPda = (mk: PublicKey, owner: PublicKey) =>
    pda([Buffer.from("lp"), mk.toBuffer(), owner.toBuffer()], pid);
  const bal = async (acct: PublicKey) => {
    try {
      return Number((await getAccount(conn, acct)).amount);
    } catch {
      return 0;
    }
  };

  /** Owner's ATA, created if missing (retries: surfpool can lag one read). */
  async function ata(mint: PublicKey, owner: PublicKey): Promise<PublicKey> {
    for (let i = 0; ; i++) {
      try {
        return (
          await getOrCreateAssociatedTokenAccount(conn, payer, mint, owner, true, "confirmed", {
            commitment: "confirmed",
          })
        ).address;
      } catch (e) {
        if (i >= 4) throw e;
        await sleep(400);
      }
    }
  }

  async function mkUser(): Promise<User> {
    const kp = Keypair.generate();
    const sig = await conn.requestAirdrop(kp.publicKey, 20 * LAMPORTS_PER_SOL);
    await conn.confirmTransaction(sig, "confirmed");
    const usdc = await ata(usdcMint, kp.publicKey);
    await mintTo(conn, payer, usdcMint, usdc, payer, 1_000 * ONE);
    return { kp, usdc };
  }

  async function chainNow(): Promise<number> {
    const info = await conn.getAccountInfo(anchor.web3.SYSVAR_CLOCK_PUBKEY);
    if (!info) throw new Error("clock sysvar unavailable");
    return Number(info.data.readBigInt64LE(32));
  }

  /** Mint blocks with throwaway transfers until the chain clock reaches `ts`. */
  async function advanceChainTo(ts: number) {
    for (let now = await chainNow(); now < ts; now = await chainNow()) {
      const { blockhash } = await conn.getLatestBlockhash();
      await Promise.all(
        Array.from({ length: 25 }, () => {
          const tx = new Transaction().add(
            SystemProgram.transfer({
              fromPubkey: payer.publicKey,
              toPubkey: Keypair.generate().publicKey,
              lamports: 1,
            }),
          );
          tx.recentBlockhash = blockhash;
          tx.feePayer = payer.publicKey;
          tx.sign(payer);
          return conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
        }),
      );
      await sleep(300);
    }
  }

  async function expectErr(p: Promise<unknown>, code: string) {
    try {
      await p;
    } catch (e) {
      assert.include(String(e), code);
      return;
    }
    assert.fail(`expected ${code}`);
  }

  const initMarket = (id: number, end: number, name: string) => {
    const mk = pda([Buffer.from("market"), u64(id)], pid);
    const p = marketPdas(mk);
    return m
      .initializeMarket(new anchor.BN(id), new anchor.BN(end), name, 0)
      .accountsPartial({
        authority: alice.kp.publicKey,
        market: mk,
        collateralMint: usdcMint,
        yesMint: p.yesMint,
        noMint: p.noMint,
        vault: p.vault,
        yesMetadata: p.yesMetadata,
        noMetadata: p.noMetadata,
        tokenMetadataProgram: METAPLEX,
        systemProgram: SystemProgram.programId,
        tokenProgram: TOKEN_PROGRAM_ID,
        rent: anchor.web3.SYSVAR_RENT_PUBKEY,
      })
      .signers([alice.kp])
      .rpc();
  };

  const deposit = (u: User, mk: PublicKey, usd: number) =>
    m
      .depositLiquidity(new anchor.BN(usd * ONE))
      .accountsPartial({
        signer: u.kp.publicKey,
        market: mk,
        collateralMint: usdcMint,
        vault: marketPdas(mk).vault,
        userCollateral: u.usdc,
        lpPosition: lpPda(mk, u.kp.publicKey),
        systemProgram: SystemProgram.programId,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .preInstructions([CU])
      .signers([u.kp])
      .rpc();

  async function buy(u: User, mk: PublicKey, side: "yes" | "no", usd: number) {
    const p = marketPdas(mk);
    await m
      .swap(
        side === "yes" ? { usdcToYes: {} } : { usdcToNo: {} },
        new anchor.BN(usd * ONE),
        new anchor.BN(0),
      )
      .accountsPartial({
        signer: u.kp.publicKey,
        market: mk,
        collateralMint: usdcMint,
        yesMint: p.yesMint,
        noMint: p.noMint,
        vault: p.vault,
        userCollateral: u.usdc,
        userYes: await ata(p.yesMint, u.kp.publicKey),
        userNo: await ata(p.noMint, u.kp.publicKey),
        daoUsdc,
        creatorUsdc: alice.usdc,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .preInstructions([CU])
      .signers([u.kp])
      .rpc();
  }

  const resolveYes = (mk: PublicKey) =>
    m
      .resolveMarket({ yes: {} })
      .accountsPartial({ signer: alice.kp.publicKey, market: mk })
      .preInstructions([CU])
      .signers([alice.kp])
      .rpc();

  async function claimResiduals(u: User, mk: PublicKey) {
    const p = marketPdas(mk);
    await m
      .claimLpResiduals()
      .accountsPartial({
        signer: u.kp.publicKey,
        market: mk,
        yesMint: p.yesMint,
        noMint: p.noMint,
        lpPosition: lpPda(mk, u.kp.publicKey),
        userYes: await ata(p.yesMint, u.kp.publicKey),
        userNo: await ata(p.noMint, u.kp.publicKey),
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .preInstructions([CU])
      .signers([u.kp])
      .rpc();
  }

  async function claimWinnings(u: User, mk: PublicKey) {
    const p = marketPdas(mk);
    await m
      .claimWinnings(new anchor.BN(0))
      .accountsPartial({
        signer: u.kp.publicKey,
        market: mk,
        collateralMint: usdcMint,
        yesMint: p.yesMint,
        noMint: p.noMint,
        vault: p.vault,
        userYes: await ata(p.yesMint, u.kp.publicKey),
        userNo: await ata(p.noMint, u.kp.publicKey),
        userCollateral: u.usdc,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([u.kp])
      .rpc();
  }

  /** close_market signed by `signer`, with `lps` (sorted) as remaining accounts. */
  const closeMarket = (signer: User, mk: PublicKey, lps: PublicKey[], recipient: PublicKey) => {
    const p = marketPdas(mk);
    return m
      .closeMarket()
      .accountsPartial({
        signer: signer.kp.publicKey,
        market: mk,
        yesMint: p.yesMint,
        noMint: p.noMint,
        vault: p.vault,
        collateralDestination: signer.usdc,
        recipient,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .remainingAccounts(
        [...lps].sort(byAddress).map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })),
      )
      .preInstructions([CU])
      .signers([signer.kp])
      .rpc();
  };

  const lpsOf = (mk: PublicKey) => [lpPda(mk, alice.kp.publicKey), lpPda(mk, bob.kp.publicKey)];

  // ------------------------------------------------------------------ setup

  before(async () => {
    usdcMint = await createMint(conn, payer, payer.publicKey, null, 6);
    daoUsdc = await ata(usdcMint, PROTOCOL_DAO);
    [alice, bob, carol, dave, mallory] = await Promise.all([
      mkUser(),
      mkUser(),
      mkUser(),
      mkUser(),
      mkUser(),
    ]);
    marketEnd = (await chainNow()) + MARKET_SECS;

    mId = nextId++;
    market = pda([Buffer.from("market"), u64(mId)], pid);
    await initMarket(mId, marketEnd, "close_market test");
    await deposit(alice, market, 100);
    await deposit(bob, market, 50);
    await buy(carol, market, "yes", 20);
    await buy(dave, market, "no", 5);

    const eId = nextId++;
    empty = pda([Buffer.from("market"), u64(eId)], pid);
    await initMarket(eId, marketEnd, "close_market empty");
  });

  // ------------------------------------------------------------------ tests

  it("rejects close_market before resolution", async () => {
    await expectErr(
      closeMarket(alice, market, lpsOf(market), alice.kp.publicKey),
      "MarketNotResolved",
    );
  });

  it("rejects close_market by a non-authority", async () => {
    await advanceChainTo(marketEnd + 1);
    await resolveYes(market);
    await expectErr(
      closeMarket(mallory, market, lpsOf(market), mallory.kp.publicKey),
      "Unauthorized",
    );
  });

  it("rejects close_market while winning tokens are outstanding", async () => {
    assert.isAbove(Number((await getMint(conn, marketPdas(market).yesMint)).supply), 0);
    await expectErr(
      closeMarket(alice, market, lpsOf(market), alice.kp.publicKey),
      "MarketHasOpenClaims",
    );
  });

  it("rejects close_market while an LP can still claim winning tokens", async () => {
    await claimWinnings(carol, market);
    assert.equal(Number((await getMint(conn, marketPdas(market).yesMint)).supply), 0);
    await expectErr(
      closeMarket(alice, market, lpsOf(market), alice.kp.publicKey),
      "MarketHasOpenClaims",
    );
    // Alice settles; Bob still has his share of the pool to claim.
    await claimResiduals(alice, market);
    await claimWinnings(alice, market);
    await expectErr(
      closeMarket(alice, market, lpsOf(market), alice.kp.publicKey),
      "MarketHasOpenClaims",
    );
  });

  it("rejects close_market when an LP position is left out", async () => {
    await claimResiduals(bob, market);
    await claimWinnings(bob, market);
    const onlyAlice = [lpPda(market, alice.kp.publicKey)];
    await expectErr(
      closeMarket(alice, market, onlyAlice, alice.kp.publicKey),
      "InvalidLpPositions",
    );
  });

  it("closes the market: rent to the recipient, dust to the authority", async () => {
    const p = marketPdas(market);
    const recipient = Keypair.generate().publicKey;
    const rent = (await conn.getBalance(market)) + (await conn.getBalance(p.vault));
    const dust = await bal(p.vault);
    assert.isAtMost(dust, DUST, "only rounding dust is left");
    // Dave never redeemed his NO: losing tokens don't block the close.
    assert.isAbove(Number((await getMint(conn, p.noMint)).supply), 0);
    const usdcBefore = await bal(alice.usdc);

    await closeMarket(alice, market, lpsOf(market), recipient);

    assert.equal(await conn.getBalance(recipient), rent, "Market + vault rent returned");
    assert.isNull(await conn.getAccountInfo(market), "market closed");
    assert.isNull(await conn.getAccountInfo(p.vault), "vault closed");
    assert.equal((await bal(alice.usdc)) - usdcBefore, dust, "dust swept");
    assert.isNotNull(await conn.getAccountInfo(p.yesMint), "mints stay");
  });

  it("a closed market's id cannot be re-initialized", async () => {
    await expectErr(initMarket(mId, (await chainNow()) + MARKET_SECS, "again"), "already in use");
  });

  it("closes a market that never had liquidity (no LP positions)", async () => {
    await resolveYes(empty);
    const recipient = Keypair.generate().publicKey;
    await closeMarket(alice, empty, [], recipient);
    assert.isNull(await conn.getAccountInfo(empty), "market closed");
    assert.isAbove(await conn.getBalance(recipient), 0);
  });
});
