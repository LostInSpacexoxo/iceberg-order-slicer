import axios from "axios";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { randomBytes, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { exchanges } from "../dist/plan.js";

export const symbols = {
  gateio: "BTC_USDT",
  kucoin: "BTC-USDT",
  coinbase: "BTC-USD",
  hyperliquid: "BTC",
  kraken: "XBTUSD",
  htx: "btcusdt",
  binance: "BTCUSDT",
  bybit: "BTCUSDT",
  okx: "BTC-USDT",
  bitget: "BTCUSDT",
};
export function credentials() {
  for (const venue of exchanges) {
    const prefix = venue.toUpperCase();
    for (const key of ["API_KEY", "API_SECRET", "API_PASSPHRASE"])
      process.env[prefix + "_" + key] = randomBytes(32).toString("base64");
  }
  process.env.COINBASE_API_SECRET = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  }).privateKey.export({ format: "pem", type: "pkcs8" });
  process.env.HYPERLIQUID_PRIVATE_KEY = "0x" + randomBytes(32).toString("hex");
  process.env.HYPERLIQUID_ACCOUNT_ADDRESS =
    "0x" + randomBytes(20).toString("hex");
  process.env.HTX_ACCOUNT_ID = String(Date.now());
}

// Both ESM and CommonJS SDKs use Axios. Redirect after SDK serialization and signing.
export async function loopback(handler, unref = false) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://127.0.0.1");
    const body = raw.startsWith("{")
      ? JSON.parse(raw)
      : Object.fromEntries(new URLSearchParams(raw));
    const call = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body,
    };
    calls.push(call);
    const result = handler(call);
    if (!result) res.statusCode = 404;
    res.setHeader("content-type", "application/json");
    res.setHeader("connection", "close");
    res.end(JSON.stringify(result ?? {}));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  if (unref) server.unref();
  const base = "http://127.0.0.1:" + server.address().port;
  for (const client of [axios, createRequire(import.meta.url)("axios")]) {
    const send = client.getAdapter("http");
    client.defaults.adapter = (config) => {
      const url = new URL(client.getUri(config));
      return send({
        ...config,
        baseURL: base,
        url: url.pathname + url.search,
        params: undefined,
        proxy: false,
        httpAgent: undefined,
        httpsAgent: undefined,
        maxRedirects: 0,
      });
    };
  }
  return { calls, close: () => server.close() };
}

