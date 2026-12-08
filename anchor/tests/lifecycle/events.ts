/**
 * Integration tests for the binary-market events (`src/events.rs`).
 *
 * Walks one market through its whole life and decodes the events of each
 * transaction from its logs with Anchor's EventParser, checking them against
 * the balances and the Market account. Needs the market to expire, so it
 * lives in tests/lifecycle and drives the chain clock like bet_vault.ts.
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
  getOrCreateAssociatedTokenAccount,
  mintTo,
} from "@solana/spl-token";
import { assert } from "chai";

const METAPLEX = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const PROTOCOL_DAO = new PublicKey("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");
const MARKET_SECS = 330; // initialize_market needs end_ts > now + 300
const ONE = 1_000_000; // 1 USDC (6 dp)
const CU = ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const u64 = (n: number) => new anchor.BN(n).toArrayLike(Buffer, "le", 8);
const pda = (seeds: Buffer[], programId: PublicKey) =>
  PublicKey.findProgramAddressSync(seeds, programId)[0];

type User = { kp: Keypair; usdc: PublicKey };

describe("events", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.pmAmm as Program<PmAmm>;
  const conn = provider.connection;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const m = program.methods as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const payer = (provider.wallet as any).payer as Keypair;
  const pid = program.programId;
  const parser = new anchor.EventParser(pid, program.coder);

  let usdcMint: PublicKey;
  let daoUsdc: PublicKey;
  let alice: User, carol: User;
  let marketEnd = 0;
  const marketId = Math.floor(Math.random() * 1e9) + 11_000_000_000;
  const market = pda([Buffer.from("market"), u64(marketId)], pid);
  const yesMint = pda([Buffer.from("yes_mint"), market.toBuffer()], pid);
  const noMint = pda([Buffer.from("no_mint"), market.toBuffer()], pid);
  const vault = pda([Buffer.from("vault"), market.toBuffer()], pid);
  const lpPosition = (owner: PublicKey) =>
    pda([Buffer.from("lp"), market.toBuffer(), owner.toBuffer()], pid);
  const meta = (mint: PublicKey) =>
    pda([Buffer.from("metadata"), METAPLEX.toBuffer(), mint.toBuffer()], METAPLEX);

  // ---------------------------------------------------------------- helpers

  const bal = async (acct: PublicKey) => {
    try {
      return Number((await getAccount(conn, acct)).amount);
    } catch {
      return 0;
    }
  };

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

  /** The single pm_amm event a transaction emitted, as decoded by Anchor. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function eventOf(sig: string, name: string): Promise<any> {
    for (let i = 0; ; i++) {
      const tx = await conn.getTransaction(sig, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      if (tx?.meta?.logMessages) {
        const events = [...parser.parseLogs(tx.meta.logMessages)];
        assert.equal(events.length, 1, `one event in ${sig}`);
        assert.equal(events[0].name, name);
        return events[0].data;
      }
      if (i >= 10) throw new Error(`transaction ${sig} not found`);
      await sleep(400);
    }
  }

  const eqKey = (a: PublicKey, b: PublicKey, what: string) =>
    assert.ok(a.equals(b), `${what}: ${a.toBase58()} != ${b.toBase58()}`);
  const eqNum = (a: anchor.BN, b: anchor.BN | number, what: string) =>
    assert.equal(a.toString(), b.toString(), what);

  async function swap(u: User, dir: object, amountIn: number) {
    return m
      .swap(dir, new anchor.BN(amountIn), new anchor.BN(0))
      .accountsPartial({
        signer: u.kp.publicKey,
        market,
        collateralMint: usdcMint,
        yesMint,
        noMint,
        vault,
        userCollateral: u.usdc,
        userYes: await ata(yesMint, u.kp.publicKey),
        userNo: await ata(noMint, u.kp.publicKey),
        daoUsdc,
        creatorUsdc: alice.usdc,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .preInstructions([CU])
      .signers([u.kp])
      .rpc({ commitment: "confirmed" });
  }

  // ------------------------------------------------------------------ setup

  before(async () => {
    usdcMint = await createMint(conn, payer, payer.publicKey, null, 6);
    daoUsdc = await ata(usdcMint, PROTOCOL_DAO);
    [alice, carol] = await Promise.all([mkUser(), mkUser()]);
    marketEnd = (await chainNow()) + MARKET_SECS;
  });

  // ------------------------------------------------------------------ tests

  it("initialize_market emits MarketInitialized", async () => {
    const sig = await m
      .initializeMarket(new anchor.BN(marketId), new anchor.BN(marketEnd), "Events market", 3000)
      .accountsPartial({
        authority: alice.kp.publicKey,
        market,
        collateralMint: usdcMint,
        yesMint,
        noMint,
        vault,
        yesMetadata: meta(yesMint),
        noMetadata: meta(noMint),
        tokenMetadataProgram: METAPLEX,
        systemProgram: SystemProgram.programId,
        tokenProgram: TOKEN_PROGRAM_ID,
        rent: anchor.web3.SYSVAR_RENT_PUBKEY,
      })
      .signers([alice.kp])
      .rpc({ commitment: "confirmed" });
    const e = await eventOf(sig, "marketInitialized");
    eqKey(e.market, market, "market");
    eqNum(e.marketId, marketId, "market_id");
    eqKey(e.authority, alice.kp.publicKey, "authority");
    eqKey(e.collateralMint, usdcMint, "collateral_mint");
    eqKey(e.yesMint, yesMint, "yes_mint");
    eqKey(e.noMint, noMint, "no_mint");
    eqNum(e.endTs, marketEnd, "end_ts");
    assert.equal(e.initialPriceBps, 3000);
    eqKey(e.group, PublicKey.default, "group");
    assert.equal(e.name, "Events market");
  });

  it("deposit_liquidity emits LiquidityDeposited", async () => {
    const sig = await m
      .depositLiquidity(new anchor.BN(100 * ONE))
      .accountsPartial({
        signer: alice.kp.publicKey,
        market,
        collateralMint: usdcMint,
        vault,
        userCollateral: alice.usdc,
        lpPosition: lpPosition(alice.kp.publicKey),
        systemProgram: SystemProgram.programId,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .preInstructions([CU])
      .signers([alice.kp])
      .rpc({ commitment: "confirmed" });
    const e = await eventOf(sig, "liquidityDeposited");
    const mk = await program.account.market.fetch(market, "confirmed");
    const lp = await program.account.lpPosition.fetch(lpPosition(alice.kp.publicKey), "confirmed");
    eqKey(e.market, market, "market");
    eqKey(e.owner, alice.kp.publicKey, "owner");
    eqNum(e.amount, 100 * ONE, "amount");
    eqNum(e.shares, lp.shares, "shares");
    eqNum(e.excessYes, lp.excessYes, "excess_yes");
    eqNum(e.excessNo, lp.excessNo, "excess_no");
    eqNum(e.totalLpShares, mk.totalLpShares, "total_lp_shares");
    eqNum(e.reserveYes, mk.reserveYes, "reserve_yes");
    eqNum(e.reserveNo, mk.reserveNo, "reserve_no");
  });

  it("swap emits Swapped with the trader, the fee and the post-trade pool", async () => {
    const userYes = await ata(yesMint, carol.kp.publicKey);
    const before = await bal(userYes);
    const sig = await swap(carol, { usdcToYes: {} }, 10 * ONE);
    const e = await eventOf(sig, "swapped");
    const mk = await program.account.market.fetch(market, "confirmed");
    eqKey(e.market, market, "market");
    eqKey(e.trader, carol.kp.publicKey, "trader");
    assert.deepEqual(e.direction, { usdcToYes: {} });
    eqNum(e.amountIn, 10 * ONE, "amount_in");
    eqNum(e.amountOut, (await bal(userYes)) - before, "amount_out");
    eqNum(e.fee, (10 * ONE * 200) / 10_000, "fee (2%)");
    eqNum(e.reserveYes, mk.reserveYes, "reserve_yes");
    eqNum(e.reserveNo, mk.reserveNo, "reserve_no");
    // price_yes is I80F48 bits: 2^48 = 1.0. Buying YES from 30% moves it up.
    const price = Number(BigInt(e.priceYes.toString())) / 2 ** 48;
    assert.isAbove(price, 0.3);
    assert.isBelow(price, 1);
  });

  it("redeem_pair emits PairRedeemed", async () => {
    await swap(carol, { usdcToNo: {} }, 5 * ONE);
    const sig = await m
      .redeemPair(new anchor.BN(ONE))
      .accountsPartial({
        signer: carol.kp.publicKey,
        market,
        collateralMint: usdcMint,
        yesMint,
        noMint,
        vault,
        userYes: await ata(yesMint, carol.kp.publicKey),
        userNo: await ata(noMint, carol.kp.publicKey),
        userCollateral: carol.usdc,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([carol.kp])
      .rpc({ commitment: "confirmed" });
    const e = await eventOf(sig, "pairRedeemed");
    eqKey(e.market, market, "market");
    eqKey(e.owner, carol.kp.publicKey, "owner");
    eqNum(e.amount, ONE, "amount");
  });

  const lpAccounts = async () => ({
    signer: alice.kp.publicKey,
    market,
    yesMint,
    noMint,
    lpPosition: lpPosition(alice.kp.publicKey),
    userYes: await ata(yesMint, alice.kp.publicKey),
    userNo: await ata(noMint, alice.kp.publicKey),
    tokenProgram: TOKEN_PROGRAM_ID,
  });

  it("claim_lp_residuals emits LpResidualsClaimed", async () => {
    const a = await lpAccounts();
    const [yes0, no0] = [await bal(a.userYes), await bal(a.userNo)];
    const sig = await m
      .claimLpResiduals()
      .accountsPartial(a)
      .preInstructions([CU])
      .signers([alice.kp])
      .rpc({ commitment: "confirmed" });
    const e = await eventOf(sig, "lpResidualsClaimed");
    eqKey(e.owner, alice.kp.publicKey, "owner");
    eqNum(e.yesAmount, (await bal(a.userYes)) - yes0, "yes_amount");
    eqNum(e.noAmount, (await bal(a.userNo)) - no0, "no_amount");
  });

  it("withdraw_liquidity emits LiquidityWithdrawn", async () => {
    const a = await lpAccounts();
    const [yes0, no0] = [await bal(a.userYes), await bal(a.userNo)];
    const lp = await program.account.lpPosition.fetch(a.lpPosition, "confirmed");
    const half = new anchor.BN(lp.shares.toString()).divn(2);
    const sig = await m
      .withdrawLiquidity(half)
      .accountsPartial({ ...a, collateralMint: usdcMint })
      .preInstructions([CU])
      .signers([alice.kp])
      .rpc({ commitment: "confirmed" });
    const e = await eventOf(sig, "liquidityWithdrawn");
    const mk = await program.account.market.fetch(market, "confirmed");
    eqKey(e.owner, alice.kp.publicKey, "owner");
    eqNum(e.shares, half, "shares");
    eqNum(e.yesAmount, (await bal(a.userYes)) - yes0, "yes_amount");
    eqNum(e.noAmount, (await bal(a.userNo)) - no0, "no_amount");
    eqNum(e.totalLpShares, mk.totalLpShares, "total_lp_shares");
    eqNum(e.reserveYes, mk.reserveYes, "reserve_yes");
    eqNum(e.reserveNo, mk.reserveNo, "reserve_no");
  });

  it("resolve_market emits MarketResolved", async () => {
    await advanceChainTo(marketEnd + 1);
    const sig = await m
      .resolveMarket({ yes: {} })
      .accountsPartial({ signer: alice.kp.publicKey, market })
      .preInstructions([CU])
      .signers([alice.kp])
      .rpc({ commitment: "confirmed" });
    const e = await eventOf(sig, "marketResolved");
    eqKey(e.market, market, "market");
    assert.deepEqual(e.winningSide, { yes: {} });
  });

  it("claim_winnings emits WinningsClaimed", async () => {
    const userYes = await ata(yesMint, carol.kp.publicKey);
    const userNo = await ata(noMint, carol.kp.publicKey);
    const [yes, no, usdc0] = [await bal(userYes), await bal(userNo), await bal(carol.usdc)];
    const sig = await m
      .claimWinnings(new anchor.BN(0))
      .accountsPartial({
        signer: carol.kp.publicKey,
        market,
        collateralMint: usdcMint,
        yesMint,
        noMint,
        vault,
        userYes,
        userNo,
        userCollateral: carol.usdc,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([carol.kp])
      .rpc({ commitment: "confirmed" });
    const e = await eventOf(sig, "winningsClaimed");
    eqKey(e.owner, carol.kp.publicKey, "owner");
    eqNum(e.payout, yes, "payout = YES burned");
    eqNum(e.payout, (await bal(carol.usdc)) - usdc0, "payout = USDC received");
    eqNum(e.losingBurned, no, "losing_burned");
  });
});
