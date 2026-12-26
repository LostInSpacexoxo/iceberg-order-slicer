import { RestClient as Gate } from "gateio-api";
import { SpotClient as Kucoin } from "kucoin-api";
import { CBAdvancedTradeClient as Coinbase } from "coinbase-api";
import { RestClient as Hyperliquid } from "@siebly/hyperliquid-api";
import { SpotClient as Kraken } from "@siebly/kraken-api";
import { SpotClient as Htx } from "@siebly/htx-api";
import { MainClient as Binance } from "binance";
import { RestClientV5 as Bybit } from "bybit-api";
import { RestClient as Okx } from "okx-api";
import { RestClientV2 as Bitget } from "bitget-api";
import {
  D,
  check,
  decimal,
  target,
  type Input,
  type Market,
  SlicerError,
} from "./plan.js";

export interface Fill {
  filled: string;
  state: "open" | "filled" | "canceled";
}
export interface Venue {
  market(): Promise<Market>;
  place(price: string, size: string): Promise<string>;
  status(id: string): Promise<Fill>;
  cancel(id: string): Promise<void>;
}

function numberText(value: unknown) {
  check(typeof value === "number" || typeof value === "string");
  return typeof value === "string" ? value : new D(value).toFixed();
}
function precision(n: unknown) {
  const digits = Number(numberText(n));
  check(Number.isInteger(digits) && digits >= 0 && digits <= 30);
  return new D(10).pow(-digits).toFixed();
}
function market(
  quote: unknown,
  bid: unknown,
  ask: unknown,
  tick: unknown,
  step: unknown,
  minimum: unknown,
  cost: unknown,
  maxQty?: unknown,
  maxNotional?: unknown,
  multiplier: unknown = 1,
): Market {
  check(
    typeof quote === "string" && /^(USD|USDC|USDT|ZUSD)$/i.test(quote),
    "Expected USD, USDC or USDT market",
  );
  return {
    bid: numberText(bid),
    ask: numberText(ask),
    tick: numberText(tick),
    step: numberText(step),
    minimum: numberText(minimum),
    minNotional: numberText(cost),
    multiplier: numberText(multiplier),
    ...(maxQty && Number(maxQty) > 0 ? { maxQty: numberText(maxQty) } : {}),
    ...(maxNotional && Number(maxNotional) > 0
      ? { maxNotional: numberText(maxNotional) }
      : {}),
  };
}
export function orderId(id: unknown) {
  check(
    (typeof id === "string" || Number.isSafeInteger(id)) &&
      /^[a-zA-Z0-9_-]{1,128}$/.test(String(id)),
    "Missing or unsafe order ID",
  );
  return String(id);
}
function integer(id: string) {
  const n = Number(id);
  check(orderId(n) === id);
  return n;
}
function fill(
  id: string,
  received: unknown,
  qty: unknown,
  status: unknown,
): Fill {
  check(
    id === orderId(received) && typeof status === "string",
    "Order mismatch",
  );
  const filled = decimal(numberText(qty), true).toFixed();
  const s = status.toLowerCase();
  if (["filled", "closed"].includes(s)) return { filled, state: "filled" };
  if (
    [
      "expired",
      "expired_in_match",
      "deactivated",
      "failed",
      "partiallyfilledcanceled",
      "partial-canceled",
      "rejected",
      "canceled",
      "cancelled",
    ].includes(s)
  )
    return { filled, state: "canceled" };
  check(
    [
      "open",
      "active",
      "new",
      "live",
      "pending",
      "submitted",
      "partially_filled",
      "partiallyfilled",
      "partial_fill",
      "partial-filled",
      "partial_filled",
      "pending_cancel",
      "canceling",
      "created",
      "booked",
    ].includes(s),
    "Unknown order state",
  );
  return { filled, state: "open" };
}
function only<T>(items: T[]): T {
  check(items.length === 1 && items[0]);
  return items[0];
}
function env(name: string) {
  const value = process.env[name];
  check(value?.trim(), `Set ${name} to use live mode`);
  return value;
}
function client(input: Input, live: boolean): Venue {
  const { exchange, symbol, side, postOnly = false } = input;
  const buy = side === "buy";
  const prefix = exchange.toUpperCase();
  const read = (key: string) => (live ? env(prefix + "_" + key) : undefined);
  const keys =
    exchange === "hyperliquid"
      ? {}
      : { apiKey: read("API_KEY"), apiSecret: read("API_SECRET") };
  const net = { timeout: 15000, maxRedirects: 0 };
  switch (exchange) {
    case "gateio": {
      const c = new Gate(keys, net),
        pair = { currency_pair: symbol };
      return {
        async market() {
          const [r, b] = await Promise.all([
            c.getSpotCurrencyPair(pair),
            c.getSpotOrderBook({ ...pair, limit: 5 }),
          ]);
          check(
            r.id === symbol &&
              (r.trade_status === "tradable" ||
                r.trade_status === (buy ? "buyable" : "sellable")),
          );
          return market(
            r.quote,
            b.bids[0]?.[0],
            b.asks[0]?.[0],
            precision(r.precision),
            precision(r.amount_precision),
            r.min_base_amount ?? 0,
            r.min_quote_amount,
            r.max_base_amount,
            r.max_quote_amount,
          );
        },
        async place(price, amount) {
          return orderId(
            (
              await c.submitSpotOrder({
                ...pair,
                type: "limit",
                side,
                amount,
                price,
                time_in_force: postOnly ? "poc" : "gtc",
              })
            ).id,
          );
        },
        async status(id) {
          const r = await c.getSpotOrder({ ...pair, order_id: id });
          return fill(
            id,
            r.id,
            r.filled_amount ??
              decimal(r.amount).minus(decimal(r.left!, true)).toFixed(),
            r.status,
          );
        },
        async cancel(id) {
          check((await c.cancelSpotOrder({ ...pair, order_id: id })).id === id);
        },
      };
    }
    case "kucoin": {
      const c = new Kucoin(
        { ...keys, apiPassphrase: read("API_PASSPHRASE") },
        net,
      );
      return {
        async market() {
          const [{ data: r }, { data: b }] = await Promise.all([
            c.getSymbol({ symbol }),
            c.getTicker({ symbol }),
          ]);
          check(r.symbol === symbol && r.enableTrading);
          return market(
            r.quoteCurrency,
            b.bestBid,
            b.bestAsk,
            r.priceIncrement,
            r.baseIncrement,
            r.baseMinSize,
            r.minFunds,
            r.baseMaxSize,
          );
        },
        async place(price, size) {
          return orderId(
            (
              await c.submitHFOrder({
                symbol,
                side,
                price,
                size,
                type: "limit",
                postOnly,
              })
            ).data.orderId,
          );
        },
        async status(id) {
          const { data: r } = await c.getHFOrderDetailsByOrderId({
            symbol,
            orderId: id,
          });
          check(typeof r.active === "boolean");
          return fill(
            id,
            r.id,
            r.dealSize,
            r.active ? "open" : r.cancelExist ? "canceled" : "filled",
          );
        },
        async cancel(id) {
          check(
            (await c.cancelHFOrder({ orderId: id, symbol })).data.orderId ===
              id,
          );
        },
      };
    }
    case "coinbase": {
      const c = new Coinbase(
        { ...keys, apiSecret: keys.apiSecret?.replaceAll("\\n", "\n") },
        net,
      );
      const product = { product_id: symbol };
      return {
        async market() {
          const [r, { pricebook: b }] = await Promise.all([
            c.getPublicProduct(product),
            c.getPublicProductBook({ ...product, limit: 1 }),
          ]);
          check(
            r.product_id === symbol &&
              r.product_type === "SPOT" &&
              !r.trading_disabled &&
              !r.is_disabled &&
              !r.cancel_only &&
              (!r.post_only || postOnly),
          );
          return market(
            r.quote_currency_id,
            b.bids[0]?.price,
            b.asks[0]?.price,
            r.price_increment || r.quote_increment,
            r.base_increment,
            r.base_min_size,
            r.quote_min_size,
            r.base_max_size,
            r.quote_max_size,
          );
        },
        async place(price, size) {
          const r = await c.submitOrder({
            ...product,
            side: buy ? "BUY" : "SELL",
            order_configuration: {
              limit_limit_gtc: {
                base_size: size,
                limit_price: price,
                post_only: postOnly,
              },
            },
          });
          check(r.success);
          return orderId(r.success_response?.order_id);
        },
        async status(id) {
          const { order: r } = await c.getOrder({ order_id: id });
          return fill(id, r.order_id, r.filled_size, r.status);
        },
        async cancel(id) {
          const r = only((await c.cancelOrders({ order_ids: [id] })).results);
          check(r.order_id === id && r.success);
        },
      };
    }
    case "hyperliquid": {
      const c = new Hyperliquid(
        {
          privateKey: read("PRIVATE_KEY"),
          accountAddress: read("ACCOUNT_ADDRESS"),
        },
        net,
      );
      return {
        async market() {
          const [m, b] = await Promise.all([
            c.getPerpMetadata(),
            c.getOrderBook({ coin: symbol }),
          ]);
          const r = m.universe.find((x) => x.name === symbol);
          check(r && !r.isDelisted);
          return market(
            "USD",
            b.levels[0]?.[0]?.px,
            b.levels[1]?.[0]?.px,
            precision(6 - r.szDecimals),
            precision(r.szDecimals),
            0,
            10,
          );
        },
        async place(p, s) {
          const r = await c.submitOrder({
            orders: [
              {
                a: symbol,
                b: buy,
                p,
                s,
                r: false,
                t: { limit: { tif: postOnly ? "Alo" : "Gtc" } },
              },
            ],
          });
          check(r.status === "ok");
          const o = only(r.response.data.statuses);
          check(typeof o === "object" && !("error" in o));
          return orderId("resting" in o ? o.resting.oid : o.filled.oid);
        },
        async status(id) {
          const r = await c.getOrderStatus({ oid: id });
          check(r.status === "order");
          const o = r.order.order;
          check(o.coin === symbol);
          return fill(
            id,
            o.oid,
            decimal(o.origSz).minus(decimal(o.sz, true)).toFixed(),
            r.order.status,
          );
        },
        async cancel(id) {
          const r = await c.cancelOrders({
            cancels: [{ a: symbol, o: integer(id) }],
          });
          check(
            r.status === "ok" && only(r.response.data.statuses) === "success",
          );
        },
      };
    }
    case "kraken": {
      const c = new Kraken(keys, net),
        pair = { pair: symbol };
      return {
        async market() {
          const [m, b] = await Promise.all([
            c.getAssetPairs(pair),
            c.getTicker(pair),
          ]);
          const r = only(Object.values(m.result)),
            q = only(Object.values(b.result));
          check(r.altname === symbol && r.status === "online");
          return market(
            r.quote,
            q.b[0],
            q.a[0],
            r.tick_size ?? precision(r.pair_decimals),
            precision(r.lot_decimals),
            r.ordermin,
            r.costmin ?? 0,
            undefined,
            undefined,
            r.lot_multiplier,
          );
        },
        async place(price, volume) {
          return orderId(
            only(
              (
                await c.submitOrder({
                  ...pair,
                  type: side,
                  ordertype: "limit",
                  price,
                  volume,
                  ...(postOnly ? { oflags: "post" as const } : {}),
                })
              ).result.txid,
            ),
          );
        },
        async status(id) {
          const r = (await c.getOrders({ txid: id })).result[id];
          check(r);
          return fill(id, id, r.vol_exec, r.status);
        },
        async cancel(id) {
          check((await c.cancelOrder({ txid: id })).result.count === 1);
        },
      };
    }
    case "htx": {
      const c = new Htx(keys, net),
        account = read("ACCOUNT_ID");
      return {
        async market() {
          const [m, b] = await Promise.all([
            c.getMarketSymbolsSettings({ symbols: symbol }),
            c.getTicker({ symbol }),
          ]);
          const r = m.data.find((x) => x.symbol === symbol);
          check(r && r.state === "online");
          return market(
            r.qc,
            b.tick.bid[0],
            b.tick.ask[0],
            precision(r.pp),
            precision(r.ap),
            r.lominoa ?? 0,
            r.minov,
            r.lomaxoa,
          );
        },
        async place(price, amount) {
          return orderId(
            (
              await c.submitOrder({
                "account-id": account!,
                symbol,
                price,
                amount,
                type: postOnly ? `${side}-limit-maker` : `${side}-limit`,
              })
            ).data,
          );
        },
        async status(id) {
          const { data: r } = await c.getOrder({ orderId: id });
          return fill(id, r.id, r["field-amount"], r.state);
        },
        async cancel(id) {
          check(
            (await c.cancelOrderById({ orderId: id, symbol })).status === "ok",
          );
        },
      };
    }
    case "binance": {
      const c = new Binance(
        { api_key: keys.apiKey, api_secret: keys.apiSecret },
        net,
      );
      return {
        async market() {
          const [m, b] = await Promise.all([
            c.getExchangeInfo({ symbol }),
            c.getSymbolOrderBookTicker({ symbol }),
          ]);
          const r = only(m.symbols);
          check(
            !Array.isArray(b) &&
              b.symbol === symbol &&
              r.symbol === symbol &&
              r.status === "TRADING",
          );
          const lot = r.filters.find((f) => f.filterType === "LOT_SIZE"),
            price = r.filters.find((f) => f.filterType === "PRICE_FILTER"),
            cost = r.filters.find(
              (f) =>
                f.filterType === "NOTIONAL" || f.filterType === "MIN_NOTIONAL",
            );
          check(price && lot && cost);
          return market(
            r.quoteAsset,
            b.bidPrice,
            b.askPrice,
            price.tickSize,
            lot.stepSize,
            lot.minQty,
            cost.minNotional,
            lot.maxQty,
            "maxNotional" in cost ? cost.maxNotional : undefined,
          );
        },
        async place(price, quantity) {
          const args = {
            symbol,
            price,
            quantity,
            side: buy ? ("BUY" as const) : ("SELL" as const),
          };
          const r = postOnly
            ? await c.submitNewOrder({ ...args, type: "LIMIT_MAKER" })
            : await c.submitNewOrder({
                ...args,
                type: "LIMIT",
                timeInForce: "GTC",
              });
          return orderId(r.orderId);
        },
        async status(id) {
          const r = await c.getOrder({ symbol, orderId: integer(id) });
          return fill(id, r.orderId, r.executedQty, r.status);
        },
        async cancel(id) {
          check(
            orderId(
              (await c.cancelOrder({ symbol, orderId: integer(id) })).orderId,
            ) === id,
          );
        },
      };
    }
    case "bybit": {
      const c = new Bybit({ key: keys.apiKey, secret: keys.apiSecret }, net);
      const pair = { symbol, category: "spot" as const };
      return {
        async market() {
          const [m, b] = await Promise.all([
            c.getInstrumentsInfo(pair),
            c.getOrderbook({ ...pair, limit: 1 }),
          ]);
          const r = only(m.result.list),
            l = r.lotSizeFilter;
          check(r.symbol === symbol && r.status === "Trading");
          return market(
            r.quoteCoin,
            b.result.b[0]?.[0],
            b.result.a[0]?.[0],
            r.priceFilter.tickSize,
            l.basePrecision,
            l.minOrderQty ?? 0,
            l.minOrderAmt,
            l.maxLimitOrderQty ?? l.maxOrderQty,
            l.maxOrderAmt,
          );
        },
        async place(price, qty) {
          const r = await c.submitOrder({
            ...pair,
            side: buy ? "Buy" : "Sell",
            orderType: "Limit",
            price,
            qty,
            timeInForce: postOnly ? "PostOnly" : "GTC",
          });
          check(r.retCode === 0);
          return orderId(r.result.orderId);
        },
        async status(id) {
          const q = { ...pair, orderId: id };
          const res = await c.getActiveOrders(q);
          check(res.retCode === 0);
          const r = only(
            res.result.list.length
              ? res.result.list
              : (await c.getHistoricOrders(q)).result.list,
          );
          return fill(id, r.orderId, r.cumExecQty, r.orderStatus);
        },
        async cancel(id) {
          const r = await c.cancelOrder({ ...pair, orderId: id });
          check(r.retCode === 0 && r.result.orderId === id);
        },
      };
    }
    case "okx": {
      const c = new Okx({ ...keys, apiPass: read("API_PASSPHRASE") }, net),
        instId = symbol;
      return {
        async market() {
          const [m, b] = await Promise.all([
            c.getInstruments({ instId, instType: "SPOT" }),
            c.getTicker({ instId }),
          ]);
          const r = only(m),
            q = only(b);
          check(r.instId === symbol && r.state === "live");
          return market(
            r.quoteCcy,
            q.bidPx,
            q.askPx,
            r.tickSz,
            r.lotSz,
            r.minSz,
            0,
            r.maxLmtSz,
            r.maxLmtAmt,
          );
        },
        async place(px, sz) {
          const r = only(
            await c.submitOrder({
              instId,
              tdMode: "cash",
              side,
              ordType: postOnly ? "post_only" : "limit",
              px,
              sz,
            }),
          );
          check(r.sCode === "0");
          return orderId(r.ordId);
        },
        async status(id) {
          const r = only(await c.getOrderDetails({ instId, ordId: id }));
          return fill(id, r.ordId, r.accFillSz, r.state);
        },
        async cancel(id) {
          const r = only(await c.cancelOrder({ instId, ordId: id }));
          check(r.sCode === "0" && r.ordId === id);
        },
      };
    }
    case "bitget": {
      const c = new Bitget({ ...keys, apiPass: read("API_PASSPHRASE") }, net);
      return {
        async market() {
          const [m, { data: b }] = await Promise.all([
            c.getSpotSymbolInfo({ symbol }),
            c.getSpotOrderBookDepth({ symbol, limit: "5" }),
          ]);
          const r = only(m.data);
          check(r.symbol === symbol && r.status === "online");
          return market(
            r.quoteCoin,
            b.bids[0]?.[0],
            b.asks[0]?.[0],
            precision(r.pricePrecision),
            precision(r.quantityPrecision),
            r.minTradeAmount,
            r.minTradeUSDT,
            r.maxTradeAmount,
            r.maxLimitOrderValue,
          );
        },
        async place(price, size) {
          return orderId(
            (
              await c.spotSubmitOrder({
                symbol,
                price,
                size,
                side,
                orderType: "limit",
                force: postOnly ? "post_only" : "gtc",
              })
            ).data.orderId,
          );
        },
        async status(id) {
          const r = only((await c.getSpotOrder({ orderId: id })).data);
          return fill(id, r.orderId, r.baseVolume, r.status);
        },
        async cancel(id) {
          check(
            (await c.spotCancelOrder({ symbol, orderId: id })).data.orderId ===
              id,
          );
        },
      };
    }
  }
}

// SDK exceptions may carry signed request configs, including credentials.
const tracing = [
  "GATETRACE",
  "KUCOINTRACE",
  "CBTRACE",
  "KRAKENTRACE",
  "HTXTRACE",
  "BYBITTRACE",
  "BITGETTRACE",
  "NODE_DEBUG",
].some((key) => process.env[key]);
export function connect(input: Input, live = false): Venue {
  check(!live || !tracing, "Disable HTTP tracing before live use");
  target(input);
  let venue: Venue;
  try {
    venue = client(input, live);
  } catch (error) {
    if (error instanceof SlicerError) throw error;
    throw new SlicerError("SDK initialization failed");
  }
  async function safe<T>(operation: string, fn: () => Promise<T>) {
    check(operation === "market" || live === true, "Live mode required");
    try {
      return await fn();
    } catch (error) {
      if (error instanceof SlicerError) throw error;
      throw new SlicerError(`${input.exchange} ${operation} failed`);
    }
  }
  return {
    market: () => safe("market", () => venue.market()),
    place: (p, q) => safe("placement", () => venue.place(p, q)),
    status: (id) => safe("order lookup", () => venue.status(id)),
    cancel: (id) => safe("cancellation", () => venue.cancel(id)),
  };
}
