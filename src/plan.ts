import { Decimal } from "decimal.js";

export const D = Decimal.clone({
  precision: 160,
  rounding: Decimal.ROUND_DOWN,
});
export class SlicerError extends Error {}
export function check(
  value: unknown,
  message = "Invalid SDK response",
): asserts value {
  if (!value) throw new SlicerError(message);
}
export const exchanges = [
  "gateio",
  "kucoin",
  "coinbase",
  "hyperliquid",
  "kraken",
  "htx",
  "binance",
  "bybit",
  "okx",
  "bitget",
] as const;
export type Exchange = (typeof exchanges)[number];
export interface Input {
  exchange: Exchange;
  symbol: string;
  side: "buy" | "sell";
  qty?: string;
  notional?: string;
  displayQty?: string;
  slices?: number;
  price?: string;
  offsetBps?: string;
  variancePct?: string;
  seed?: string;
  postOnly?: boolean;
  maxNotionalUsd?: string;
  maxSliceNotionalUsd?: string;
  maxOpen?: number;
  feeBps?: string;
}
export interface Market {
  bid: string;
  ask: string;
  tick: string;
  step: string;
  minimum: string;
  minNotional: string;
  multiplier: string;
  maxQty?: string;
  maxNotional?: string;
}
export interface Child {
  qty: string;
  units: string;
  notional: string;
}
export function decimal(s: string, zero = false) {
  check(
    typeof s === "string" && /^\d{1,36}(\.\d{1,36})?$/.test(s),
    "Invalid unsigned decimal",
  );
  const x = new D(s);
  check(zero || x.gt(0), "Expected positive decimal");
  return x;
}
export function count(n: number, max = 2147483647) {
  check(
    Number.isSafeInteger(n) && n >= 1 && n <= max,
    "Invalid count or duration",
  );
  return n;
}
function random(seed: string) {
  let state = 2166136261;
  for (const c of seed) state = Math.imul(state ^ c.charCodeAt(0), 16777619);
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

export function target(input: Input) {
  check(exchanges.includes(input.exchange), "Unknown exchange");
  check(
    typeof input.symbol === "string" &&
      /^[a-zA-Z0-9_-]{1,48}$/.test(input.symbol),
    "Invalid symbol",
  );
  check(input.side === "buy" || input.side === "sell", "Expected buy or sell");
}

export function plan(input: Input, market: Market) {
  target(input);
  const {
    qty,
    notional,
    displayQty,
    slices,
    price,
    offsetBps,
    postOnly = false,
    seed = "0",
  } = input;
  check(
    (qty === undefined) !== (notional === undefined),
    "Specify qty or notional",
  );
  check(
    (displayQty === undefined) !== (slices === undefined),
    "Specify display-qty or slices",
  );
  check(
    (price === undefined) !== (offsetBps === undefined),
    "Specify price or offset-bps",
  );
  check(
    typeof postOnly === "boolean" &&
      typeof seed === "string" &&
      seed.length <= 128,
    "Invalid post-only or seed",
  );
  const limit = decimal(input.maxNotionalUsd ?? "1000"),
    perChild = decimal(input.maxSliceNotionalUsd ?? "250");
  const maxOpen = count(input.maxOpen ?? 1);
  const fee = decimal(input.feeBps ?? "10", true);
  const variance = decimal(input.variancePct ?? "0", true);
  check(variance.lt(100) && fee.lte(10000), "Invalid variance or fee");
  const bid = decimal(market.bid),
    ask = decimal(market.ask);
  check(ask.gt(bid), "Crossed book");
  const buy = input.side === "buy";
  const touch = buy ? bid : ask;
  const raw =
    price !== undefined
      ? decimal(price)
      : touch.mul(
          decimal(offsetBps!, true)
            .mul(buy ? -1 : 1)
            .div(10000)
            .add(1),
        );
  let tick = decimal(market.tick);
  // Perps permit integer prices or five significant figures within the decimal limit.
  if (input.exchange === "hyperliquid")
    tick = D.max(tick, D.min(1, new D(10).pow(raw.e - 4)));
  const px = raw
    .div(tick)
    .toDecimalPlaces(0, buy ? D.ROUND_FLOOR : D.ROUND_CEIL)
    .mul(tick);
  check(px.gt(0), "Price below tick");
  check(!postOnly || (buy ? px.lt(ask) : px.gt(bid)), "Post-only would cross");
  const budget =
    notional !== undefined ? decimal(notional) : decimal(qty!).mul(px);
  check(budget.lte(limit), "Parent notional cap exceeded");

  const multiplier = decimal(market.multiplier);
  const step = decimal(market.step).mul(multiplier);
  const parent =
    qty !== undefined
      ? decimal(qty)
      : budget.div(px).toDecimalPlaces(Math.max(18, step.dp()), D.ROUND_DOWN);
  const minLots = D.max(
    1,
    decimal(market.minimum, true).div(step).ceil(),
    decimal(market.minNotional, true).div(px.mul(step)).ceil(),
  );
  let lots = budget.div(px.mul(step)).floor();
  const display =
    displayQty !== undefined
      ? decimal(displayQty).div(step).floor()
      : undefined;
  let left = slices === undefined ? undefined : count(slices, 10000);
  check(
    lots.gte(minLots.mul(left ?? 1)) && (!display || display.gte(minLots)),
    "Below venue minimum",
  );
  const nominal = display ?? lots.div(left!);
  const delta = nominal.mul(variance).div(100);
  const low = D.max(minLots, nominal.minus(delta).floor());
  const high = nominal.add(delta).ceil();
  const children: Child[] = [];
  const rng = random(seed);
  let scheduled = new D(0);
  while (lots.gte(minLots)) {
    check(children.length < 10000, "Too many children");
    const base = display ?? lots.div(left!);
    const factor = variance.mul(new D(rng()).mul(2).minus(1)).div(100).add(1);
    // Reserve enough lots for all remaining children to fit the same band.
    const future = (left ?? 1) - 1;
    const lower = display
      ? D.min(low, lots)
      : D.max(low, lots.minus(high.mul(future)));
    const upper = D.min(high, lots.minus(low.mul(future)));
    const size = base.mul(factor).floor().clamp(lower, upper);
    const amount = size.mul(step),
      cost = amount.mul(px);
    check(cost.lte(perChild), "Slice notional cap exceeded");
    check(
      (!market.maxQty || amount.lte(decimal(market.maxQty))) &&
        (!market.maxNotional || cost.lte(decimal(market.maxNotional))),
      "Venue maximum exceeded",
    );
    children.push({
      qty: amount.toFixed(),
      units: amount.div(multiplier).toFixed(),
      notional: cost.toFixed(),
    });
    scheduled = scheduled.add(amount);
    lots = lots.minus(size);
    if (left !== undefined) left--;
  }
  const total = scheduled.mul(px);
  const mid = bid.plus(ask).div(2);
  return {
    price: px.toFixed(),
    parent: parent.toFixed(),
    scheduled: scheduled.toFixed(),
    residual: parent.minus(scheduled).toFixed(),
    notional: total.toFixed(),
    quoteResidual: budget.minus(total).toFixed(),
    fee: total.mul(fee).div(10000).toFixed(),
    slippageBps: px
      .minus(mid)
      .mul(buy ? 10000 : -10000)
      .div(mid)
      .toFixed(4),
    guards: {
      maxNotionalUsd: limit.toFixed(),
      maxSliceNotionalUsd: perChild.toFixed(),
      maxOpen,
      passed: true,
    },
    children,
  };
}
export type Plan = ReturnType<typeof plan>;
