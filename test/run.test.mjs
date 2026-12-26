import test from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, cancel, status } from "../dist/index.js";
import { loopback, credentials, response } from "./fixture.mjs";

credentials();
const input = {
  exchange: "binance",
  symbol: "BTCUSDT",
  side: "buy",
  qty: "2",
  price: "100",
  slices: 2,
};
async function setup(t, privateCall) {
  const dir = mkdtempSync(join(tmpdir(), "slicer-"));
  const journal = join(dir, "journal.jsonl");
  const events = () =>
    readFileSync(journal, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const requests = [];
  const server = await loopback((call) => {
    if (!call.path.endsWith("/order")) return response("binance", call);
    requests.push(call.method + (call.query.orderId ?? ""));
    return privateCall?.(call);
  });
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    requests,
    journal,
    events,
    options: { journal, live: true, pollMs: 1, maxWaitMs: 2000 },
  };
}
test("replenish only after cumulative full fills", async (t) => {
  let id = 100,
    polls = 0;
  const { requests, events, options } = await setup(t, ({ method }) => {
    if (method === "POST") {
      polls = 0;
      return { orderId: ++id };
    }
    return ++polls === 1
      ? { orderId: id, executedQty: "0.3", status: "PARTIALLY_FILLED" }
      : { orderId: id, executedQty: "1", status: "FILLED" };
  });
  const result = await run(input, options);
  assert.equal(result.filled, "2");
  assert.equal(result.remaining, "0");
  assert.deepEqual(requests, [
    "POST",
    "GET101",
    "GET101",
    "POST",
    "GET102",
    "GET102",
  ]);
  assert.equal(events().filter((e) => e.type === "fill").length, 4);
  assert.deepEqual(await run(undefined, { ...options, resume: true }), result);
  assert.equal(requests.length, 6);
});
test("resume a partial fill after disconnect and torn last record", async (t) => {
  let id = 0,
    polls = 0;
  const { journal, requests, options } = await setup(t, ({ method }) => {
    if (method === "POST") return { orderId: ++id };
    if (++polls === 1)
      return { orderId: id, executedQty: "0.6", status: "PARTIALLY_FILLED" };
    if (polls === 2) return undefined;
    return { orderId: id, executedQty: "1", status: "FILLED" };
  });
  await assert.rejects(run(input, options));
  appendFileSync(journal, '{"type":"fi');
  assert.equal(status(journal).open, "0.4");
  await assert.rejects(
    run({ ...input, qty: "3" }, { ...options, resume: true }),
  );
  assert.equal(
    (await run(undefined, { ...options, resume: true })).filled,
    "2",
  );
  assert.deepEqual(requests, ["POST", "GET1", "GET1", "GET1", "POST", "GET2"]);
});
test("cancel reconciles additional fills and only targets recorded open child", async (t) => {
  let canceled = false,
    polls = 0;
  const { journal, requests, options } = await setup(t, ({ method }) => {
    if (method === "POST") return { orderId: 5 };
    if (method === "DELETE") {
      canceled = true;
      return { orderId: 5 };
    }
    if (++polls === 2) return undefined;
    return {
      orderId: 5,
      executedQty: canceled ? "0.7" : "0.5",
      status: canceled ? "CANCELED" : "PARTIALLY_FILLED",
    };
  });
  await assert.rejects(run(input, options));
  assert.equal((await cancel(journal)).openId, "5");
  assert.equal(requests.length, 3);
  const result = await cancel(journal, { live: true });
  assert.equal(result.canceled, "0.3");
  assert.equal(result.filled, "0.7");
  assert.equal(result.remaining, "1.3");
  await cancel(journal, { live: true });
  await run(undefined, { ...options, resume: true });
  assert.deepEqual(requests, [
    "POST",
    "GET5",
    "GET5",
    "GET5",
    "DELETE5",
    "GET5",
  ]);
});
test("ambiguous placement, conflicting writer, corrupt journal fail closed", async (t) => {
  const { journal, requests, options } = await setup(t);
  await assert.rejects(run(input, options));
  assert.equal(status(journal).ambiguous, true);
  await assert.rejects(
    run(undefined, { ...options, resume: true }),
    /ambiguous/i,
  );
  await assert.rejects(cancel(journal, { live: true }));
  writeFileSync(journal + ".lock", "");
  await assert.rejects(run(input, options), /locked/);
  appendFileSync(journal, "garbage\n");
  assert.throws(() => status(journal));
  assert.deepEqual(requests, ["POST"]);
});
test("dry default, mode isolation, no private calls", async (t) => {
  const { journal, requests } = await setup(t);
  const result = await run(input, { journal });
  assert.equal(result.filled, "2");
  assert.equal(result.live, false);
  await assert.rejects(run(undefined, { journal, resume: true, live: true }));
  await assert.rejects(cancel(journal, { live: true }));
  assert.deepEqual(requests, []);
});
test("timeout preserves a single open order and rejects overfills", async (t) => {
  let over = false;
  const { requests, journal, options } = await setup(t, ({ method }) =>
    method === "POST"
      ? { orderId: 12 }
      : {
          orderId: 12,
          executedQty: over ? "2" : "0.2",
          status: over ? "FILLED" : "PARTIALLY_FILLED",
        },
  );
  await assert.rejects(
    run(input, { ...options, pollMs: 500, maxWaitMs: 200 }),
    /Max wait/,
  );
  assert.equal(status(journal).open, "0.8");
  over = true;
  await assert.rejects(
    run(undefined, { ...options, resume: true }),
    /excessive/,
  );
  assert.equal(requests.filter((x) => x === "POST").length, 1);
  assert.equal(status(journal).filled, "0.2");
});
test("untrusted credentials cannot cancel or resume another account", async (t) => {
  const { requests, journal, options } = await setup(t, ({ method }) =>
    method === "POST" ? { orderId: 12 } : undefined,
  );
  await assert.rejects(run(input, options));
  credentials();
  await assert.rejects(cancel(journal, { live: true }), /account/);
  await assert.rejects(run(undefined, { ...options, resume: true }), /account/);
  assert.deepEqual(requests, ["POST", "GET12"]);
});
test("interruption while placing records the ID and releases the writer lock", async (t) => {
  const controller = new AbortController();
  const { requests, journal, options } = await setup(t, ({ method }) => {
    if (method === "POST") controller.abort();
    return { orderId: 19, executedQty: "0.3", status: "PARTIALLY_FILLED" };
  });
  await assert.rejects(
    run(input, { ...options, signal: controller.signal }),
    /Interrupted/,
  );
  assert.equal(status(journal).openId, "19");
  assert.deepEqual(requests, ["POST"]);
  await assert.rejects(
    run(undefined, { ...options, resume: true, maxWaitMs: 100, pollMs: 500 }),
    /Max wait/,
  );
  assert.deepEqual(requests, ["POST", "GET19"]);
});
