import test from "node:test";
import assert from "node:assert/strict";
import { plan } from "../dist/index.js";

const market = {
  bid: "10.01",
  ask: "10.09",
  tick: "0.05",
  step: "0.1",
  minimum: "0.1",
  minNotional: "1",
  multiplier: "1",
};
const input = {
  exchange: "binance",
  symbol: "BTCUSDT",
  side: "buy",
  qty: "1.09",
  slices: 3,
  price: "10.04",
};
test("tick, lot, fees and residual stay decimal", () => {
  const p = plan(input, market);
  assert.equal(p.price, "10");
  assert.deepEqual(
    p.children.map((c) => c.qty),
    ["0.3", "0.3", "0.4"],
  );
  assert.equal(p.residual, "0.09");
  assert.equal(p.fee, "0.01");
  assert.equal(plan({ ...input, side: "sell" }, market).price, "10.05");
  assert.equal(
    plan({ ...input, price: undefined, offsetBps: "10" }, market).price,
    "9.95",
  );
});
test("quote sizing and multiplier are in base units", () => {
  const p = plan(
    { ...input, qty: undefined, notional: "11" },
    { ...market, multiplier: "2" },
  );
  assert.equal(p.scheduled, "1");
  assert.equal(p.children[0].units, "0.1");
  assert.equal(p.residual, "0.1");
});
test("seeded variance conserves lots", () => {
  const opts = { ...input, qty: "10", variancePct: "40", seed: "42" };
  assert.deepEqual(plan(opts, market), plan(opts, market));
  assert.notDeepEqual(
    plan(opts, market).children,
    plan({ ...opts, seed: "13" }, market).children,
  );
  assert.equal(plan(opts, market).scheduled, "10");
});
test("reject unsafe plans and leave untradeable tails", () => {
  for (const patch of [
    { maxNotionalUsd: "10" },
    { maxSliceNotionalUsd: "3.99" },
    { maxOpen: 0 },
    { qty: "0.11" },
    { slices: 0 },
    { notional: "1" },
    { displayQty: "1" },
    { price: "NaN" },
    { variancePct: "100" },
    { price: "11", postOnly: true },
  ])
    assert.throws(() => plan({ ...input, ...patch }, market));
  assert.equal(
    plan(
      { ...input, slices: undefined, displayQty: "0.45", qty: "0.9" },
      { ...market, minNotional: "3" },
    ).residual,
    "0.1",
  );
});
test("a late slice cannot absorb variance beyond the configured band", () => {
  for (let i = 0; i < 100; i++) {
    const p = plan(
      { ...input, qty: "10", variancePct: "20", seed: String(i), slices: 10 },
      market,
    );
    assert.equal(p.scheduled, "10");
    for (const child of p.children)
      assert.ok(Number(child.qty) >= 0.8 && Number(child.qty) <= 1.2);
  }
});
test("quote dust is reported without inflating the budget", () => {
  const p = plan(
    { ...input, qty: undefined, notional: "17", price: "3" },
    market,
  );
  assert.equal(p.residual, "0.066666666666666666");
  assert.equal(p.quoteResidual, "0.2");
});
test("perpetual significant figures and minimum order value", () => {
  const perp = {
    ...market,
    tick: "0.001",
    step: "0.001",
    minimum: "0",
    minNotional: "10",
  };
  const order = {
    ...input,
    exchange: "hyperliquid",
    symbol: "BTC",
    price: "12345.987",
    qty: "0.01",
  };
  assert.equal(plan(order, perp).price, "12345");
  assert.equal(plan({ ...order, side: "sell" }, perp).price, "12346");
  assert.throws(() => plan({ ...order, qty: "0.001" }, perp), /minimum/);
});
