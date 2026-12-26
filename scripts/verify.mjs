import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
const dir = mkdtempSync(join(tmpdir(), "iceberg-pack-"));
try {
  const [pack] = JSON.parse(
    execFileSync(
      "npm",
      ["pack", "--json", "--ignore-scripts", "--pack-destination", dir],
      { encoding: "utf8" },
    ),
  );
  const opts = { cwd: dir, encoding: "utf8" };
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "consumer", private: true }),
  );
  execFileSync(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      join(dir, pack.filename),
    ],
    opts,
  );
  const help = execFileSync(
    join(dir, "node_modules", ".bin", "iceberg-order-slicer"),
    ["--help"],
    opts,
  );
  assert.match(help, /iceberg-order-slicer 0\.1\.0/);
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
 import {plan,preview,run,status,cancel,exchanges} from "iceberg-order-slicer"
 if(exchanges.length!==10||![plan,preview,run,status,cancel].every(fn=>typeof fn==='function'))process.exit(1)
 `,
    ],
    opts,
  );
  console.log("Installed tarball, CLI and ESM exports passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
