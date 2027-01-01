/**
 * E2E 测试辅助工具函数。
 */

import { startProbeRecord } from "../lib/probe.ts";

/** 在无匹配会话过滤条件下执行一次短时录制，验证 ready/done 生命周期。 */
export async function probeRecordSelfTest(durationMs: number) {
	const rec = startProbeRecord(durationMs, {
		sourceApp: "__nonexistent_app_for_test__",
	});
	await rec.ready;
	return rec.done;
}

/** 读取需要从环境变量指定的 CDP 调试端口。 */
export function resolveCdpPort(): number {
	const raw = process.env.NCM_CDP_PORT;
	if (!raw) {
		return 9222;
	}
	const port = Number(raw);
	if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
		throw new Error(`无效的 NCM_CDP_PORT: ${raw}`);
	}
	return port;
}
