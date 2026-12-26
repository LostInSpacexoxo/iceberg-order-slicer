import { spawnSync } from "node:child_process";
if (process.env.ICEBERG_SLICER_LIVE_DATA !== "1") {
  console.error(
    "Set ICEBERG_SLICER_LIVE_DATA=1 to enable public market requests",
  );
  process.exit(2);
}
if (spawnSync("npm", ["run", "build"], { stdio: "inherit" }).status !== 0)
  process.exit(1);
const { exchanges } = await import("../dist/index.js");
const symbols = {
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
for (const exchange of exchanges) {
  for (const command of ["plan", "run"]) {
    const args = [
      "dist/cli.js",
      command,
      "--exchange",
      exchange,
      "--symbol",
      symbols[exchange],
      "--side",
      "buy",
      "--notional",
      "100",
      "--slices",
      "2",
      "--offset-bps",
      "1",
      "--json",
    ];
    const result = spawnSync(process.execPath, args, {
      encoding: "utf8",
      timeout: 60000,
    });
    try {
      const output = JSON.parse(result.stdout);
      if (
        result.status !== 0 ||
        output.exchange !== exchange ||
        !(command === "plan"
          ? output.children.length === 2 &&
            Number(output.market.bid) > 0 &&
            output.guards.passed
          : output.live === false &&
            output.complete &&
            Number(output.filled) > 0)
      )
        throw Error();
      console.log(exchange, command, "passed");
    } catch {
      console.error(
        exchange,
        command,
        "failed to obtain a usable public result",
      );
      process.exitCode = 1;
    }
  }
}
