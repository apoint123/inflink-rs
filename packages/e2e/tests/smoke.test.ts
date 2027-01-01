/**
 * 面向真实网易云音乐客户端的核心冒烟 E2E 测试套件。
 *
 * 运行前需先以 `--remote-debugging-port=<port>` 启动并登录网易云音乐，
 * 且播放队列中至少有一首可播放曲目（默认连接端口 9222，可通过 `NCM_CDP_PORT` 覆盖）。
 * 若目标端口未开启或不可达，整个套件会被标记为 skipped。
 */

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { CdpClient, listTargets } from "../lib/cdp.ts";
import { MockDiscordIpcServer } from "../lib/discord-mock.ts";
import {
	probeCmd,
	probeSnapshot,
	probeWait,
	probeWindow,
	startProbeRecord,
} from "../lib/probe.ts";
import { resolveCdpPort } from "./helpers.ts";

interface ApiSongInfo {
	songName: string;
	authorName: string;
	albumName: string;
	ncmId: number;
	duration?: number;
}

interface ApiVolumeInfo {
	volume: number;
	isMuted: boolean;
}

interface SavedState {
	smtcEnabled: string | null;
	discordEnabled: string | null;
	discordShowPaused: string | null;
	backendLogLevel: string | null;
	playbackStatus: string;
	positionMs: number | null;
	volume: ApiVolumeInfo;
}

const KEYS = {
	smtcEnabled: "inflink-rs.smtc-enabled",
	discordEnabled: "inflink-rs.discord_enabled",
	discordShowPaused: "inflink-rs.discord_show_paused",
	backendLogLevel: "inflink-rs.backendLogLevel",
} as const;

const cdpPort = resolveCdpPort();

async function isCdpReachable(port: number): Promise<boolean> {
	try {
		await listTargets(port);
		return true;
	} catch {
		return false;
	}
}

function setStorage(client: CdpClient, key: string, value: string | null) {
	const expr =
		value === null
			? `localStorage.removeItem(${JSON.stringify(key)})`
			: `localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)})`;
	return client.eval<void>(expr);
}

const FADE_OUT_WAIT_MS = 1_200;

/** 尝试将网易云设为静音并确认生效；失败时返回 false。 */
async function ensureMuted(client: CdpClient): Promise<boolean> {
	const current = await client.eval<ApiVolumeInfo>(
		"window.InfLinkApi.getVolume()",
	);
	if (current.isMuted) {
		return true;
	}

	await client.eval("window.InfLinkApi.toggleMute()");
	try {
		await client.waitFor<boolean>(
			"window.InfLinkApi.getVolume().isMuted === true",
			{ timeoutMs: 3_000, pollMs: 100, label: "等待网易云进入静音状态" },
		);
		return true;
	} catch {
		return false;
	}
}

/** 将音量归零并确保处于静音状态（双保险，避免 setVolume 隐式取消静音导致出声）。 */
async function ensureSilenced(client: CdpClient): Promise<boolean> {
	if (!(await ensureMuted(client))) {
		return false;
	}
	await client.eval("window.InfLinkApi.setVolume(0)");
	try {
		await client.waitFor<boolean>(
			"window.InfLinkApi.getVolume().volume === 0",
			{ timeoutMs: 3_000, pollMs: 100, label: "等待音量归零" },
		);
	} catch {
		return false;
	}
	return ensureMuted(client);
}

/** 暂停后等待网易云淡出动画结束，避免恢复音量时播放出淡出尾音。 */
async function waitPauseFadeOut(client: CdpClient): Promise<void> {
	await client.eval("window.InfLinkApi.pause()");
	await client
		.waitFor<boolean>(`window.InfLinkApi.getPlaybackStatus() === "Paused"`, {
			timeoutMs: 5_000,
			pollMs: 100,
			label: "等待前端进入 Paused",
		})
		.catch(() => {});
	await new Promise((resolve) => setTimeout(resolve, FADE_OUT_WAIT_MS));
}

