/**
 * 基于 Node.js 原生 WebSocket 的轻量 CDP 客户端。
 *
 * 面向网易云音乐嵌入的 Chromium 91：通过 `eval` / `waitFor` 注入的表达式
 * 必须兼容 Chromium 91（避免 `structuredClone`、`Object.hasOwn`、`Array.prototype.at` 等新特性）。
 */

export interface CdpTarget {
	id: string;
	type: string;
	title: string;
	url: string;
	webSocketDebuggerUrl?: string;
}

export interface ConsoleEntry {
	level: string;
	text: string;
	timestamp: number;
}

export interface ExceptionEntry {
	text: string;
	description: string;
	url: string;
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
}

interface CdpMessage {
	id?: number;
	method?: string;
	params?: Record<string, unknown>;
	result?: unknown;
	error?: { code?: number; message?: string };
}

/** 查询指定调试端口下暴露的全部 CDP 目标。 */
export async function listTargets(port: number): Promise<CdpTarget[]> {
	const url = `http://127.0.0.1:${port}/json/list`;
	const res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
	if (!res.ok) {
		throw new Error(`查询 CDP 目标失败 (${res.status}): ${url}`);
	}
	return (await res.json()) as CdpTarget[];
}

/** 挑选网易云主页面渲染目标（优先 `orpheus://orpheus/`，排除启动页与 devtools）。 */
export function selectNcmMainTarget(targets: CdpTarget[]): CdpTarget | null {
	const pageTargets = targets.filter(
		(t) => t.type === "page" && Boolean(t.webSocketDebuggerUrl),
	);
	const mainApp = pageTargets.find((t) =>
		t.url.toLowerCase().includes("orpheus://orpheus/"),
	);
	if (mainApp) return mainApp;
	return null;
}

/** 最小化 CDP 会话封装。 */
export class CdpClient {
	private readonly ws: WebSocket;
	private nextId = 1;
	private readonly pending = new Map<number, PendingRequest>();
	private readonly consoleLogs: ConsoleEntry[] = [];
	private readonly exceptions: ExceptionEntry[] = [];
	private closed = false;

	private constructor(ws: WebSocket) {
		this.ws = ws;
		ws.addEventListener("message", (event) => {
			this.handleMessage(String(event.data));
		});
		ws.addEventListener("close", () => {
			this.closed = true;
			const err = new Error("CDP WebSocket 连接已关闭");
			for (const entry of this.pending.values()) {
				entry.reject(err);
			}
			this.pending.clear();
		});
	}

	/** 连接到指定端口上的目标页面（默认选择网易云主页面）。 */
	public static async connect(
		port: number,
		matcher: (targets: CdpTarget[]) => CdpTarget | null = selectNcmMainTarget,
	): Promise<{ client: CdpClient; target: CdpTarget }> {
		const targets = await listTargets(port);
		const target = matcher(targets);
		if (!target?.webSocketDebuggerUrl) {
			const summary = targets.map((t) => `${t.type}:${t.url}`).join(", ");
			throw new Error(
				`未在端口 ${port} 找到网易云主页面目标（现有: ${summary}）`,
			);
		}

		const ws = new WebSocket(target.webSocketDebuggerUrl);
		await new Promise<void>((resolve, reject) => {
			const onOpen = () => {
				cleanup();
				resolve();
			};
			const onError = () => {
				cleanup();
				reject(
					new Error(`连接 CDP WebSocket 失败: ${target.webSocketDebuggerUrl}`),
				);
			};
			const cleanup = () => {
				ws.removeEventListener("open", onOpen);
				ws.removeEventListener("error", onError);
			};
			ws.addEventListener("open", onOpen);
			ws.addEventListener("error", onError);
		});

		const client = new CdpClient(ws);
		await client.send("Runtime.enable");
		await client.send("Page.enable");
		return { client, target };
	}

