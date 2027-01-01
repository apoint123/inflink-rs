/**
 * 在标准安装目录查找网易云音乐客户端，检测调试端口占用并携带 CDP 参数启动。
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
	CdpClient,
	type CdpTarget,
	listTargets,
	selectNcmMainTarget,
} from "./cdp.ts";

/** 固定搜索的网易云音乐安装根目录。 */
export const NCM_SEARCH_ROOTS: readonly string[] = [
	"C:\\Program Files\\Netease",
	"C:\\Program Files (x86)\\Netease",
];

const NCM_EXE_NAME = "cloudmusic.exe";
const DEFAULT_CDP_PORT = 9222;
const MAX_SEARCH_DEPTH = 3;

export interface FindNcmOptions {
	searchRoots?: readonly string[];
	maxDepth?: number;
}

export interface LaunchNcmOptions {
	/** 期望的 CDP 端口；未指定时从 9222 起寻找空闲端口。 */
	port?: number;
	/** 显式指定可执行文件路径，省略时在 `searchRoots` 中查找。 */
	exePath?: string;
	/** 自定义搜索根目录（默认 `NCM_SEARCH_ROOTS`）。 */
	searchRoots?: readonly string[];
	/** 附加启动参数。 */
	extraArgs?: readonly string[];
	/** 是否等待 CDP 主页面目标就绪。默认 true。 */
	waitForCdp?: boolean;
	/** 等待 CDP 就绪超时时间（毫秒）。默认 20000。 */
	timeoutMs?: number;
}

export interface LaunchNcmResult {
	exePath: string;
	port: number;
	pid: number | undefined;
	cdpReady: boolean;
	appVersion: string | null;
	target: CdpTarget | null;
}

function searchDirectory(dir: string, remainingDepth: number): string | null {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return null;
	}

	for (const entry of entries) {
		if (entry.isFile() && entry.name.toLowerCase() === NCM_EXE_NAME) {
			return path.join(dir, entry.name);
		}
	}

	if (remainingDepth <= 0) {
		return null;
	}

	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const found = searchDirectory(
			path.join(dir, entry.name),
			remainingDepth - 1,
		);
		if (found) {
			return found;
		}
	}

	return null;
}

/**
 * 在固定安装目录（`C:\Program Files\Netease\`、`C:\Program Files (x86)\Netease\`）查找 `cloudmusic.exe`。
 *
 * 优先匹配 `<root>\CloudMusic\cloudmusic.exe`，未命中时在有限深度内递归搜索。
 */
export function findNcmExecutable(options: FindNcmOptions = {}): string | null {
	const roots = options.searchRoots ?? NCM_SEARCH_ROOTS;
	const maxDepth = options.maxDepth ?? MAX_SEARCH_DEPTH;

	for (const root of roots) {
		const direct = path.join(root, "CloudMusic", NCM_EXE_NAME);
		if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
			return direct;
		}
	}

	for (const root of roots) {
		if (!fs.existsSync(root)) continue;
		const found = searchDirectory(root, maxDepth);
		if (found) {
			return found;
		}
	}

	return null;
}

/** 检测本地 TCP 端口是否空闲可绑定。 */
export function isPortAvailable(
	port: number,
	host = "127.0.0.1",
): Promise<boolean> {
	return new Promise((resolve) => {
		const server = net.createServer();
		server.unref();

		server.once("error", () => {
			resolve(false);
		});

		server.listen(port, host, () => {
			server.close(() => {
				resolve(true);
			});
		});
	});
}

function getEphemeralPort(host = "127.0.0.1"): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.unref();
		server.once("error", reject);
		server.listen(0, host, () => {
			const address = server.address();
			if (!address || typeof address === "string") {
				server.close(() => reject(new Error("无法获取空闲端口")));
				return;
			}
			const { port } = address;
			server.close(() => resolve(port));
		});
	});
}

/** 按顺序探测候选端口，均被占用时向操作系统申请一个临时空闲端口。 */
export async function findAvailablePort(
	preferredPorts: readonly number[] = [DEFAULT_CDP_PORT, 9223, 9224, 9225],
	host = "127.0.0.1",
): Promise<number> {
	for (const port of preferredPorts) {
		if (await isPortAvailable(port, host)) {
			return port;
		}
	}
	return getEphemeralPort(host);
}

