/**
 * 基于 Windows 命名管道的 Mock Discord IPC 服务端。
 *
 * 协议帧格式：`[u32 LE opcode][u32 LE length][UTF-8 JSON payload]`。
 * 供 E2E 测试在不安装或登录真实 Discord 客户端的情况下校验插件上报的 Activity 负载。
 */

import net from "node:net";

export const IPC_OPCODE = {
	HANDSHAKE: 0,
	FRAME: 1,
	CLOSE: 2,
	PING: 3,
	PONG: 4,
} as const;

export const DEFAULT_DISCORD_PIPE = "\\\\.\\pipe\\discord-ipc-0";

export interface DiscordIpcFrame {
	opcode: number;
	payload: Record<string, unknown>;
	receivedAt: number;
}

export interface RecordedCommand {
	cmd: string;
	nonce?: string;
	args?: Record<string, unknown>;
	receivedAt: number;
}

function encodeFrame(opcode: number, payload: Record<string, unknown>): Buffer {
	const json = Buffer.from(JSON.stringify(payload), "utf8");
	const header = Buffer.allocUnsafe(8);
	header.writeUInt32LE(opcode, 0);
	header.writeUInt32LE(json.byteLength, 4);
	return Buffer.concat([header, json]);
}

function extractFrames(chunks: Buffer): {
	frames: DiscordIpcFrame[];
	rest: Buffer;
} {
	const frames: DiscordIpcFrame[] = [];
	let offset = 0;

	while (offset + 8 <= chunks.byteLength) {
		const opcode = chunks.readUInt32LE(offset);
		const length = chunks.readUInt32LE(offset + 4);
		if (offset + 8 + length > chunks.byteLength) {
			break;
		}
		const body = chunks
			.subarray(offset + 8, offset + 8 + length)
			.toString("utf8");
		let payload: Record<string, unknown> = {};
		try {
			payload = JSON.parse(body) as Record<string, unknown>;
		} catch {
			payload = { raw: body };
		}
		frames.push({ opcode, payload, receivedAt: Date.now() });
		offset += 8 + length;
	}

	return { frames, rest: chunks.subarray(offset) };
}

/** 轻量 Mock Discord IPC 服务端。 */
export class MockDiscordIpcServer {
	public readonly pipePath: string;
	private server: net.Server | null = null;
	private readonly sockets = new Set<net.Socket>();
	private readonly handshakes: DiscordIpcFrame[] = [];
	private readonly commands: RecordedCommand[] = [];
	private readonly waiters: Array<() => void> = [];

	public constructor(pipePath: string = DEFAULT_DISCORD_PIPE) {
		this.pipePath = pipePath;
	}

	/** 启动管道监听。 */
	public async start(): Promise<void> {
		if (this.server) return;

		const server = net.createServer((socket) => {
			this.handleConnection(socket);
		});

		await new Promise<void>((resolve, reject) => {
			const onError = (err: Error) => {
				server.removeListener("listening", onListening);
				reject(err);
			};
			const onListening = () => {
				server.removeListener("error", onError);
				resolve();
			};
			server.once("error", onError);
			server.once("listening", onListening);
			server.listen(this.pipePath);
		});

		this.server = server;
	}

	/** 返回已记录的握手帧列表。 */
	public getHandshakes(): DiscordIpcFrame[] {
		return [...this.handshakes];
	}

	/** 返回已记录的 FRAME 命令列表。 */
	public getCommands(): RecordedCommand[] {
		return [...this.commands];
	}

	/** 当前是否存在已连接的客户端 socket。 */
	public isConnected(): boolean {
		return this.sockets.size > 0;
	}

	/** 清空历史握手与命令记录。 */
	public clearHistory(): void {
		this.handshakes.length = 0;
		this.commands.length = 0;
	}

	/** 等待至少一条满足条件的命令到达。 */
	public async waitForCommand(
		predicate: (cmd: RecordedCommand) => boolean,
		timeoutMs = 8_000,
	): Promise<RecordedCommand> {
		const existing = this.commands.find(predicate);
		if (existing) {
			return existing;
		}

		return new Promise<RecordedCommand>((resolve, reject) => {
			const timer = setTimeout(() => {
				const idx = this.waiters.indexOf(check);
				if (idx !== -1) this.waiters.splice(idx, 1);
				reject(new Error(`等待 Discord IPC 命令超时 (${timeoutMs}ms)`));
			}, timeoutMs);

			const check = () => {
				const found = this.commands.find(predicate);
				if (!found) return;
				clearTimeout(timer);
				const idx = this.waiters.indexOf(check);
				if (idx !== -1) this.waiters.splice(idx, 1);
				resolve(found);
			};

			this.waiters.push(check);
		});
	}

	/** 主动断开全部客户端连接并停止监听。 */
	public async close(): Promise<void> {
		for (const socket of this.sockets) {
			socket.destroy();
		}
		this.sockets.clear();

		const server = this.server;
		this.server = null;
		if (!server) return;

		await new Promise<void>((resolve) => {
			server.close(() => resolve());
		});
	}

	private handleConnection(socket: net.Socket): void {
		this.sockets.add(socket);
		let buffer: Buffer = Buffer.alloc(0);

		socket.on("data", (chunk) => {
			const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			buffer = Buffer.concat([buffer, data]);
			const { frames, rest } = extractFrames(buffer);
			buffer = rest;

			for (const frame of frames) {
				this.handleFrame(socket, frame);
			}
		});

		const cleanup = () => {
			this.sockets.delete(socket);
		};
		socket.on("close", cleanup);
		socket.on("error", cleanup);
	}

	private handleFrame(socket: net.Socket, frame: DiscordIpcFrame): void {
		if (frame.opcode === IPC_OPCODE.HANDSHAKE) {
			this.handshakes.push(frame);
			socket.write(
				encodeFrame(IPC_OPCODE.FRAME, {
					cmd: "DISPATCH",
					data: {
						v: 1,
						config: {
							cdn_host: "cdn.discordapp.com",
							api_endpoint: "//discord.com/api",
							environment: "production",
						},
						user: {
							id: "0",
							username: "inflink-e2e-mock",
							discriminator: "0",
							avatar: null,
						},
					},
					evt: "READY",
					nonce: null,
				}),
			);
			return;
		}

		if (frame.opcode === IPC_OPCODE.PING) {
			socket.write(encodeFrame(IPC_OPCODE.PONG, frame.payload));
			return;
		}

		if (frame.opcode === IPC_OPCODE.CLOSE) {
			socket.end();
			return;
		}

		if (frame.opcode === IPC_OPCODE.FRAME) {
			const cmd = String(frame.payload.cmd ?? "");
			const nonce =
				typeof frame.payload.nonce === "string"
					? frame.payload.nonce
					: undefined;
			const args =
				frame.payload.args && typeof frame.payload.args === "object"
					? (frame.payload.args as Record<string, unknown>)
					: undefined;

			this.commands.push({
				cmd,
				...(nonce !== undefined ? { nonce } : {}),
				...(args !== undefined ? { args } : {}),
				receivedAt: frame.receivedAt,
			});

			socket.write(
				encodeFrame(IPC_OPCODE.FRAME, {
					cmd,
					data: args?.activity ?? null,
					evt: null,
					nonce: nonce ?? null,
				}),
			);

			for (const waiter of [...this.waiters]) {
				waiter();
			}
		}
	}
}
