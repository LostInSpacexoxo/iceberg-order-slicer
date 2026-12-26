import test from "node:test";
import assert from "node:assert/strict";
import { exchanges, plan } from "../dist/index.js";
import { connect } from "../dist/venues.js";
import { loopback, credentials, response, symbols } from "./fixture.mjs";

credentials();
for (const exchange of exchanges)
  test(exchange, async (t) => {
    const { calls, close } = await loopback((call) => response(exchange, call));
    t.after(close);
    const input = {
      exchange,
      symbol: symbols[exchange],
      side: "buy",
      postOnly: true,
      qty: "1",
      slices: 1,
      price: "100",
    };
    const data = await connect(input).market();
    assert.equal(plan(input, data).scheduled, "1");
    assert.ok(calls.length >= 2);
    for (const c of calls)
      assert.ok(
        !c.headers.authorization &&
          !c.headers["access-sign"] &&
          !c.headers.sign &&
          !c.query.signature &&
          !c.body.signature,
      );
    calls.length = 0;
    const client = connect(input, true);
    const id = await client.place("100", "1");
    assert.equal(id, "123");
    assert.deepEqual(await client.status(id), { filled: "0.2", state: "open" });
    await client.cancel(id);
    const place =
      exchange === "hyperliquid"
        ? calls.find((c) => c.body.action?.type === "order")
        : calls[0];
    const cancel = calls.at(-1);
    assert.equal(place.method, "POST");
    assert.match(cancel.method, /^(POST|DELETE)$/);
    for (const { headers: h, body: b, query: q } of [place, cancel]) {
      switch (exchange) {
        case "gateio":
          assert.ok(h.sign);
          assert.equal(h["x-gate-channel-id"], "gateapinode");
          assert.ok(cancel.path.endsWith("/123"));
          break;
        case "kucoin":
          assert.ok(h["kc-api-sign"] && h["kc-api-partner-sign"]);
          assert.equal(h["kc-api-partner"], "NODESDK");
          assert.ok(cancel.path.endsWith("/123"));
          break;
        case "coinbase":
          assert.ok(h.authorization?.startsWith("Bearer "));
          assert.match(h["user-agent"], /^cbnode\//);
          assert.match(place.body.client_order_id, /^cbnode/);
          assert.deepEqual(cancel.body.order_ids, [id]);
          break;
        case "hyperliquid": {
          assert.ok(b.signature.r && b.signature.s);
          const referral = calls.find(
            (c) => c.body.action?.type === "setReferrer",
          );
          assert.ok(referral.body.signature.r);
          assert.equal(referral.body.action.code, "SIEBLY");
          assert.deepEqual(place.body.action.builder, {
            b: "0x72f1ad41b790228c4bc4c08eb1e007bf6e4448c2",
            f: 100,
          });
          assert.deepEqual(cancel.body.action, {
            type: "cancel",
            cancels: [{ a: 0, o: 123 }],
          });
          break;
        }
        case "kraken":
          assert.ok(h["api-sign"]);
          assert.equal(b.broker, "AA56 N84G TOOP ELJQ");
          assert.equal(cancel.body.txid, id);
          break;
        case "htx":
          assert.ok(q.Signature);
          assert.equal(b.channel_code, "AA8568bd0c");
          assert.match(place.body["client-order-id"], /^AA8568bd0c/);
          assert.ok(cancel.path.endsWith("/123/submitcancel"));
          break;
        case "binance":
          assert.ok(q.signature);
          assert.match(place.query.newClientOrderId, /^x-C5MUFJUJ/);
          assert.equal(cancel.query.orderId, id);
          assert.equal(cancel.query.newClientOrderId, undefined);
          break;
        case "bybit":
          assert.ok(h["x-bapi-sign"]);
          assert.equal(h["x-referer"], "bybitapinode");
          assert.equal(cancel.body.orderId, id);
          break;
        case "okx":
          assert.ok(h["ok-access-sign"]);
          assert.equal(b.tag, "159881cb7207BCDE");
          assert.equal(cancel.body.ordId, id);
          break;
        case "bitget":
          assert.ok(h["access-sign"]);
          assert.equal(h["x-channel-api-code"], "hbnni");
          assert.equal(cancel.body.orderId, id);
          break;
      }
    }
  });
