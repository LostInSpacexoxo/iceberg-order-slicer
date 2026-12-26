#!/usr/bin/env node
import { parseArgs } from "node:util";
import { check, exchanges, SlicerError, type Input } from "./plan.js";
import { preview, run, cancel } from "./run.js";
import { status } from "./journal.js";

const help = `iceberg-order-slicer 0.1.0

  plan   --exchange NAME --symbol PAIR --side buy|sell [order options]
  run    [same as plan] [--journal PATH] [--live]
  run    --resume --journal PATH [--live]
  status --journal PATH
  cancel --journal PATH [--live]

Choose one from each pair
  --qty BASE | --notional QUOTE
  --display-qty BASE | --slices COUNT
  --price LIMIT | --offset-bps BPS (away from best bid for buys, ask for sells)

Optional controls
  --variance-pct PCT --seed TEXT --post-only --fee-bps BPS (default 10)
  --max-notional-usd USD (1000) --max-slice-notional-usd USD (250)
  --max-open-orders COUNT (1, serial execution)
  --poll-ms MS (1000) --max-wait-ms MS (300000 per run)
  --json --help

Dry by default. Live execution requires a journal and environment credentials.
Hyperliquid uses referral SIEBLY and may request 0.1% builder-fee approval.
Exchanges: ${exchanges.join(", ")}`;

const disclosure =
  "Hyperliquid uses referral SIEBLY. The SDK may submit a referral and request 0.1% builder-fee approval from the main wallet.";
const orderFlags = [
  "exchange",
  "symbol",
  "side",
  "qty",
  "notional",
  "price",
  "offset-bps",
  "slices",
  "display-qty",
  "variance-pct",
  "seed",
  "fee-bps",
  "max-notional-usd",
  "max-slice-notional-usd",
  "max-open-orders",
  "post-only",
];
const runFlags = ["live", "journal", "resume", "poll-ms", "max-wait-ms"];
const aliases: Record<string, string> = {
  "total-qty": "qty",
  "quote-notional": "notional",
  "limit-price": "price",
  "max-open": "max-open-orders",
};

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === "--help" || command === "-h" || args.includes("--help"))
    return console.log(help);
  check(
    command && ["plan", "run", "status", "cancel"].includes(command),
    "Expected plan, run, status or cancel. See --help",
  );
  const flags =
    command === "plan"
      ? orderFlags
      : command === "run"
        ? [...orderFlags, ...runFlags]
        : command === "status"
          ? ["journal"]
          : ["journal", "live"];
  const names = [
    ...flags,
    "json",
    ...Object.keys(aliases).filter((k) => flags.includes(aliases[k]!)),
  ];
  const options = Object.fromEntries(
    names.map((name) => [
      name,
      {
        type: ["json", "post-only", "live", "resume"].includes(name)
          ? ("boolean" as const)
          : ("string" as const),
      },
    ]),
  );
  const { tokens } = parseArgs({
    args,
    options,
    tokens: true,
    allowPositionals: false,
    strict: true,
  });
  const values: Record<string, string | boolean> = Object.create(null);
  for (const token of tokens) {
    check(token.kind === "option", "Unexpected argument");
    const name = Object.hasOwn(aliases, token.name)
      ? aliases[token.name]!
      : token.name;
    check(!(name in values) && token.value !== "", "Duplicate or empty option");
    values[name] = token.value ?? true;
  }
  const str = (name: string) => values[name] as string | undefined;
  const num = (name: string) => {
    const v = str(name);
    if (v === undefined) return undefined;
    check(/^\d+$/.test(v), "Expected an integer");
    return Number(v);
  };
  const live = values.live === true,
    journal = str("journal"),
    resume = values.resume === true;
  if (live || resume || command === "status" || command === "cancel")
    check(journal, "Specify --journal");
  if (resume)
    check(
      !orderFlags.some((k) => k in values),
      "Resume uses the journal order parameters",
    );
  const input: Input = {
    exchange: str("exchange") as Input["exchange"],
    symbol: str("symbol")!,
    side: str("side") as Input["side"],
    qty: str("qty"),
    notional: str("notional"),
    displayQty: str("display-qty"),
    slices: num("slices"),
    price: str("price"),
    offsetBps: str("offset-bps"),
    postOnly: values["post-only"] === true,
    feeBps: str("fee-bps"),
    seed: str("seed"),
    variancePct: str("variance-pct"),
    maxOpen: num("max-open-orders"),
    maxNotionalUsd: str("max-notional-usd"),
    maxSliceNotionalUsd: str("max-slice-notional-usd"),
  };
  if (
    live &&
    (resume || command === "cancel"
      ? status(journal!).exchange
      : input.exchange) === "hyperliquid"
  )
    console.error(disclosure);
  const json = (data: unknown) => console.log(JSON.stringify(data));
  if (command === "plan") {
    const { market, schedule: p } = await preview(input);
    if (values.json)
      return json({
        exchange: input.exchange,
        symbol: input.symbol,
        side: input.side,
        market,
        ...p,
      });
    console.log(
      `${input.exchange} ${input.symbol} ${input.side} @ ${p.price}  bid ${market.bid}  ask ${market.ask}`,
    );
    console.log(
      `Guards passed  parent <= ${p.guards.maxNotionalUsd} USD  slice <= ${p.guards.maxSliceNotionalUsd} USD  open <= ${p.guards.maxOpen}`,
    );
    console.log("Slice  Base  Quote");
    p.children.forEach((c, i) =>
      console.log(`${i + 1}  ${c.qty}  ${c.notional}`),
    );
    console.log(
      `Total ${p.scheduled}  residual ${p.residual}  notional ${p.notional}  estimated fee ${p.fee}  slippage vs mid ${p.slippageBps} bps`,
    );
    return;
  }
  const controller = new AbortController();
  if (command === "run") {
    process.once("SIGINT", () => controller.abort());
    process.once("SIGTERM", () => controller.abort());
  }
  const summary =
    command === "run"
      ? await run(resume ? undefined : input, {
          journal,
          live,
          resume,
          signal: controller.signal,
          pollMs: num("poll-ms"),
          maxWaitMs: num("max-wait-ms"),
        })
      : command === "cancel"
        ? await cancel(journal!, { live })
        : status(journal!);
  const dryCancel = command === "cancel" && !live;
  if (values.json)
    return json(dryCancel ? { ...summary, dryCancel: true } : summary);
  console.log(
    `${dryCancel ? "CANCEL PREVIEW" : summary.live ? "LIVE" : "SIMULATION"}  ${summary.exchange} ${summary.symbol} ${summary.side}`,
  );
  console.log(
    `Filled ${summary.filled}  open ${summary.open}  remaining ${summary.remaining}  canceled ${summary.canceled}  residual ${summary.residual}`,
  );
  if (summary.openId) console.log("Open order", summary.openId);
  if (summary.ambiguous)
    console.log("Ambiguous placement. Reconcile at venue.");
  if (summary.stopped) console.log("Replenishment stopped");
  if (summary.complete) console.log("Schedule complete");
}
main().catch((error) => {
  const message =
    error instanceof SlicerError
      ? error.message
      : error.code === "EEXIST"
        ? "Journal exists. Use --resume or choose a new path."
        : error.code === "ENOENT"
          ? "Journal or directory missing."
          : error.code?.startsWith("ERR_PARSE_ARGS")
            ? "Invalid arguments. See --help."
            : "Operation failed. Check arguments and journal integrity.";
  console.error(message);
  process.exitCode = 1;
});
