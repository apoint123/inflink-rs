import { useEffect, useState } from "react";
import logger from "../utils/logger";

export interface NcmVersionInfo {
	major: number;
	minor: number;
	patch: number;
	raw: string;
	adapterVersion: "v3" | "v2";
}

/**
 * 解析并规范化网易云版本字符串（统一为三段 `major.minor.patch`）。
 * 丢弃主版本号为 0 的占位结果（如 `APP_CONF` 未就绪时 BetterNCM 返回的 `"0.0.0"`）。
 */
function parseVersionString(versionStr: unknown): NcmVersionInfo | null {
	if (typeof versionStr !== "string") {
		return null;
	}

	const trimmed = versionStr.trim();
	const match = trimmed.match(
		/^(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)(?:\.\d+)?$/,
	);
	if (!match?.groups) {
		return null;
	}

	const major = Number.parseInt(match.groups.major, 10);
	const minor = Number.parseInt(match.groups.minor, 10);
	const patch = Number.parseInt(match.groups.patch, 10);

	if (major === 0) {
		return null;
	}

	return {
		major,
		minor,
		patch,
		raw: `${major}.${minor}.${patch}`,
		adapterVersion: major >= 3 ? "v3" : "v2",
	};
}

function detectVersionFromBetterNcm(): NcmVersionInfo | null {
	try {
		return parseVersionString(betterncm.ncm.getNCMVersion());
	} catch (e) {
		logger.warn("betterncm.ncm.getNCMVersion 调用失败", "useNcmVersion", e);
		return null;
	}
}

async function detectVersionFromNativeCmder(): Promise<NcmVersionInfo | null> {
	try {
		const result = await window.legacyNativeCmder.call<unknown>(
			"update.getVersion",
			"core",
		);
		const rawVersion = Array.isArray(result) ? result[0] : result;
		return parseVersionString(rawVersion);
	} catch (e) {
		logger.warn(
			"legacyNativeCmder update.getVersion 调用失败",
			"useNcmVersion",
			e,
		);
		return null;
	}
}

function detectVersionFromUserAgent(): NcmVersionInfo | null {
	const match = navigator.userAgent.match(
		/NeteaseMusicDesktop\/(?<version>\d+\.\d+\.\d+(?:\.\d+)?)/i,
	);
	return parseVersionString(match?.groups?.version);
}

function detectVersionFromLocalStorage(): NcmVersionInfo | null {
	try {
		return parseVersionString(localStorage.getItem("CURRENT_VERSION"));
	} catch {
		return null;
	}
}

function detectFallbackAdapterVersion(): "v3" | "v2" {
	try {
		const hasV2Skin = Boolean(localStorage.getItem("NM_SETTING_SKIN"));
		const hasV3Theme = Boolean(localStorage.getItem("currentTheme"));
		if (hasV2Skin && !hasV3Theme) {
			return "v2";
		}
	} catch {
		// 忽略存储读取异常，按默认适配器版本兜底
	}
	return "v3";
}

/**
 * 检测当前网易云音乐客户端的版本
 * @returns NcmVersionInfo | null (检测中)
 */
export function useNcmVersion(): NcmVersionInfo | null {
	const [version, setVersion] = useState<NcmVersionInfo | null>(null);

	useEffect(() => {
		let cancelled = false;

		const primary = detectVersionFromBetterNcm();
		if (primary) {
			setVersion(primary);
			return;
		}

		logger.warn(
			"betterncm.ncm.getNCMVersion 未返回有效版本，尝试多级兜底",
			"useNcmVersion",
		);

		void (async () => {
			const resolved =
				(await detectVersionFromNativeCmder()) ??
				detectVersionFromUserAgent() ??
				detectVersionFromLocalStorage();

			if (cancelled) return;

			if (resolved) {
				logger.info(
					`通过兜底方式检测到网易云音乐版本: ${resolved.raw}`,
					"useNcmVersion",
				);
				setVersion(resolved);
				return;
			}

			logger.error("无法检测网易云音乐版本", "useNcmVersion");
			setVersion({
				major: 0,
				minor: 0,
				patch: 0,
				raw: "0.0.0",
				adapterVersion: detectFallbackAdapterVersion(),
			});
		})();

		return () => {
			cancelled = true;
		};
	}, []);

	return version;
}
