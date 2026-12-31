import { useEffect, useState } from "react";
import type { INcmAdapter } from "@/adapters/adapter";
import { NcmAdapter } from "@/adapters/ncmAdapter";
import { V2NcmDriver } from "@/adapters/v2/driver";
import { V3NcmDriver } from "@/adapters/v3/driver";
import logger from "@/utils/logger";
import type { NcmVersionInfo } from ".";

export interface AdapterState {
	adapter: INcmAdapter | null;
	status: "loading" | "ready" | "error";
	error: Error | null;
}

const INITIAL_ADAPTER_STATE: AdapterState = {
	adapter: null,
	status: "loading",
	error: null,
};

export function useInfoProvider(version: NcmVersionInfo | null): AdapterState {
	const [adapterState, setAdapterState] = useState<AdapterState>(
		INITIAL_ADAPTER_STATE,
	);

	useEffect(() => {
		let didUnmount = false;

		const initializeProvider = async () => {
			if (!version) {
				if (!didUnmount) {
					setAdapterState(INITIAL_ADAPTER_STATE);
				}
				return;
			}

			let adapter: INcmAdapter | null = null;
			switch (version.adapterVersion) {
				case "v3": {
					adapter = new NcmAdapter(new V3NcmDriver());
					break;
				}
				case "v2": {
					adapter = new NcmAdapter(new V2NcmDriver());
					break;
				}
			}

			if (adapter) {
				try {
					await adapter.initialize();
				} catch (e) {
					if (didUnmount) {
						return;
					}

					const error = e instanceof Error ? e : new Error(String(e));
					logger.error(`Adapter 初始化失败:`, "useInfoProvider", error);
					setAdapterState({
						adapter: null,
						status: "error",
						error: error,
					});
					return;
				}

				if (didUnmount) return;

				setAdapterState({
					adapter: adapter,
					status: "ready",
					error: null,
				});

				return () => {
					adapter?.dispose();
				};
			} else {
				if (!didUnmount) {
					setAdapterState(INITIAL_ADAPTER_STATE);
				}
				return;
			}
		};

		let cleanupProvider: (() => void) | undefined;
		void initializeProvider().then((cleanup) => {
			if (typeof cleanup === "function") {
				cleanupProvider = cleanup;
			}
		});

		return () => {
			didUnmount = true;
			if (cleanupProvider) {
				cleanupProvider();
			}
		};
	}, [version]);

	return adapterState;
}