export function response(venue, { path, body, method }) {
  const symbol = symbols[venue],
    bid = "100",
    ask = "101",
    step = "0.001",
    tick = "0.01",
    orderId = "123";
  const bids = [[bid, "1"]],
    asks = [[ask, "1"]];
  const book = { bids, asks };
  const cancel = method === "DELETE" || /cancel/i.test(path);
  const lookup = method === "GET";
  switch (venue) {
    case "gateio":
      return path.includes("currency_pairs")
        ? {
            id: symbol,
            quote: "USDT",
            precision: 2,
            amount_precision: 3,
            trade_status: "tradable",
            min_quote_amount: "1",
          }
        : path.endsWith("order_book")
          ? book
          : { id: orderId, filled_amount: "0.2", status: "open" };
    case "kucoin":
      return {
        code: "200000",
        data: path.includes("symbols")
          ? {
              symbol,
              quoteCurrency: "USDT",
              enableTrading: true,
              priceIncrement: tick,
              baseIncrement: step,
              baseMinSize: step,
              minFunds: "1",
            }
          : path.endsWith("level1")
            ? { bestBid: bid, bestAsk: ask }
            : { orderId, id: orderId, dealSize: "0.2", active: true },
      };
    case "coinbase":
      return path.includes("products/")
        ? {
            product_id: symbol,
            product_type: "SPOT",
            quote_currency_id: "USD",
            price_increment: tick,
            base_increment: step,
            base_min_size: step,
            quote_min_size: "1",
          }
        : path.includes("product_book")
          ? { pricebook: { bids: [{ price: bid }], asks: [{ price: ask }] } }
          : cancel
            ? { results: [{ success: true, order_id: orderId }] }
            : lookup
              ? {
                  order: {
                    order_id: orderId,
                    status: "OPEN",
                    filled_size: "0.2",
                  },
                }
              : { success: true, success_response: { order_id: orderId } };
    case "hyperliquid": {
      const meta = {
        universe: [{ name: symbol, szDecimals: 3, maxLeverage: 10 }],
        marginTables: [],
      };
      if (body.action) {
        const type = body.action.type;
        return {
          status: "ok",
          response: {
            type,
            data: {
              statuses: [
                type === "order" ? { resting: { oid: 123 } } : "success",
              ],
            },
          },
        };
      }
      return {
        meta,
        allPerpMetas: [meta],
        perpDexs: [null],
        spotMeta: { tokens: [], universe: [] },
        l2Book: { coin: symbol, levels: [[{ px: bid }], [{ px: ask }]] },
        userRole: { role: "user" },
        maxBuilderFee: 100,
        orderStatus: {
          status: "order",
          order: {
            status: "open",
            order: { coin: symbol, oid: 123, origSz: "1", sz: "0.8" },
          },
        },
      }[body.type];
    }
    case "kraken":
      return {
        error: [],
        result: path.endsWith("AssetPairs")
          ? {
              X: {
                altname: symbol,
                status: "online",
                quote: "ZUSD",
                tick_size: tick,
                lot_decimals: 3,
                lot_multiplier: 1,
                ordermin: step,
                costmin: "1",
              },
            }
          : path.endsWith("Ticker")
            ? { X: { b: [bid], a: [ask] } }
            : cancel
              ? { count: 1 }
              : path.endsWith("QueryOrders")
                ? { [orderId]: { status: "open", vol_exec: "0.2" } }
                : { txid: [orderId] },
      };
    case "htx":
      return {
        status: "ok",
        tick: { bid: [100], ask: [101] },
        data: path.includes("market-symbols")
          ? [{ symbol, qc: "usdt", state: "online", pp: 2, ap: 3, minov: 1 }]
          : lookup
            ? { id: 123, "field-amount": "0.2", state: "submitted" }
            : orderId,
      };
    case "binance":
      return path.endsWith("exchangeInfo")
        ? {
            symbols: [
              {
                symbol,
                quoteAsset: "USDT",
                status: "TRADING",
                filters: [
                  { filterType: "PRICE_FILTER", tickSize: tick },
                  { filterType: "LOT_SIZE", minQty: step, stepSize: step },
                  { filterType: "NOTIONAL", minNotional: "1" },
                ],
              },
            ],
          }
        : path.endsWith("bookTicker")
          ? { symbol, bidPrice: bid, askPrice: ask }
          : { orderId: 123, executedQty: "0.2", status: "PARTIALLY_FILLED" };
    case "bybit":
      return {
        retCode: 0,
        retMsg: "OK",
        result: path.includes("instruments-info")
          ? {
              list: [
                {
                  symbol,
                  status: "Trading",
                  quoteCoin: "USDT",
                  priceFilter: { tickSize: tick },
                  lotSizeFilter: { basePrecision: step, minOrderAmt: "1" },
                },
              ],
            }
          : path.endsWith("orderbook")
            ? { b: bids, a: asks }
            : lookup
              ? {
                  list: [
                    {
                      orderId,
                      cumExecQty: "0.2",
                      orderStatus: "PartiallyFilled",
                    },
                  ],
                }
              : { orderId },
      };
    case "okx":
      return {
        code: "0",
        msg: "",
        data: [
          path.endsWith("instruments")
            ? {
                instId: symbol,
                quoteCcy: "USDT",
                state: "live",
                tickSz: tick,
                lotSz: step,
                minSz: step,
              }
            : path.endsWith("ticker")
              ? { bidPx: bid, askPx: ask }
              : {
                  sCode: "0",
                  ordId: orderId,
                  accFillSz: "0.2",
                  state: "partially_filled",
                },
        ],
      };
    case "bitget":
      return {
        code: "00000",
        data: path.endsWith("symbols")
          ? [
              {
                symbol,
                quoteCoin: "USDT",
                pricePrecision: "2",
                quantityPrecision: "3",
                minTradeAmount: step,
                minTradeUSDT: "1",
                status: "online",
              },
            ]
          : path.endsWith("orderbook")
            ? book
            : lookup
              ? [{ orderId, baseVolume: "0.2", status: "partially_filled" }]
              : { orderId },
      };
  }
}