	/** 发送原始 CDP 命令并等待响应。 */
	public send<T = Record<string, unknown>>(
		method: string,
		params: Record<string, unknown> = {},
	): Promise<T> {
		if (this.closed) {
			return Promise.reject(new Error("CDP 连接已关闭"));
		}

		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			this.pending.set(id, {
				resolve: (value) => resolve(value as T),
				reject,
			});
			this.ws.send(JSON.stringify({ id, method, params }));
		});
	}

	/** 在页面上下文执行 JS 表达式并返回反序列化后的值。 */
	public async eval<T>(
		expression: string,
		options: { awaitPromise?: boolean } = {},
	): Promise<T> {
		const response = await this.send<{
			result?: { type?: string; value?: T; description?: string };
			exceptionDetails?: {
				text?: string;
				exception?: { description?: string };
			};
		}>("Runtime.evaluate", {
			expression,
			returnByValue: true,
			awaitPromise: options.awaitPromise ?? true,
		});

		if (response.exceptionDetails) {
			const detail =
				response.exceptionDetails.exception?.description ??
				response.exceptionDetails.text ??
				"未知页面异常";
			throw new Error(`CDP eval 异常: ${detail}`);
		}

		return response.result?.value as T;
	}

	/** 轮询等待页面表达式返回真值。 */
	public async waitFor<T>(
		expression: string,
		options: { timeoutMs?: number; pollMs?: number; label?: string } = {},
	): Promise<T> {
		const timeoutMs = options.timeoutMs ?? 8_000;
		const pollMs = options.pollMs ?? 150;
		const deadline = Date.now() + timeoutMs;

		while (true) {
			const value = await this.eval<T>(expression);
			if (value) {
				return value;
			}
			if (Date.now() >= deadline) {
				const desc = options.label ?? expression;
				throw new Error(`等待页面条件超时 (${timeoutMs}ms): ${desc}`);
			}
			await new Promise((resolve) => setTimeout(resolve, pollMs));
		}
	}

	/** 刷新当前页面并等待新文档完成替换。 */
	public async reload(ignoreCache = false, timeoutMs = 15_000): Promise<void> {
		const token = `${Date.now()}-${Math.random()}`;
		await this.eval(`window.__inflinkReloadToken = ${JSON.stringify(token)};`, {
			awaitPromise: false,
		});
		await this.send("Page.reload", { ignoreCache });
		const deadline = Date.now() + timeoutMs;
		while (true) {
			try {
				const sameDoc = await this.eval<boolean>(
					`window.__inflinkReloadToken === ${JSON.stringify(token)}`,
					{ awaitPromise: false },
				);
				if (!sameDoc) {
					return;
				}
			} catch {
				// 页面销毁/切换上下文期间 eval 会短暂报错，继续轮询新文档
			}
			if (Date.now() >= deadline) {
				throw new Error(`等待 Page.reload 进入新文档超时 (${timeoutMs}ms)`);
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}

	/** 读取已捕获的控制台日志副本。 */
	public getConsoleLogs(): ConsoleEntry[] {
		return [...this.consoleLogs];
	}

	/** 读取已捕获的未处理异常文本副本。 */
	public getExceptions(): string[] {
		return this.exceptions.map((entry) => entry.description);
	}

	/** 读取包含来源信息的未处理异常明细副本。 */
	public getExceptionDetails(): ExceptionEntry[] {
		return [...this.exceptions];
	}

	/** 清空已捕获日志与异常。 */
	public clearLogs(): void {
		this.consoleLogs.length = 0;
		this.exceptions.length = 0;
	}

	/** 关闭 CDP WebSocket 连接。 */
	public close(): void {
		if (this.closed) return;
		this.closed = true;
		this.ws.close();
	}

	private handleMessage(raw: string): void {
		const msg = JSON.parse(raw) as CdpMessage;

		if (typeof msg.id === "number") {
			const entry = this.pending.get(msg.id);
			if (!entry) return;
			this.pending.delete(msg.id);
			if (msg.error) {
				entry.reject(
					new Error(
						`CDP 错误 (${msg.error.code ?? -1}): ${msg.error.message ?? "unknown"}`,
					),
				);
			} else {
				entry.resolve(msg.result);
			}
			return;
		}

		if (msg.method === "Runtime.consoleAPICalled" && msg.params) {
			const args = Array.isArray(msg.params.args) ? msg.params.args : [];
			const text = args
				.map((arg) => {
					const obj = arg as { value?: unknown; description?: string };
					if (obj.value !== undefined) return String(obj.value);
					return obj.description ?? "";
				})
				.join(" ");
			this.consoleLogs.push({
				level: String(msg.params.type ?? "log"),
				text,
				timestamp: Number(msg.params.timestamp ?? Date.now()),
			});
			return;
		}

		if (msg.method === "Runtime.exceptionThrown" && msg.params) {
			const details = msg.params.exceptionDetails as
				| {
						text?: string;
						url?: string;
						exception?: { description?: string };
				  }
				| undefined;
			const description =
				details?.exception?.description ?? details?.text ?? "unknown exception";
			this.exceptions.push({
				text: details?.text ?? "",
				description,
				url: details?.url ?? "",
			});
		}
	}
}
