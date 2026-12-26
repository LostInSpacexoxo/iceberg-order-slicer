# Guarded iceberg slicer v0.1.0

## Goal

Provide a Node 20+ ESM library and CLI to plan, simulate, execute, inspect and cancel a visible reserve limit order through ten Siebly SDKs.

## Decisions

- Use venue-native symbols, nine spot markets and Hyperliquid USD perpetuals. Treat USD, USDC and USDT equally for quote caps. Use decimal arithmetic, conservative rounding and a fixed limit derived at planning time.
- Bound fixed-count jitter across the full schedule to the nominal band rounded outward to whole lots. Report exact leftover quote and truncate recurring base equivalents to at least 18 decimals.
- Serialize child orders even when the open-order ceiling is higher. Persist the plan and write placement intent before sending an order. Fail closed on ambiguous placement or inconsistent state. Resume by reconciling known IDs and cumulative fills.
- Keep simulations isolated from live journals. Use SDK defaults for attribution, environment-only credentials and explicit live opt-in.
- Test against loopback with ephemeral keys. Provide a separately gated public-data check.

## Acceptance criteria

- All ten clients supply market rules and prices, sign order and cancel requests, and preserve built-in attribution.
- Plans account for minimums, caps, residual, fees and slippage. A partial fill never releases a new child. Resuming never overspends the parent. Cancellation is limited to journaled open IDs.
- Package installs without scripts, exports the ESM API and provides help and usage documentation including Hyperliquid fees.

## Test plan

Run decimal and journal tests, SDK fixture and lifecycle tests, public-test gate, typecheck, build, Prettier and installed tarball checks. Do not contact production endpoints during development.
