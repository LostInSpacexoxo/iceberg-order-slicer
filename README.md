# iceberg-order-slicer 0.1.0

A Node.js 20+ ESM library and CLI for synthetic iceberg limit orders. One child is visible at a time. A confirmed full fill releases the next child. **Execution and cancellation default to dry-run.**

> **Hyperliquid referral and builder fees**
>
> The Siebly SDK uses referral code **SIEBLY**. It may submit a referral and automatically request **0.1% builder-fee approval** when the signer is the main wallet. An API wallet cannot grant approval. Approved orders can include the builder fee in addition to venue fees. Review this before using `--live`. The CLI prints the disclosure to stderr for live Hyperliquid operations.

## Install

After publication, run with npx or add the library with npm.

```sh
npx iceberg-order-slicer@0.1.0 --help
npm install iceberg-order-slicer@0.1.0
```

To install from GitHub, build the TypeScript sources first.

```sh
git clone https://github.com/LostInSpacexoxo/iceberg-order-slicer.git
cd iceberg-order-slicer
npm ci --ignore-scripts
npm run build
npm install --global . --ignore-scripts
iceberg-order-slicer --help
```

## Plan and simulate

Both commands fetch public market data and instrument rules without credentials. Use the exchange's native symbol and case. A simulation checks the schedule against the snapshot, then records an immediate hypothetical fill at each limit. It does not model queue position, latency, market impact or fill probability.

```sh
npx iceberg-order-slicer plan --exchange binance --symbol BTCUSDT --side buy \
  --notional 100 --slices 4 --offset-bps 2 --post-only --json
npx iceberg-order-slicer run --exchange binance --symbol BTCUSDT --side buy \
  --notional 100 --slices 4 --offset-bps 2 --variance-pct 10 --seed sample \
  --journal simulation.jsonl
npx iceberg-order-slicer status --journal simulation.jsonl
```

Choose one value from each row. Pass decimals as ordinary unsigned decimal strings without exponent notation.

| Purpose    | First choice                  | Second choice                                                    |
| ---------- | ----------------------------- | ---------------------------------------------------------------- |
| Parent     | `--qty` in base units         | `--notional` in quote units                                      |
| Visibility | `--display-qty` in base units | `--slices` for an exact count                                    |
| Limit      | `--price` in quote per base   | `--offset-bps` below the bid for buys or above the ask for sells |

- The initial limit stays fixed across replenishment and resume. Buys round down to a tick and sells round up. `--post-only` rejects a crossing price at preflight and sets the venue's maker-only instruction.
- The planner uses whole lots and accounts for base units per contract. It rejects impossible counts, subminimum displays and schedules over 10,000 children. A display-sized schedule can end in a smaller child. Untradeable dust remains unplaced. JSON includes the exact unused quote in `quoteResidual`. Recurring quote-to-base conversions truncate to at least 18 decimals.
- `--variance-pct` ranges from 0 to less than 100. Its default is 0. With jitter, display size is nominal and may be exceeded. Fixed counts reserve lots to keep all children in the variance band rounded outward to whole lots. `--seed` defaults to `0`.
- `--max-notional-usd` defaults to 1000 and `--max-slice-notional-usd` to 250. Caps apply to requested parent and scheduled child notionals at the rounded limit, before fees. USD, USDC and USDT count at parity. There is no FX or depeg adjustment. Sell proceeds at better prices can exceed the planned notional.
- `--max-open-orders` defaults to 1. A higher ceiling still runs serially. Caps are local to one parent.
- `--fee-bps` defaults to 10. The estimate is scheduled quote value times the supplied rate. Supply a rate that includes applicable builder fees. Slippage is signed distance from the initial midpoint in basis points, positive for a more expensive buy or cheaper sell.
- `--json` works with every command. Guard failures exit nonzero before placement.

### Reproducible CLI output

These are actual runs from a built checkout using the local Binance fixture with a bid of 100 and an ask of 101. The prices are synthetic.

```console
$ node --import ./test/preload.mjs dist/cli.js plan --exchange binance --symbol BTCUSDT --side buy --qty 2 --slices 4 --offset-bps 0
binance BTCUSDT buy @ 100  bid 100  ask 101
Guards passed  parent <= 1000 USD  slice <= 250 USD  open <= 1
Slice  Base  Quote
1  0.5  50
2  0.5  50
3  0.5  50
4  0.5  50
Total 2  residual 0  notional 200  estimated fee 0.2  slippage vs mid -49.7512 bps

$ node --import ./test/preload.mjs dist/cli.js run --exchange binance --symbol BTCUSDT --side buy --qty 2 --slices 4 --offset-bps 0
SIMULATION  binance BTCUSDT buy
Filled 2  open 0  remaining 0  canceled 0  residual 0
Schedule complete
```

## Live execution and recovery

**Live orders use real funds.** Add `--live` to a reviewed `run` command with a fresh `--journal` path and credentials in the environment. A new run obtains its own snapshot. Use an explicit price when you need the exact reviewed limit. Keep HTTP tracing off. Public reads stay keyless. Before each live placement the runner refreshes the market and checks the child against the current rules.