/** 轮询等待指定端口的 CDP 主页面目标就绪。 */
export async function waitForCdpTarget(
	port: number,
	timeoutMs = 20_000,
	pollMs = 250,
): Promise<CdpTarget> {
	const deadline = Date.now() + timeoutMs;

	while (true) {
		try {
			const targets = await listTargets(port);
			const target = selectNcmMainTarget(targets);
			if (target?.webSocketDebuggerUrl) {
				return target;
			}
		} catch {
			// 启动初期调试端口尚未就绪，继续轮询
		}

		if (Date.now() >= deadline) {
			throw new Error(`等待网易云 CDP 端口 ${port} 就绪超时 (${timeoutMs}ms)`);
		}
		await new Promise((resolve) => setTimeout(resolve, pollMs));
	}
}

/** 通过 CDP 读取网易云页面全局 `APP_CONF.appver` 版本号；读取失败或超时时返回 `null`。 */
export async function readNcmAppVersion(
	port: number,
	timeoutMs = 5_000,
): Promise<string | null> {
	let client: CdpClient | null = null;
	try {
		const connected = await CdpClient.connect(port);
		client = connected.client;
		const version = await client.waitFor<string | null>(
			`(() => {
				if (typeof APP_CONF === "undefined" || !APP_CONF || !APP_CONF.appver) {
					return null;
				}
				return String(APP_CONF.appver);
			})()`,
			{ timeoutMs, pollMs: 150, label: "读取 APP_CONF.appver" },
		);
		return version;
	} catch {
		return null;
	} finally {
		client?.close();
	}
}

/**
 * 查找网易云客户端、检查调试端口占用并以 `--remote-debugging-port` 启动。
 *
 * 显式传入 `port` 且该端口已被占用时直接抛出错误，避免静默切换端口造成调用方连接错对象；
 * 未传入 `port` 时自动从 9222 起选取空闲端口。
 */
export async function launchNcm(
	options: LaunchNcmOptions = {},
): Promise<LaunchNcmResult> {
	const exePath =
		options.exePath ?? findNcmExecutable({ searchRoots: options.searchRoots });
	if (!exePath) {
		const roots = (options.searchRoots ?? NCM_SEARCH_ROOTS).join("、");
		throw new Error(`未在 ${roots} 中找到 ${NCM_EXE_NAME}`);
	}
	if (!fs.existsSync(exePath)) {
		throw new Error(`网易云可执行文件不存在: ${exePath}`);
	}

	let port: number;
	if (options.port !== undefined) {
		if (
			!Number.isInteger(options.port) ||
			options.port <= 0 ||
			options.port > 65_535
		) {
			throw new Error(`无效的调试端口号: ${options.port}`);
		}
		const available = await isPortAvailable(options.port);
		if (!available) {
			throw new Error(`远程调试端口 ${options.port} 已被占用`);
		}
		port = options.port;
	} else {
		port = await findAvailablePort();
	}

	const args = [
		`--remote-debugging-port=${port}`,
		...(options.extraArgs ?? []),
	];
	const child = spawn(exePath, args, {
		detached: true,
		stdio: "ignore",
		cwd: path.dirname(exePath),
	});

	await new Promise<void>((resolve, reject) => {
		const onSpawn = () => {
			child.removeListener("error", onError);
			resolve();
		};
		const onError = (err: Error) => {
			child.removeListener("spawn", onSpawn);
			reject(new Error(`启动网易云失败 (${exePath}): ${err.message}`));
		};
		child.once("spawn", onSpawn);
		child.once("error", onError);
	});
	child.unref();

	const shouldWait = options.waitForCdp ?? true;
	if (!shouldWait) {
		return {
			exePath,
			port,
			pid: child.pid,
			cdpReady: false,
			appVersion: null,
			target: null,
		};
	}

	const target = await waitForCdpTarget(port, options.timeoutMs ?? 20_000);
	const appVersion = await readNcmAppVersion(port);
	return {
		exePath,
		port,
		pid: child.pid,
		cdpReady: true,
		appVersion,
		target,
	};
}
