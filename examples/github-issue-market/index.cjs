// pm-AMM example: a prediction market on a public GitHub issue.
//
//   npm install && node index.cjs <issue-url> [--days 7] [--deposit 25] [--send]
//   (deps: @pm-amm/sdk @solana/web3.js @anchor-lang/core @solana/spl-token)
//
// The idea (see README.md): encode the resolution rule in the market name, so
// the market itself says which public issue decides it. A market named
// "deadline:owner/repo#12" answers "will that issue close by the deadline?".
//
// Default mode is a dry run: it prints the exact market it would create and
// what an operator has to do at expiry, without spending anything. Pass
// --send to actually create the market on Solana devnet.
//
// CommonJS on purpose: @anchor-lang/core is CJS, so the SDK's ESM build fails
// under raw Node (named `BN` import). Use require(), or a bundler.

const fs = require("fs");
const { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
const { PmAmmClient, decodeName } = require("@pm-amm/sdk");

const RPC = process.env.RPC_URL || "https://api.devnet.solana.com";
const APP = "https://pm-amm-devnet.vercel.app";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"); // devnet mock USDC (mUSDC), 6 dp
const WALLET_FILE = process.env.WALLET || "./devnet-wallet.json";
const NAME_PREFIX = "deadline:";
const MAX_NAME_BYTES = 64; // on-chain market name is 1..64 bytes

function parseArgs(argv) {
  const args = { issueUrl: null, days: 7, deposit: 25, send: false, name: null };
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--send") args.send = true;
    else if (arg === "--days") args.days = Number(argv[(i += 1)]);
    else if (arg === "--deposit") args.deposit = Number(argv[(i += 1)]);
    else if (arg === "--name") args.name = argv[(i += 1)];
    else rest.push(arg);
  }
  args.issueUrl = rest[0] || null;
  return args;
}

function parseIssueUrl(url) {
  const match = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)/.exec(url || "");
  if (!match) throw new Error(`Expected an issue URL like https://github.com/owner/repo/issues/12, got: ${url}`);
  return { owner: match[1], repo: match[2], number: Number(match[3]) };
}

function marketNameFor(issue, override) {
  const name = override || `${NAME_PREFIX}${issue.owner}/${issue.repo}#${issue.number}`;
  const bytes = Buffer.byteLength(name);
  if (bytes > MAX_NAME_BYTES) {
    throw new Error(`Market name is ${bytes} bytes, the on-chain field holds ${MAX_NAME_BYTES}. Pass --name with a shorter name.`);
  }
  return name;
}

async function fetchIssue(issue) {
  const response = await fetch(`https://api.github.com/repos/${issue.owner}/${issue.repo}/issues/${issue.number}`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "pm-amm-github-issue-example" },
  });
  if (!response.ok) {
    throw new Error(`GitHub returned ${response.status}. Unauthenticated API allows 60 requests/hour/IP.`);
  }
  return response.json();
}

function loadWallet() {
  if (!fs.existsSync(WALLET_FILE)) {
    throw new Error(`No wallet at ${WALLET_FILE}. Create one with the quickstart example, or pass WALLET=/path/to/keypair.json.`);
  }
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(WALLET_FILE, "utf8"))));
}

