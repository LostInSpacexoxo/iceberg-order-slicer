import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  check,
  count,
  decimal,
  plan,
  target,
  type Input,
  type Market,
} from "./plan.js";
import { Ledger, same, status, withJournal, type Header } from "./journal.js";
import { connect, type Venue } from "./venues.js";

export interface RunOptions {
  journal?: string;
  live?: boolean;
  resume?: boolean;
  pollMs?: number;
  maxWaitMs?: number;
  signal?: AbortSignal;
}
function account(input: Input) {
  const key =
    input.exchange === "hyperliquid"
      ? "HYPERLIQUID_ACCOUNT_ADDRESS"
      : input.exchange.toUpperCase() + "_API_KEY";
  return createHash("sha256")
    .update(process.env[key] ?? "")
    .update(input.exchange === "htx" ? ":" + process.env.HTX_ACCOUNT_ID : "")
    .digest("hex");
}
function authenticated(ledger: Ledger) {
  const { header } = ledger;
  check(header.live, "Cannot trade a simulation");
  check(
    !ledger.ambiguous,
    "Ambiguous placement. Reconcile at venue before continuing",
  );
  const api = connect(header.input, true);
  check(header.account === account(header.input), "Journal account mismatch");
  return api;
}
export async function preview(input: Input) {
  const market = await connect(input).market();
  return { market, schedule: plan(input, market) };
}

async function reconcile(ledger: Ledger, api: Venue) {
  const id = ledger.openId!;
  const result = await api.status(id);
  const filled = decimal(result.filled, true)
    .mul(ledger.header.market.multiplier)
    .toFixed();
  ledger.record({ type: "fill", id, state: result.state, filled });
}

function revalidate(ledger: Ledger, market: Market) {
  const { input, schedule } = ledger.header;
  const { price } = schedule;
  const child = ledger.child!;
  const single = plan(
    {
      ...input,
      qty: child.qty,
      notional: undefined,
      displayQty: undefined,
      slices: 1,
      price,
      offsetBps: undefined,
    },
    market,
  );
  check(
    single.price === price && same(single.children[0], child),
    "Venue rules changed",
  );
}

export async function run(input: Input | undefined, options: RunOptions = {}) {
  const { live = false, resume = false, journal } = options;
  check(
    typeof live === "boolean" && typeof resume === "boolean",
    "Invalid execution mode",
  );
  check(!(live || resume) || journal, "Journal required");
  const poll = count(options.pollMs ?? 1000),
    maxWait = count(options.maxWaitMs ?? 300000);
  // Snapshot only supported fields. Never serialize runtime options or SDK configs.
  const request = input && clean(input);
  const { signal } = options;
  const guardSignal = () =>
    check(!signal?.aborted, "Interrupted. Inspect journal before resuming");
  guardSignal();
  async function start(): Promise<Header> {
    check(request, "Order parameters required");
    if (live) connect(request, true);
    const identity = live ? account(request) : undefined;
    const { market, schedule } = await preview(request);
    return {
      type: "plan",
      version: 1,
      live,
      ...(live ? { account: identity } : {}),
      input: request,
      market,
      schedule,
    };
  }
  return withJournal(journal, resume ? undefined : start, async (ledger) => {
    const { header } = ledger;
    check(header.live === live, "Journal mode mismatch");
    check(!request || same(request, header.input), "Journal parameters differ");
    check(
      !ledger.ambiguous,
      "Ambiguous placement. Reconcile at venue before continuing",
    );
    const api = live ? authenticated(ledger) : undefined;
    const deadline = performance.now() + maxWait;
    const timeLeft = () => deadline - performance.now();
    const guardTime = () => {
      guardSignal();
      check(
        timeLeft() > 0,
        "Max wait reached. Inspect journal before resuming",
      );
    };
    while (ledger.child) {
      if (ledger.openId) {
        if (api) {
          guardTime();
          await reconcile(ledger, api);
        } else
          ledger.record({
            type: "fill",
            id: ledger.openId,
            state: "filled",
            filled: ledger.child.qty,
          });
        if (ledger.stopped) break;
        if (ledger.openId) {
          const wakeAt = Math.min(deadline, performance.now() + poll);
          try {
            // setTimeout truncates fractional milliseconds and may wake early.
            while (performance.now() < wakeAt) {
              await delay(Math.ceil(wakeAt - performance.now()), undefined, {
                signal,
              });
            }
          } catch (error) {
            guardSignal();
            throw error;
          }
        }
        continue;
      }
      if (ledger.stopped) break;
      guardTime();
      if (live || resume)
        revalidate(ledger, await connect(header.input).market());
      guardTime();
      ledger.record({ type: "intent", index: ledger.index });
      const id = api
        ? await api.place(header.schedule.price, ledger.child.units)
        : "sim-" + ledger.index;
      ledger.record({ type: "placed", id });
    }
    return ledger.summary();
  });
}

export async function cancel(
  journal: string,
  options: { live?: boolean } = {},
) {
  if (options.live !== true) return status(journal);
  return withJournal(journal, undefined, async (ledger) => {
    const api = authenticated(ledger);
    if (ledger.openId) {
      await reconcile(ledger, api);
      const id = ledger.openId;
      if (id) {
        ledger.record({ type: "cancel-requested", id });
        await api.cancel(id);
        ledger.record({ type: "cancel-accepted", id });
        await reconcile(ledger, api);
      }
    }
    return ledger.summary();
  });
}
function clean(input: Input) {
  target(input);
  const {
    exchange,
    symbol,
    side,
    qty,
    notional,
    displayQty,
    slices,
    price,
    offsetBps,
    variancePct,
    seed,
    postOnly,
    maxNotionalUsd,
    maxSliceNotionalUsd,
    maxOpen,
    feeBps,
  } = input;
  return Object.fromEntries(
    Object.entries({
      exchange,
      symbol,
      side,
      qty,
      notional,
      displayQty,
      slices,
      price,
      offsetBps,
      variancePct,
      seed,
      postOnly,
      maxNotionalUsd,
      maxSliceNotionalUsd,
      maxOpen,
      feeBps,
    }).filter(([, v]) => v !== undefined),
  ) as unknown as Input;
}
