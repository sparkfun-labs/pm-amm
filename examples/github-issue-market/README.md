# Example: a prediction market on a public GitHub issue

A concrete use case for pm-AMM that needs no new program: **any public GitHub issue becomes a YES/NO market on "will it close by the deadline?"**

The resolution rule travels with the market. A market named

```
deadline:owner/repo#12
```

says exactly which public issue decides it, so a market listing is self-describing and anyone can check the evidence without asking the creator.

## Why this is a good pm-AMM fit

- **Two-sided liquidity from the start.** A brand-new niche market gets a curve, not an order book waiting for a counterparty.
- **The question is binary and dated.** Outcome tokens pay $1 or $0, and pm-AMM prices them with uniform loss-versus-rebalancing plus the dynamic `Lₜ = L₀√(T−t)` schedule.
- **The deadline is a natural expiry.** `durationSecs` is the expiry the curve decays toward.
- **Settlement is mechanical.** 1 winning token = 1 USDC, with an on-chain solvency check on every swap.

## Run it

```bash
npm install
node index.cjs https://github.com/sparkfun-labs/pm-amm/issues/12 --days 7
```

The default is a dry run: it prints the market it would create, the evidence
check the creator must run at expiry, and the trust boundary — without
spending anything.

```bash
node index.cjs <issue-url> --days 7 --deposit 25 --send
```

`--send` creates the market on **devnet**. It needs a devnet keypair
(`WALLET=/path/to/keypair.json`, default `./devnet-wallet.json`), roughly
0.05 devnet SOL for the market's four new accounts plus fees (0.08 is
comfortable), and `--deposit` mUSDC of collateral. The quickstart example
creates and funds a wallet for you.

A working implementation of this same idea — market creation, exact pm-AMM
quotes, swaps, LP deposit with the `dC_t` accrual, evidence-based resolution
and claims — is open source at
[github.com/xShadowxIQ/deadline-markets](https://github.com/xShadowxIQ/deadline-markets)
and runs on devnet at
[xshadowxiq.github.io/deadline-markets](https://xshadowxiq.github.io/deadline-markets/).

| Flag | Meaning |
|---|---|
| `--days N` | Days until expiry (default 7) |
| `--deposit N` | Seed liquidity in mUSDC (default 25) |
| `--name X` | Override the market name (max 64 bytes) |
| `--send` | Actually create the market on devnet |

## The resolution rule, and who enforces it

At expiry, the market creator determines the outcome from the issue's public
timeline:

1. read the issue's timeline (the events include `closed` and `reopened`);
2. replay those events with a timestamp **at or before** the deadline — a close
   followed by a reopen before the deadline means the issue did not close in
   time;
3. submit the outcome on-chain with `resolve` (the creator is the resolution
   authority);
4. winners call `claimWinnings`.

**Trust boundary:** the creator submits the outcome, and any client can submit
either outcome. The evidence check is a *proposal* of what the public record
shows — it is not an enforcement mechanism, and until the protocol has a
dispute or timeout path, a market that is never resolved stays unsettled.
Apps should show the evidence *and* say this plainly.

Note the GitHub API's unauthenticated limit (60 requests/hour/IP): cache or
back off instead of retrying in a loop.

## What this example does not do

It creates the market and prints the evidence check; it does not resolve one.
A full implementation (including resolution and claims) is in the linked
open-source app.

## Known upstream limitation

`depositLiquidity` can exceed Solana's compute-unit limit in pools far from
50% — see issue #12. If your app surfaces that failure, explain it in plain
language rather than showing the raw program error; trading is unaffected.

## Files

| File | What |
|---|---|
| [`index.cjs`](index.cjs) | parses an issue URL, fetches the issue, builds the market, optionally sends it |
| [`package.json`](package.json) | dependencies only — no workspace membership, nothing to build |
