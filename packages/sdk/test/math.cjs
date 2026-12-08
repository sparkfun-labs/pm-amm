/**
 * Pure-math SDK checks: no chain, no SOL, no validator.
 *
 *   node packages/sdk/test/math.cjs   (build the SDK first)
 *
 * `smoke.cjs` covers the PDA / instruction surface but needs a local
 * validator, so it cannot run in CI. These checks can, and they pin the
 * fee-aware swap quotes that issue #16 is about.
 */
const assert = require("node:assert");
const sdk = require("../dist/index.cjs");
const {
  phi,
  capitalPhi,
  priceFromReserves,
  estimateSwapOutput,
  estimateSwapOutputNet,
  SWAP_FEE_BPS,
} = sdk;

let passed = 0;
const near = (a, b, msg, tol = 1e-6) => {
  assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);
  passed += 1;
};

near(capitalPhi(0), 0.5, "capitalPhi(0)");
near(phi(0), 0.3989422804014327, "phi(0)");

// --- the fee-aware quote ---
assert.strictEqual(SWAP_FEE_BPS, 200, "SWAP_FEE_BPS");
passed += 1;

// Reserves and L_eff taken from a live devnet market
// (deadline:sparkfun-labs/pm-amm#12) on 2026-12-08, scaled to `now`.
const reserveYes = 42_405_966.64639751;
const reserveNo = 47_592_975.48445152;
const lEff = 110_488_623.4139;

// USDC in: the fee comes off the INPUT.
{
  const amountIn = 1_000_000;
  const net = estimateSwapOutputNet(reserveYes, reserveNo, lEff, amountIn, "usdcToYes");
  assert.strictEqual(net.fee, 20_000, "buy fee is 2% of the input");
  passed += 1;
  assert.strictEqual(
    net.output,
    estimateSwapOutput(reserveYes, reserveNo, lEff, amountIn - 20_000, "yes").output,
    "a buy quotes the curve with the post-fee input",
  );
  passed += 1;
  const gross = estimateSwapOutput(reserveYes, reserveNo, lEff, amountIn, "yes");
  assert.ok(net.output < gross.output, "the net buy is smaller than the gross buy");
  passed += 1;
}

// USDC out: the curve output is gross and the fee comes off the OUTPUT.
{
  const amountIn = 100_000;
  const net = estimateSwapOutputNet(reserveYes, reserveNo, lEff, amountIn, "yesToUsdc");
  assert.strictEqual(
    net.fee,
    Math.floor(((net.output + net.fee) * 200) / 10_000),
    "sell fee is 2% of the gross",
  );
  passed += 1;

  // A token -> USDC swap is NOT the buy maths with the side reversed. The
  // program moves the price for those; `estimateSwapOutput` only models the
  // USDC-in directions. Mirror it and the quote is off by ~4x.
  const mirrored = estimateSwapOutput(reserveYes, reserveNo, lEff, amountIn, "no").output;
  assert.ok(net.output < mirrored / 2, "the sell path is not the mirrored buy path");
  passed += 1;

  // The sell path agrees with the oracle (oracle/pm_amm_math.py, "yes -> usdc"):
  // 100_000 tokens in -> 924_177 gross, 18_483 fee, 905_694 to the user.
  near(net.output + net.fee, 924_177, "sell gross matches the oracle", 5);
  passed += 1;
  assert.strictEqual(net.fee, 18_483, "sell fee matches the oracle");
  passed += 1;
}

// A zero input must not produce a NaN.
{
  const zero = estimateSwapOutputNet(reserveYes, reserveNo, lEff, 0, "usdcToYes");
  assert.ok(Number.isFinite(zero.output) && zero.output >= 0, "zero input is safe");
  passed += 1;
}

console.log(`math checks passed: ${passed}`);
