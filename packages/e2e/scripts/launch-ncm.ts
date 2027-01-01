/**
 * 查找网易云音乐客户端并以远程调试参数启动，输出紧凑 JSON 结果。
 *
 * 用法：
 *   node ./scripts/launch-ncm.ts [--port <num>] [--no-wait] [--timeout-ms <ms>]
 */

import { parseArgs } from "node:util";
import {
	findNcmExecutable,
	isPortAvailable,
	launchNcm,
	readNcmAppVersion,
} from "../lib/ncm-launcher.ts";

const { values } = parseArgs({
	options: {
		port: { type: "string" },
		"no-wait": { type: "boolean", default: false },
		"timeout-ms": { type: "string" },
		check: { type: "boolean", default: false },
	},
	strict: true,
});

const port = values.port !== undefined ? Number(values.port) : undefined;
const timeoutMs =
	values["timeout-ms"] !== undefined ? Number(values["timeout-ms"]) : undefined;

if (values.check) {
	const exePath = findNcmExecutable();
	const checkPort = port ?? 9222;
	const portAvailable = await isPortAvailable(checkPort);
	const appVersion = portAvailable
		? null
		: await readNcmAppVersion(checkPort, 2_000);
	console.log(
		JSON.stringify({ exePath, port: checkPort, portAvailable, appVersion }),
	);
	process.exit(exePath && portAvailable ? 0 : 1);
}

const result = await launchNcm({
	...(port !== undefined ? { port } : {}),
	waitForCdp: !values["no-wait"],
	...(timeoutMs !== undefined ? { timeoutMs } : {}),
});
console.log(JSON.stringify(result));
