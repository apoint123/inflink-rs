/**
 * 封装无状态一次性 `gsmtc-probe` CLI 的调用与强类型结果解析。
 */

import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const PACKAGE_DIR = path.resolve(import.meta.dirname, "..");
const REPO_ROOT = path.resolve(PACKAGE_DIR, "../..");

/** 缩略图元信息。 */
export interface ThumbnailInfo {
	bytes: number;
	format: string | null;
	width: number | null;
	height: number | null;
	readError: string | null;
}

/** 媒体控件可用按钮。 */
export interface ControlsSnapshot {
	play: boolean;
	pause: boolean;
	stop: boolean;
	next: boolean;
	previous: boolean;
	playbackPosition: boolean;
	shuffle: boolean;
	repeat: boolean;
}

/** 播放状态快照。 */
export interface PlaybackSnapshot {
	status: string;
	isShuffleActive: boolean | null;
	autoRepeatMode: string | null;
	controls: ControlsSnapshot;
}

/** 时间线快照（毫秒）。 */
export interface TimelineSnapshot {
	startMs: number;
	endMs: number;
	minSeekMs: number;
	maxSeekMs: number;
	positionMs: number;
}

/** 单个 GSMTC 会话快照。 */
export interface SessionSnapshot {
	sourceApp: string;
	title: string;
	artist: string;
	albumTitle: string;
	genres: string[];
	thumbnail: ThumbnailInfo | null;
	playback: PlaybackSnapshot;
	timeline: TimelineSnapshot;
}

/** 活跃会话简表条目。 */
export interface SessionSummary {
	sourceApp: string;
	title: string;
	status: string;
	genres: string[];
}

/** `snapshot` 输出。 */
export interface SnapshotOutput {
	session: SessionSnapshot | null;
	sessions: SessionSummary[];
}

/** `wait` 输出。 */
export interface WaitOutput {
	matched: boolean;
	elapsedMs: number;
	snapshot: SnapshotOutput;
}

/** `cmd` 输出。 */
export interface ControlOutput {
	action: string;
	accepted: boolean;
	sourceApp: string | null;
	snapshot: SnapshotOutput;
}

/** `record` 事件行。 */
export interface RecordEvent {
	event: string;
	elapsedMs: number;
	session: SessionSnapshot | null;
	sessionCount: number;
}

/** Win32 窗口信息。 */
export interface WindowInfo {
	hwnd: number;
	pid: number;
	className: string;
	title: string;
}

/** `window` 输出。 */
export interface WindowCheckOutput {
	count: number;
	windows: WindowInfo[];
	mainWindows: WindowInfo[];
	foregroundBefore: number;
	foregroundAfter: number | null;
	activatedMain: boolean | null;
}

/** 会话筛选参数。 */
export interface SessionFilter {
	ncmId?: string | number;
	sourceApp?: string;
	matchTitle?: string;
}

/** `wait` 条件参数。 */
export interface WaitOptions extends SessionFilter {
	timeoutMs?: number;
	pollMs?: number;
	visible?: boolean;
	title?: string;
	titleContains?: string;
	genre?: string;
	status?: string;
	hasThumbnail?: boolean;
	shuffle?: boolean;
	repeat?: "None" | "Track" | "List";
	minPositionMs?: number;
	maxPositionMs?: number;
}

/** 解析 `gsmtc-probe.exe` 可执行文件路径。 */
export function resolveProbeBinary(): string {
	const override = process.env.GSMTC_PROBE_PATH;
	if (override) {
		return override;
	}

	const debugPath = path.join(REPO_ROOT, "target/debug/gsmtc-probe.exe");
	if (fs.existsSync(debugPath)) {
		return debugPath;
	}

	const releasePath = path.join(REPO_ROOT, "target/release/gsmtc-probe.exe");
	if (fs.existsSync(releasePath)) {
		return releasePath;
	}

	throw new Error(
		`未找到 gsmtc-probe.exe（已检查 ${debugPath}）。请先运行: cargo build -p e2e`,
	);
}

function appendFilterArgs(args: string[], filter?: SessionFilter): void {
	if (!filter) return;
	if (filter.ncmId !== undefined) {
		args.push("--ncm-id", String(filter.ncmId));
	}
	if (filter.sourceApp) {
		args.push("--source-app", filter.sourceApp);
	}
	if (filter.matchTitle) {
		args.push("--match-title", filter.matchTitle);
	}
}

async function execProbe<T>(
	args: string[],
	options: { allowExitOne?: boolean } = {},
): Promise<{ code: number; data: T }> {
	const bin = resolveProbeBinary();
	try {
		const { stdout } = await execFileAsync(bin, args, {
			maxBuffer: 8 * 1024 * 1024,
			windowsHide: true,
		});
		return { code: 0, data: JSON.parse(stdout.trim()) as T };
	} catch (error) {
		const err = error as { code?: number; stdout?: string; stderr?: string };
		const stdout = (err.stdout ?? "").trim();
		if (options.allowExitOne && err.code === 1 && stdout.startsWith("{")) {
			return { code: 1, data: JSON.parse(stdout) as T };
		}
		const detail = (err.stderr ?? stdout ?? String(error)).trim();
		throw new Error(`gsmtc-probe ${args.join(" ")} 失败: ${detail}`);
	}
}

