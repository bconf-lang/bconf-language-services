import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        // Nothing here needs Vite's transforms, so use Node's own loader.
        experimental: { viteModuleRunner: false },
        include: [
            "packages/*/src/**/*.test.ts",
            "packages/*/test/**/*.test.ts",
            "editors/*/test/**/*.test.ts",
        ],
        benchmark: { include: ["packages/*/test/**/*.bench.ts"] },
    },
});