async function findExistingMarket(client, name) {
  const markets = await client.fetchAllMarkets(443); // 443 = current market account size
  for (const market of markets) {
    if (decodeName(market.account.name) === name) return market;
  }
  return null;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.issueUrl) {
    console.log("usage: node index.cjs <issue-url> [--days 7] [--deposit 25] [--send]\n");
    console.log("example: node index.cjs https://github.com/sparkfun-labs/pm-amm/issues/12 --days 7");
    return;
  }
  if (!Number.isFinite(args.days) || args.days <= 0) throw new Error("--days must be a positive number");
  if (!Number.isFinite(args.deposit) || args.deposit <= 0) throw new Error("--deposit must be a positive number");

  const issue = parseIssueUrl(args.issueUrl);
  const name = marketNameFor(issue, args.name);
  const durationSecs = Math.round(args.days * 86_400);
  const endTs = Math.floor(Date.now() / 1000) + durationSecs;

  const issueData = await fetchIssue(issue);
  console.log("── issue ──────────────────────────────────────────────");
  console.log(`url      ${issueData.html_url}`);
  console.log(`title    ${issueData.title}`);
  console.log(`state    ${issueData.state}`);
  console.log(`opened   ${issueData.created_at}`);

  console.log("\n── market ─────────────────────────────────────────────");
  console.log(`name     ${name}`);
  console.log(`rule     "will ${issue.owner}/${issue.repo}#${issue.number} close by the deadline?"`);
  console.log(`duration ${args.days} day(s), ends ${new Date(endTs * 1000).toISOString()}`);
  console.log(`seed     ${args.deposit} mUSDC at 50% YES (${args.deposit * 2} outcome tokens)`);
  console.log(`program  ${PROGRAM_ID.toBase58()} (devnet)`);

  console.log("\n── at expiry, the operator must ───────────────────────");
  console.log("1. read the issue's timeline (events include 'closed' and 'reopened')");
  console.log("2. replay close/reopen events with a timestamp <= the deadline");
  console.log("3. submit the outcome on-chain as the market creator (resolve)");
  console.log("4. winners call claimWinnings: 1 winning token = 1 USDC");

  console.log("\n── trust boundary ─────────────────────────────────────");
  console.log("The creator submits the outcome. Any client can submit either outcome,");
  console.log("so the evidence check is a proposal, not an enforcement mechanism.");
  console.log("Until a dispute path exists, an unresolved market stays unsettled.");

  if (!args.send) {
    console.log("\nDry run — nothing was sent. Re-run with --send to create this market on devnet.");
    console.log(`You need devnet SOL for rent/fees and ${args.deposit} mUSDC of collateral.`);
    return;
  }

  const wallet = loadWallet();
  const connection = new Connection(RPC, "confirmed");
  const provider = new AnchorProvider(connection, new Wallet(wallet), { commitment: "confirmed" });
  const client = PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT);

  const existing = await findExistingMarket(client, name);
  if (existing) {
    console.log("\nA market with this name already exists — nothing sent.");
    console.log(`market   ${existing.publicKey.toBase58()}`);
    console.log(`id       ${existing.account.marketId.toString()}`);
    console.log(`ends     ${new Date(existing.account.endTs.toNumber() * 1000).toISOString()}`);
    console.log(`app      ${APP}/market/${existing.publicKey.toBase58()}`);
    return;
  }

  const sol = (await connection.getBalance(wallet.publicKey)) / LAMPORTS_PER_SOL;
  const ata = getAssociatedTokenAddressSync(USDC_MINT, wallet.publicKey);
  const usdc = Number((await connection.getTokenAccountBalance(ata)).value.uiAmount || 0);
  console.log(`\nwallet   ${wallet.publicKey.toBase58()}`);
  console.log(`balance  ${sol.toFixed(3)} SOL · ${usdc.toFixed(2)} mUSDC`);
  if (sol < 0.08) throw new Error(`Need at least 0.08 devnet SOL for rent and fees (have ${sol.toFixed(3)}).`);
  if (usdc < args.deposit) throw new Error(`Need ${args.deposit} mUSDC of collateral (have ${usdc.toFixed(2)}).`);

  const created = await client.send.createMarket({
    name,
    durationSecs,
    initialPriceBps: 5000,
    depositUsdc: args.deposit,
  });
  console.log("\ncreated");
  console.log(`market   ${created.marketPda.toBase58()}`);
  console.log(`tx       https://solscan.io/tx/${created.signature}?cluster=devnet`);
  console.log(`app      ${APP}/market/${created.marketPda.toBase58()}`);
}

main().catch((error) => {
  console.error(`\n${error.message}`);
  process.exit(1);
});
