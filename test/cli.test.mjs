import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { exchanges } from "../dist/index.js";
import { symbols } from "./fixture.mjs";

const args = [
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
function cli(argv, extra = {}) {
  return spawnSync(
    process.execPath,
    ["--import", "./test/preload.mjs", "dist/cli.js", ...argv],
    { encoding: "utf8", timeout: 15000, env: { ...process.env, ...extra } },
  );
}
for (const venue of exchanges)
  test("public plan and dry run on loopback for " + venue, () => {
    for (const command of ["plan", "run"]) {
      const result = cli([
        command,
        "--exchange",
        venue,
        "--symbol",
        symbols[venue],
        ...args,
      ]);
      assert.equal(result.status, 0, result.stderr);
      const data = JSON.parse(result.stdout);
      if (command === "plan") {
        assert.equal(data.guards.passed, true);
        assert.equal(data.children.length, 2);
      } else {
        assert.equal(data.live, false);
        assert.ok(data.complete && Number(data.filled) > 0);
      }
    }
  });
test("live mode requires env and discloses Hyperliquid fees without exposing key material", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "slicer-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const value = randomBytes(32).toString("hex");
  const result = cli(
    [
      "run",
      "--live",
      "--journal",
      join(dir, "journal.jsonl"),
      "--exchange",
      "hyperliquid",
      "--symbol",
      "BTC",
      ...args,
    ],
    { HYPERLIQUID_PRIVATE_KEY: value, HYPERLIQUID_ACCOUNT_ADDRESS: "" },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /SIEBLY.*0\.1%/);
  assert.match(result.stderr, /HYPERLIQUID_ACCOUNT_ADDRESS/);
  assert.ok(!(result.stdout + result.stderr).includes(value));
});
test("no accidental live flags or unrestricted cancellation", () => {
  for (const argv of [
    ["plan", "--live"],
    ["run", "--live"],
    ["cancel", "--live"],
    ["cancel", "--order-id", "42"],
    ["run", "--qty", "1", "--qty", "2"],
  ])
    assert.equal(cli(argv).status, 1);
});
test("public test gate exits 2", () => {
  const r = spawnSync(process.execPath, ["scripts/live.mjs"], {
    env: { ...process.env, ICEBERG_SLICER_LIVE_DATA: "" },
  });
  assert.equal(r.status, 2);
});
