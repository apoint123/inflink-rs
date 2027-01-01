/**
 * 无需网易云客户端即可运行的 E2E 基础设施自测。
 *
 * 验证 `gsmtc-probe` CLI 在当前 Windows 环境可正常初始化 WinRT/Win32 并输出有效 JSON，
 * 同时验证 Mock Discord IPC 服务端的完整帧协议编解码。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { IPC_OPCODE, MockDiscordIpcServer } from "../lib/discord-mock.ts";
import {
	findAvailablePort,
	findNcmExecutable,
	isPortAvailable,
} from "../lib/ncm-launcher.ts";
import { probeSnapshot, probeWait, probeWindow } from "../lib/probe.ts";
import { probeRecordSelfTest } from "./helpers.ts";

function encodeClientFrame(
	opcode: number,
	payload: Record<string, unknown>,
): Buffer {
	const json = Buffer.from(JSON.stringify(payload), "utf8");
	const header = Buffer.allocUnsafe(8);
	header.writeUInt32LE(opcode, 0);
	header.writeUInt32LE(json.byteLength, 4);
	return Buffer.concat([header, json]);
}

function readOneFrame(
	socket: net.Socket,
): Promise<{ opcode: number; payload: Record<string, unknown> }> {
	return new Promise((resolve, reject) => {
		let buf: Buffer = Buffer.alloc(0);
		const onData = (chunk: Buffer) => {
			buf = Buffer.concat([buf, chunk]);
			if (buf.byteLength < 8) return;
			const opcode = buf.readUInt32LE(0);
			const len = buf.readUInt32LE(4);
			if (buf.byteLength < 8 + len) return;
			socket.removeListener("data", onData);
			socket.removeListener("error", onError);
			const body = buf.subarray(8, 8 + len).toString("utf8");
			resolve({ opcode, payload: JSON.parse(body) as Record<string, unknown> });
		};
		const onError = (err: Error) => {
			socket.removeListener("data", onData);
			reject(err);
		};
		socket.on("data", onData);
		socket.on("error", onError);
	});
}

test("gsmtc-probe snapshot 与 window 可正常返回结构化 JSON", async () => {
	const snap = await probeSnapshot({
		sourceApp: "__nonexistent_app_for_test__",
	});
	assert.equal(snap.session, null);
	assert.ok(Array.isArray(snap.sessions));

	const waited = await probeWait({
		sourceApp: "__nonexistent_app_for_test__",
		visible: false,
		timeoutMs: 500,
	});
	assert.equal(waited.matched, true);

	const win = await probeWindow({ className: "__NonExistentClass__" });
	assert.equal(win.count, 0);
	assert.deepEqual(win.windows, []);
});

test("gsmtc-probe record 输出 ready 与 done 事件序列", async () => {
	const events = await probeRecordSelfTest(250);
	assert.ok(events.length >= 2, `期望至少 2 条事件，实际 ${events.length}`);
	assert.equal(events[0]?.event, "ready");
	assert.equal(events[events.length - 1]?.event, "done");
});

test("MockDiscordIpcServer 完成握手、指令记录与 Ping/Pong", async () => {
	const pipePath = `\\\\.\\pipe\\inflink-e2e-selftest-${process.pid}-${Date.now()}`;
	const server = new MockDiscordIpcServer(pipePath);
	await server.start();

	const socket = net.createConnection(pipePath);
	try {
		await new Promise<void>((resolve, reject) => {
			socket.once("connect", resolve);
			socket.once("error", reject);
		});

		const readyPromise = readOneFrame(socket);
		socket.write(
			encodeClientFrame(IPC_OPCODE.HANDSHAKE, {
				v: 1,
				client_id: "1427186361827594375",
			}),
		);
		const readyFrame = await readyPromise;
		assert.equal(readyFrame.opcode, IPC_OPCODE.FRAME);
		assert.equal(readyFrame.payload.evt, "READY");

		const ackPromise = readOneFrame(socket);
		socket.write(
			encodeClientFrame(IPC_OPCODE.FRAME, {
				cmd: "SET_ACTIVITY",
				args: { pid: process.pid, activity: { details: "Test Song" } },
				nonce: "n1",
			}),
		);
		const ackFrame = await ackPromise;
		assert.equal(ackFrame.payload.cmd, "SET_ACTIVITY");
		assert.equal(ackFrame.payload.nonce, "n1");

		const recorded = await server.waitForCommand(
			(c) => c.cmd === "SET_ACTIVITY" && c.nonce === "n1",
			2_000,
		);
		assert.deepEqual(recorded.args?.activity, { details: "Test Song" });

		const pongPromise = readOneFrame(socket);
		socket.write(encodeClientFrame(IPC_OPCODE.PING, { n: 1 }));
		const pong = await pongPromise;
		assert.equal(pong.opcode, IPC_OPCODE.PONG);
		assert.deepEqual(pong.payload, { n: 1 });

		socket.write(encodeClientFrame(IPC_OPCODE.CLOSE, {}));
	} finally {
		socket.destroy();
		await server.close();
	}
});

test("findNcmExecutable 可在自定义根目录找到 cloudmusic.exe", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "inflink-ncm-finder-"));
	try {
		const emptyRoot = path.join(tmp, "empty");
		const nestedRoot = path.join(tmp, "custom");
		const exePath = path.join(nestedRoot, "CloudMusic", "cloudmusic.exe");
		fs.mkdirSync(path.dirname(exePath), { recursive: true });
		fs.mkdirSync(emptyRoot, { recursive: true });
		fs.writeFileSync(exePath, "");

		assert.equal(
			findNcmExecutable({ searchRoots: [emptyRoot, nestedRoot] }),
			exePath,
		);
		assert.equal(findNcmExecutable({ searchRoots: [emptyRoot] }), null);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("isPortAvailable 与 findAvailablePort 可识别已占用端口", async () => {
	const blocker = net.createServer();
	await new Promise<void>((resolve) => {
		blocker.listen(0, "127.0.0.1", () => resolve());
	});
	const address = blocker.address();
	assert.ok(address && typeof address !== "string");
	const busyPort = address.port;

	try {
		assert.equal(await isPortAvailable(busyPort), false);
		const picked = await findAvailablePort([busyPort]);
		assert.notEqual(picked, busyPort);
		assert.equal(await isPortAvailable(picked), true);
	} finally {
		await new Promise<void>((resolve) => blocker.close(() => resolve()));
	}

	assert.equal(await isPortAvailable(busyPort), true);
});
