/**
 * 运行 `gsmtc-probe` CLI，必要时提示先执行 `cargo build -p e2e`。
 */

import { spawnSync } from "node:child_process";
import { resolveProbeBinary } from "../lib/probe.ts";

const bin = resolveProbeBinary();
const result = spawnSync(bin, process.argv.slice(2), { stdio: "inherit" });
process.exit(result.status ?? 1);