describe("InfLink-rs E2E smoke", () => {
	let available = false;
	let skipReason = "CDP 不可用";
	let muteReady = false;
	let muteSkipReason = "尚未完成静音保护检查";
	let cdp: CdpClient | null = null;
	let saved: SavedState | null = null;
	let discordMock: MockDiscordIpcServer | null = null;
	let discordPipeBusy = false;

	before(async () => {
		available = await isCdpReachable(cdpPort);
		if (!available) {
			skipReason = `端口 ${cdpPort} 未检测到运行中的网易云 CDP 实例，跳过真机冒烟测试（可用 NCM_CDP_PORT 指定端口）`;
			return;
		}

		const connected = await CdpClient.connect(cdpPort);
		cdp = connected.client;

		await cdp.waitFor<boolean>("Boolean(window.InfLinkApi)", {
			timeoutMs: 15_000,
			label: "等待 window.InfLinkApi 就绪",
		});

		saved = await cdp.eval<SavedState>(`(() => ({
			smtcEnabled: localStorage.getItem(${JSON.stringify(KEYS.smtcEnabled)}),
			discordEnabled: localStorage.getItem(${JSON.stringify(KEYS.discordEnabled)}),
			discordShowPaused: localStorage.getItem(${JSON.stringify(KEYS.discordShowPaused)}),
			backendLogLevel: localStorage.getItem(${JSON.stringify(KEYS.backendLogLevel)}),
			playbackStatus: window.InfLinkApi.getPlaybackStatus(),
			positionMs: window.InfLinkApi.getTimeline() ? window.InfLinkApi.getTimeline().currentTime : null,
			volume: window.InfLinkApi.getVolume()
		}))()`);

		await setStorage(cdp, KEYS.smtcEnabled, "true");
		await setStorage(cdp, KEYS.backendLogLevel, JSON.stringify("debug"));
		cdp.clearLogs();

		// 若本机未运行真实 Discord，启动 Mock IPC 管道服务端
		const mock = new MockDiscordIpcServer();
		try {
			await mock.start();
			discordMock = mock;
		} catch {
			discordPipeBusy = true;
		}
	});

	after(async () => {
		if (cdp && saved) {
			try {
				await setStorage(cdp, KEYS.smtcEnabled, saved.smtcEnabled);
				await setStorage(cdp, KEYS.discordEnabled, saved.discordEnabled);
				await setStorage(cdp, KEYS.discordShowPaused, saved.discordShowPaused);
				await setStorage(cdp, KEYS.backendLogLevel, saved.backendLogLevel);
				const currentStatus = await cdp.eval<string>(
					"window.InfLinkApi.getPlaybackStatus()",
				);
				// 先确保处于静音且音量为 0，避免暂停淡出期间恢复音量漏出声音
				await ensureSilenced(cdp);

				if (saved.playbackStatus === "Paused") {
					if (currentStatus === "Playing") {
						await waitPauseFadeOut(cdp);
					} else if (!saved.volume.isMuted && saved.volume.volume > 0) {
						await new Promise((resolve) =>
							setTimeout(resolve, FADE_OUT_WAIT_MS),
						);
					}
				} else if (saved.playbackStatus === "Playing") {
					await cdp.eval("window.InfLinkApi && window.InfLinkApi.play()");
				}
				if (typeof saved.positionMs === "number" && saved.positionMs >= 0) {
					await cdp.eval(
						`window.InfLinkApi && window.InfLinkApi.seekTo(${Math.round(saved.positionMs)})`,
					);
				}

				// 先还原音量数值，再按原始静音状态收尾
				await cdp.eval(
					`window.InfLinkApi && window.InfLinkApi.setVolume(${saved.volume.volume})`,
				);
				await cdp
					.waitFor<boolean>(
						`Math.abs(window.InfLinkApi.getVolume().volume - ${saved.volume.volume}) < 0.05`,
						{ timeoutMs: 2_000, pollMs: 100 },
					)
					.catch(() => {});
				const currentVol = await cdp.eval<ApiVolumeInfo>(
					"window.InfLinkApi.getVolume()",
				);
				if (currentVol.isMuted !== saved.volume.isMuted) {
					await cdp.eval("window.InfLinkApi && window.InfLinkApi.toggleMute()");
				}
			} catch {
				// 恢复失败不影响测试清理收尾
			}
		}

		cdp?.close();
		if (discordMock) {
			await discordMock.close();
		}
	});

	it("音量控制与静音保护（失败则跳过后续测试）", async (t) => {
		if (!available || !cdp) {
			muteSkipReason = skipReason;
			return t.skip(skipReason);
		}

		// 触发任何播放或音量调整前先确保静音归零
		if (!(await ensureSilenced(cdp))) {
			muteReady = false;
			muteSkipReason = "未能将网易云设为静音，跳过后续测试";
			return t.skip(muteSkipReason);
		}

		// 若当前正在播放，先暂停并等待淡出结束，避免 setVolume 隐式取消静音时漏出声音
		const statusBefore = await cdp.eval<string>(
			"window.InfLinkApi.getPlaybackStatus()",
		);
		if (statusBefore === "Playing") {
			await waitPauseFadeOut(cdp);
		}

		const target = 0.25;
		await cdp.eval(`window.InfLinkApi.setVolume(${target})`);
		await cdp.waitFor<boolean>(
			`Math.abs(window.InfLinkApi.getVolume().volume - ${target}) < 0.05`,
			{
				timeoutMs: 3_000,
				pollMs: 100,
				label: `等待音量调节到 ${target}`,
			},
		);

		// 测完音量立即归零并恢复静音（setVolume 在 V3 客户端会自动取消静音）
		if (!(await ensureSilenced(cdp))) {
			muteReady = false;
			muteSkipReason = "调节音量后未能重新将网易云设为静音，跳过后续测试";
			return t.skip(muteSkipReason);
		}

		muteReady = true;
		const finalVol = await cdp.eval<ApiVolumeInfo>(
			"window.InfLinkApi.getVolume()",
		);
		assert.equal(finalVol.isMuted, true, "后续测试启动前网易云必须保持静音");
		assert.equal(finalVol.volume, 0, "后续测试启动前网易云音量必须为 0");
	});

	it("SMTC 元数据与封面应与前端 InfLinkApi 保持一致", async (t) => {
		if (!available || !cdp) return t.skip(skipReason);
		if (!muteReady) return t.skip(muteSkipReason);

		const song = await cdp.eval<ApiSongInfo | null>(
			"window.InfLinkApi.getCurrentSong()",
		);
		if (!song) {
			return t.skip("当前网易云未加载任何曲目");
		}

		const waitRes = await probeWait({
			...(song.ncmId > 0 ? { ncmId: song.ncmId } : {}),
			visible: true,
			title: song.songName,
			hasThumbnail: Boolean(song.ncmId > 0),
			timeoutMs: 6_000,
		});

		assert.equal(
			waitRes.matched,
			true,
			`未在 GSMTC 观测到目标曲目: ${JSON.stringify(waitRes.snapshot)}`,
		);
		const session = waitRes.snapshot.session;
		assert.ok(session);
		assert.equal(session.title, song.songName);
		assert.equal(session.artist, song.authorName);
		assert.equal(session.albumTitle, song.albumName);
		if (song.ncmId > 0) {
			assert.ok(
				session.genres.includes(`NCM-${song.ncmId}`),
				`Genres 应包含 NCM-${song.ncmId}，实际: ${JSON.stringify(session.genres)}`,
			);
			assert.ok((session.thumbnail?.bytes ?? 0) > 0, "缩略图字节数应大于 0");
		}
	});

	it("关闭 SMTC 时隐藏会话，重新开启的首个可见瞬间不得为空白卡片", async (t) => {
		if (!available || !cdp) return t.skip(skipReason);
		if (!muteReady) return t.skip(muteSkipReason);

		const song = await cdp.eval<ApiSongInfo | null>(
			"window.InfLinkApi.getCurrentSong()",
		);
		if (!song) return t.skip("当前网易云未加载任何曲目");

		const filter = song.ncmId > 0 ? { ncmId: song.ncmId } : undefined;
		await setStorage(cdp, KEYS.smtcEnabled, "false");
		const hidden = await probeWait({
			...filter,
			visible: false,
			timeoutMs: 5_000,
		});
		assert.equal(
			hidden.matched,
			true,
			`禁用 SMTC 后会话应隐藏: ${JSON.stringify(hidden.snapshot)}`,
		);

		const recorder = startProbeRecord(2_500, filter);
		await recorder.ready;
		await setStorage(cdp, KEYS.smtcEnabled, "true");
		const events = await recorder.done;

		const firstVisible = events.find((ev) => ev.session !== null);
		assert.ok(
			firstVisible?.session,
			`重开 SMTC 后应记录到会话出现: ${JSON.stringify(events)}`,
		);
		assert.ok(
			firstVisible.session.title.length > 0,
			`首个可见快照不应为空白标题: ${JSON.stringify(firstVisible)}`,
		);
	});

	it("实际触发网易云下一首与上一首并同步到 SMTC", async (t) => {
		if (!available || !cdp) return t.skip(skipReason);
		if (!muteReady) return t.skip(muteSkipReason);

		const beforeSong = await cdp.eval<ApiSongInfo | null>(
			"window.InfLinkApi.getCurrentSong()",
		);
		if (!beforeSong) return t.skip("当前网易云未加载任何曲目");
		assert.equal(
			await ensureSilenced(cdp),
			true,
			"切歌前必须保持静音且音量为 0",
		);

		await cdp.eval("window.InfLinkApi.next()");
		let nextSong: ApiSongInfo | null = null;
		try {
			nextSong = await cdp.waitFor<ApiSongInfo | null>(
				`(() => {
					const cur = window.InfLinkApi.getCurrentSong();
					if (!cur) return null;
					const changed = cur.ncmId !== ${beforeSong.ncmId} || cur.songName !== ${JSON.stringify(beforeSong.songName)};
					return changed ? cur : null;
				})()`,
				{
					timeoutMs: 8_000,
					pollMs: 150,
					label: "等待下一首切换完成",
				},
			);
		} catch {
			return t.skip("播放列表可能仅有一首曲目，下一首未发生变化");
		}
		assert.ok(nextSong);

		const nextSmtc = await probeWait({
			...(nextSong.ncmId > 0 ? { ncmId: nextSong.ncmId } : {}),
			visible: true,
			title: nextSong.songName,
			timeoutMs: 6_000,
		});
		assert.equal(
			nextSmtc.matched,
			true,
			`下一首未同步到 SMTC: ${JSON.stringify(nextSmtc.snapshot)}`,
		);

		await cdp.eval("window.InfLinkApi.previous()");
		const prevSong = await cdp.waitFor<ApiSongInfo | null>(
			`(() => {
				const cur = window.InfLinkApi.getCurrentSong();
				if (!cur) return null;
				const changed = cur.ncmId !== ${nextSong.ncmId} || cur.songName !== ${JSON.stringify(nextSong.songName)};
				return changed ? cur : null;
			})()`,
			{
				timeoutMs: 8_000,
				pollMs: 150,
				label: "等待上一首切换完成",
			},
		);
		assert.ok(prevSong);

		const prevSmtc = await probeWait({
			...(prevSong.ncmId > 0 ? { ncmId: prevSong.ncmId } : {}),
			visible: true,
			title: prevSong.songName,
			timeoutMs: 6_000,
		});
		assert.equal(
			prevSmtc.matched,
			true,
			`上一首未同步到 SMTC: ${JSON.stringify(prevSmtc.snapshot)}`,
		);
	});

	it("实际触发网易云播放、seek 与暂停并同步到 SMTC", async (t) => {
		if (!available || !cdp) return t.skip(skipReason);
		if (!muteReady) return t.skip(muteSkipReason);

		const song = await cdp.eval<ApiSongInfo | null>(
			"window.InfLinkApi.getCurrentSong()",
		);
		if (!song) return t.skip("当前网易云未加载任何曲目");
		assert.equal(
			await ensureSilenced(cdp),
			true,
			"播放前必须保持静音且音量为 0",
		);

		const filter = song.ncmId > 0 ? { ncmId: song.ncmId } : undefined;

		await cdp.eval("window.InfLinkApi.play()");
		await cdp.waitFor<boolean>(
			`window.InfLinkApi.getPlaybackStatus() === "Playing"`,
			{ timeoutMs: 5_000, label: "等待前端进入 Playing" },
		);
		const playing = await probeWait({
			...filter,
			status: "Playing",
			timeoutMs: 5_000,
		});
		assert.equal(
			playing.matched,
			true,
			`播放状态未同步到 SMTC: ${JSON.stringify(playing.snapshot)}`,
		);

		const timeline = await cdp.eval<{
			currentTime: number;
			totalTime: number;
		} | null>("window.InfLinkApi.getTimeline()");
		if (timeline && timeline.totalTime > 25_000) {
			const targetMs = 20_000;
			await cdp.eval(`window.InfLinkApi.seekTo(${targetMs})`);
			await cdp.waitFor<boolean>(
				`(() => {
					const t = window.InfLinkApi.getTimeline();
					return Boolean(t && Math.abs(t.currentTime - ${targetMs}) < 3000);
				})()`,
				{ timeoutMs: 5_000, label: "等待前端进度跳转到目标位置" },
			);
			const synced = await probeWait({
				...filter,
				minPositionMs: targetMs - 3_000,
				maxPositionMs: targetMs + 6_000,
				timeoutMs: 6_000,
			});
			assert.equal(
				synced.matched,
				true,
				`前端 Seek 后 GSMTC 进度未收敛: ${JSON.stringify(synced.snapshot)}`,
			);
		}

		await cdp.eval("window.InfLinkApi.pause()");
		await cdp.waitFor<boolean>(
			`window.InfLinkApi.getPlaybackStatus() === "Paused"`,
			{ timeoutMs: 5_000, label: "等待前端进入 Paused" },
		);
		const paused = await probeWait({
			...filter,
			status: "Paused",
			timeoutMs: 5_000,
		});
		assert.equal(
			paused.matched,
			true,
			`暂停状态未同步到 SMTC: ${JSON.stringify(paused.snapshot)}`,
		);
	});

	it("SMTC 反向控制 pause/play/seek 能驱动网易云并回流状态", async (t) => {
		if (!available || !cdp) return t.skip(skipReason);
		if (!muteReady) return t.skip(muteSkipReason);

		const song = await cdp.eval<ApiSongInfo | null>(
			"window.InfLinkApi.getCurrentSong()",
		);
		if (!song) return t.skip("当前网易云未加载任何曲目");
		assert.equal(
			await ensureSilenced(cdp),
			true,
			"反向控制播放前必须保持静音且音量为 0",
		);

		const filter = song.ncmId > 0 ? { ncmId: song.ncmId } : undefined;

		const pauseRes = await probeCmd("pause", undefined, filter);
		assert.equal(pauseRes.accepted, true, "TryPauseAsync 应被接受");
		await cdp.waitFor<boolean>(
			`window.InfLinkApi.getPlaybackStatus() === "Paused"`,
			{ timeoutMs: 5_000, label: "等待前端进入 Paused" },
		);

		const playRes = await probeCmd("play", undefined, filter);
		assert.equal(playRes.accepted, true, "TryPlayAsync 应被接受");
		await cdp.waitFor<boolean>(
			`window.InfLinkApi.getPlaybackStatus() === "Playing"`,
			{ timeoutMs: 5_000, label: "等待前端进入 Playing" },
		);

		const timeline = await cdp.eval<{
			currentTime: number;
			totalTime: number;
		} | null>("window.InfLinkApi.getTimeline()");
		if (timeline && timeline.totalTime > 20_000) {
			const targetMs = 15_000;
			const seekRes = await probeCmd("seek", targetMs, filter);
			assert.equal(
				seekRes.accepted,
				true,
				"TryChangePlaybackPositionAsync 应被接受",
			);
			const synced = await probeWait({
				...filter,
				minPositionMs: targetMs - 3_000,
				maxPositionMs: targetMs + 6_000,
				timeoutMs: 6_000,
			});
			assert.equal(
				synced.matched,
				true,
				`Seek 后 GSMTC 进度未收敛: ${JSON.stringify(synced.snapshot)}`,
			);
		}

		// 用例收尾主动暂停，避免把播放态带给后续步骤与淡出窗口
		const finalPause = await probeCmd("pause", undefined, filter);
		assert.equal(finalPause.accepted, true, "收尾 TryPauseAsync 应被接受");
		await cdp.waitFor<boolean>(
			`window.InfLinkApi.getPlaybackStatus() === "Paused"`,
			{ timeoutMs: 5_000, label: "等待前端进入 Paused" },
		);
	});

	it("Mock Discord IPC 可捕获播放状态下的 SET_ACTIVITY 与禁用后的清除", async (t) => {
		if (!available || !cdp) return t.skip(skipReason);
		if (!muteReady) return t.skip(muteSkipReason);
		if (discordPipeBusy || !discordMock) {
			return t.skip("本机 discord-ipc-0 已被占用（可能正在运行真实 Discord）");
		}

		const song = await cdp.eval<ApiSongInfo | null>(
			"window.InfLinkApi.getCurrentSong()",
		);
		if (!song) return t.skip("当前网易云未加载任何曲目");

		discordMock.clearHistory();
		await setStorage(cdp, KEYS.discordShowPaused, "true");
		await setStorage(cdp, KEYS.discordEnabled, "true");

		const setCmd = await discordMock.waitForCommand(
			(cmd) => cmd.cmd === "SET_ACTIVITY" && Boolean(cmd.args?.activity),
			10_000,
		);
		const activity = setCmd.args?.activity as Record<string, unknown>;
		assert.equal(activity.details, song.songName);

		discordMock.clearHistory();
		await setStorage(cdp, KEYS.discordEnabled, "false");
		await discordMock.waitForCommand(
			(cmd) => cmd.cmd === "SET_ACTIVITY" && cmd.args?.activity == null,
			6_000,
		);
	});

	it("隐藏 SMTC 窗口满足懒创建且未出现重复实例", async (t) => {
		if (!available || !cdp) return t.skip(skipReason);
		if (!muteReady) return t.skip(muteSkipReason);

		const song = await cdp.eval<ApiSongInfo | null>(
			"window.InfLinkApi.getCurrentSong()",
		);
		const win = await probeWindow();
		const snap = await probeSnapshot();

		if (!song) {
			assert.equal(
				win.count,
				0,
				`未加载曲目时不应创建 SMTC 隐藏窗口，实际: ${JSON.stringify(win)}`,
			);
			assert.equal(
				snap.session,
				null,
				`未加载曲目时不应存在 SMTC 会话，实际: ${JSON.stringify(snap)}`,
			);
		} else {
			assert.equal(
				win.count,
				1,
				`期望仅存在 1 个 InfLink-rs SMTC window，实际: ${JSON.stringify(win)}`,
			);
		}

		const fatalLogs = cdp
			.getConsoleLogs()
			.filter(
				(entry) =>
					entry.text.includes("lock poisoned") ||
					entry.text.includes("FFI call panicked"),
			);
		assert.deepEqual(
			fatalLogs,
			[],
			`检测到致命后端日志: ${JSON.stringify(fatalLogs)}`,
		);
	});
});
