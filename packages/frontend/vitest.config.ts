import path from "node:path";
import { defineConfig } from "vitest/config";

const srcDir = path.resolve(import.meta.dirname, "src");

export default defineConfig({
	resolve: {
		alias: {
			"@": srcDir,
		},
	},
	define: {
		__APP_VERSION__: JSON.stringify("0.0.0-test"),
	},
	test: {
		environment: "jsdom",
		include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
		clearMocks: true,
		restoreMocks: true,
	},
});