- `--poll-ms` defaults to 1000 and `--max-wait-ms` to 300000 for the execution loop. The deadline is checked between requests. An in-flight SDK call can finish later. A timeout, connection failure or interrupt can leave an order open. A first SIGINT or SIGTERM lets a pending placement record its ID before exit.
- Use one trusted local JSONL file per parent. The first record contains the market, plan and every child. Live journals include a one-way fingerprint of the account identifier. Keep the same environment identity for recovery. Never edit, truncate or replay a copied journal against a live account.
- Writes are flushed to disk before proceeding. A sibling `.lock` file holds the writer PID. Stop the runner before live cancellation. After a hard crash, verify the writer has exited before removing a stale lock. Recovery ignores an unterminated final record and rejects malformed complete records.
- `status` reads local state. Remaining means parent minus cumulative fills, including open, canceled and residual amounts. Canceled means the unfilled part of a confirmed canceled child. Completion refers to the tradable schedule.
- `run --resume` takes sizing and pricing from the journal. It checks an outstanding ID before any new placement. Cancellations halt replenishment. An intent without a confirmed ID is ambiguous. Verify exchange history and outstanding orders directly before taking any further action. The slicer refuses to retry or guess an ID.
- `cancel` previews the journal's open child. Adding `--live` rechecks that ID, requests cancellation only if still open and queries final status. An accepted request can remain pending. Check again if an ID remains open. There is no account-wide cancel.

```sh
iceberg-order-slicer status --journal order.jsonl --json
iceberg-order-slicer cancel --journal order.jsonl
```

For a live journal, choose the intended operation. The first command can place additional orders. The second can cancel the recorded open child.

```sh
iceberg-order-slicer run --resume --journal order.jsonl --live
iceberg-order-slicer cancel --journal order.jsonl --live
```

## Venues and credentials

This package uses the Siebly SDKs because they make request signing, reconnects and TypeScript types easy to use. The slicer uses their REST clients and preserves built-in attribution. Each SDK supplies its own signed request format. Binance adds its prefix on placement and cancels by exchange ID. Hyperliquid handles referral and builder approval separately from its signed cancel action.

For spot, use the uppercase exchange name followed by `_API_KEY` and `_API_SECRET`, for example `BINANCE_API_KEY` and `BINANCE_API_SECRET`. The table lists additional requirements. Hyperliquid uses only the two variables shown. Supply credentials through the process environment only.

| Exchange    | Example  | SDK                                                                                                                  | Additional requirements or rules                         |
| ----------- | -------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| gateio      | BTC_USDT | [npm](https://www.npmjs.com/package/gateio-api) · [GitHub](https://github.com/sieblyio/gateio-api)                   | Spot pair precision                                      |
| kucoin      | BTC-USDT | [npm](https://www.npmjs.com/package/kucoin-api) · [GitHub](https://github.com/sieblyio/kucoin-api)                   | `KUCOIN_API_PASSPHRASE`                                  |
| coinbase    | BTC-USD  | [npm](https://www.npmjs.com/package/coinbase-api) · [GitHub](https://github.com/sieblyio/coinbase-api)               | Advanced Trade key name and signing key                  |
| hyperliquid | BTC      | [npm](https://www.npmjs.com/package/@siebly/hyperliquid-api) · [GitHub](https://github.com/sieblyio/hyperliquid-api) | `HYPERLIQUID_PRIVATE_KEY`, `HYPERLIQUID_ACCOUNT_ADDRESS` |
| kraken      | XBTUSD   | [npm](https://www.npmjs.com/package/@siebly/kraken-api) · [GitHub](https://github.com/sieblyio/kraken-api)           | Spot pair alternate name                                 |
| htx         | btcusdt  | [npm](https://www.npmjs.com/package/@siebly/htx-api) · [GitHub](https://github.com/sieblyio/htx-api)                 | `HTX_ACCOUNT_ID`                                         |
| binance     | BTCUSDT  | [npm](https://www.npmjs.com/package/binance) · [GitHub](https://github.com/sieblyio/binance)                         | Spot filters                                             |
| bybit       | BTCUSDT  | [npm](https://www.npmjs.com/package/bybit-api) · [GitHub](https://github.com/sieblyio/bybit-api)                     | V5 spot                                                  |
| okx         | BTC-USDT | [npm](https://www.npmjs.com/package/okx-api) · [GitHub](https://github.com/sieblyio/okx-api)                         | `OKX_API_PASSPHRASE`                                     |
| bitget      | BTCUSDT  | [npm](https://www.npmjs.com/package/bitget-api) · [GitHub](https://github.com/sieblyio/bitget-api)                   | `BITGET_API_PASSPHRASE`                                  |

Hyperliquid targets standard USD perpetuals and can open or increase a position. It uses metadata size decimals, the perpetual price precision rule and a fixed 10 USD minimum because the metadata lacks a minimum value. Other venues use spot. OKX spot supplies minimum size without a separate minimum quote filter. Venue-side checks, balances and account permissions can still prevent placement.

## ESM library

```js
import { preview, plan, run, status, cancel } from "iceberg-order-slicer";

const input = {
  exchange: "kraken",
  symbol: "XBTUSD",
  side: "buy",
  notional: "100",
  slices: 4,
  offsetBps: "2",
  postOnly: true,
};

const { market, schedule } = await preview(input);
const offline = plan(input, market);
const result = await run(input, { journal: "example.jsonl" });
const snapshot = status("example.jsonl");
const cancellationPreview = await cancel("example.jsonl");
```

`plan` is pure. `preview` and `run` fetch market data. Execution options include `live`, `resume`, `pollMs`, `maxWaitMs` and an optional `AbortSignal` named `signal`. Use `run(undefined, { journal, resume: true })` for a simulation resume. Both live recovery and live cancellation require `live: true`.

## Verification

```sh
npm run typecheck
npm run build
npm run lint
npm test
npm run verify:package
```

Offline tests route real SDK requests to loopback and use ephemeral signing material. The package check installs a temporary tarball with lifecycle scripts disabled and tests CLI and ESM loading.

`npm run test:live` exits 2 unless explicitly enabled. `ICEBERG_SLICER_LIVE_DATA=1 npm run test:live` contacts public endpoints for all ten venues and performs both a plan and a simulation for each. Any failure, including regional unavailability, fails the check. No venue is skipped.

MIT licensed. No telemetry or postinstall scripts.