/** 采集一次 GSMTC 会话快照。 */
export async function probeSnapshot(
	filter?: SessionFilter,
): Promise<SnapshotOutput> {
	const args = ["snapshot"];
	appendFilterArgs(args, filter);
	const { data } = await execProbe<SnapshotOutput>(args);
	return data;
}

/** 等待 GSMTC 会话满足指定条件，超时返回 `matched: false`。 */
export async function probeWait(options: WaitOptions): Promise<WaitOutput> {
	const args = ["wait"];
	appendFilterArgs(args, options);
	if (options.timeoutMs !== undefined) {
		args.push("--timeout-ms", String(options.timeoutMs));
	}
	if (options.pollMs !== undefined) {
		args.push("--poll-ms", String(options.pollMs));
	}
	if (options.visible !== undefined) {
		args.push("--visible", String(options.visible));
	}
	if (options.title !== undefined) {
		args.push("--title", options.title);
	}
	if (options.titleContains !== undefined) {
		args.push("--title-contains", options.titleContains);
	}
	if (options.genre !== undefined) {
		args.push("--genre", options.genre);
	}
	if (options.status !== undefined) {
		args.push("--status", options.status);
	}
	if (options.hasThumbnail !== undefined) {
		args.push("--has-thumbnail", String(options.hasThumbnail));
	}
	if (options.shuffle !== undefined) {
		args.push("--shuffle", String(options.shuffle));
	}
	if (options.repeat !== undefined) {
		args.push("--repeat", options.repeat);
	}
	if (options.minPositionMs !== undefined) {
		args.push("--min-position-ms", String(options.minPositionMs));
	}
	if (options.maxPositionMs !== undefined) {
		args.push("--max-position-ms", String(options.maxPositionMs));
	}

	const { data } = await execProbe<WaitOutput>(args, { allowExitOne: true });
	return data;
}

/** 下发一次 GSMTC 反向控制指令。 */
export async function probeCmd(
	action:
		| "play"
		| "pause"
		| "stop"
		| "next"
		| "prev"
		| "seek"
		| "shuffle"
		| "repeat",
	value?: string | number | boolean,
	filter?: SessionFilter,
): Promise<ControlOutput> {
	const args = ["cmd", action];
	if (value !== undefined) {
		args.push(String(value));
	}
	appendFilterArgs(args, filter);
	const { data } = await execProbe<ControlOutput>(args, { allowExitOne: true });
	return data;
}

/** 检查 SMTC 隐藏窗口与宿主主窗口。 */
export async function probeWindow(
	options: {
		pid?: number;
		className?: string;
		mainClassName?: string;
		activate?: boolean;
	} = {},
): Promise<WindowCheckOutput> {
	const args = ["window"];
	if (options.pid !== undefined) {
		args.push("--pid", String(options.pid));
	}
	if (options.className) {
		args.push("--class", options.className);
	}
	if (options.mainClassName) {
		args.push("--main-class", options.mainClassName);
	}
	if (options.activate) {
		args.push("--activate");
	}
	const { data } = await execProbe<WindowCheckOutput>(args);
	return data;
}

/**
 * 启动一次有界时长的 GSMTC 事件录制。
 *
 * 调用方先 `await recorder.ready` 确保 WinRT 订阅就绪，再触发业务动作，
 * 最后 `await recorder.done` 获取完整事件序列。
 */
export function startProbeRecord(
	durationMs: number,
	filter?: SessionFilter,
	pollMs?: number,
): { ready: Promise<RecordEvent>; done: Promise<RecordEvent[]> } {
	const bin = resolveProbeBinary();
	const args = ["record", "--duration-ms", String(durationMs)];
	if (pollMs !== undefined) {
		args.push("--poll-ms", String(pollMs));
	}
	appendFilterArgs(args, filter);

	const child = spawn(bin, args, {
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});

	const events: RecordEvent[] = [];
	let stderr = "";
	let resolveReady: ((ev: RecordEvent) => void) | null = null;
	let rejectReady: ((err: Error) => void) | null = null;

	const ready = new Promise<RecordEvent>((resolve, reject) => {
		resolveReady = resolve;
		rejectReady = reject;
	});

	const rl = readline.createInterface({ input: child.stdout });
	rl.on("line", (line) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		const parsed = JSON.parse(trimmed) as RecordEvent;
		events.push(parsed);
		if (parsed.event === "ready" && resolveReady) {
			const cb = resolveReady;
			resolveReady = null;
			rejectReady = null;
			cb(parsed);
		}
	});

	child.stderr.on("data", (chunk) => {
		stderr += String(chunk);
	});

	const done = new Promise<RecordEvent[]>((resolve, reject) => {
		child.on("error", (err) => {
			if (rejectReady) {
				const cb = rejectReady;
				resolveReady = null;
				rejectReady = null;
				cb(err);
			}
			reject(err);
		});
		child.on("close", (code) => {
			rl.close();
			if (code !== 0) {
				const err = new Error(
					`gsmtc-probe record 退出码 ${code}: ${stderr.trim()}`,
				);
				if (rejectReady) {
					const cb = rejectReady;
					resolveReady = null;
					rejectReady = null;
					cb(err);
				}
				reject(err);
				return;
			}
			if (rejectReady) {
				const cb = rejectReady;
				resolveReady = null;
				rejectReady = null;
				cb(new Error("gsmtc-probe record 在输出 ready 前已结束"));
			}
			resolve(events);
		});
	});

	return { ready, done };
}
