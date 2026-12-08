import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/cli.ts", "src/mcp-worker.ts", "src/history-worker.ts", "src/history-cli-worker.ts", "src/cbi.ts", "src/pi-extension.ts", "src/omp-extension.ts", "src/isolated-service.ts", "src/isolated-relay.ts"],
  format: ["esm", "cjs"],
  dts: false,
  sourcemap: true,
  clean: true,
  splitting: false,
  treeshake: false,
  bundle: true,
  noExternal: [
    "@modelcontextprotocol/sdk",
    "@opencode-ai/plugin",
    "chokidar",
    "ignore",
    "p-queue",
    "p-retry",
    "unicode-case-folding",
  ],
  external: [
    "zod",
    "@earendil-works/pi-coding-agent",
    "typebox",
    /^node:/,
    "fs",
    "fs/promises",
    "path",
    "os",
    "crypto",
    "stream",
    "events",
    "util",
    "buffer",
    "child_process",
    "assert",
    "net",
    "tls",
    "http",
    "https",
    "url",
  ],
  esbuildOptions(options, context) {
    if (context.format === "esm") {
      options.banner = {
        js: [
          "// open-codebase-index - Semantic codebase indexing and search",
          "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
        ].join("\n"),
      };
    } else {
      options.banner = {
        js: "// open-codebase-index - Semantic codebase indexing and search",
      };
    }
    if (context.format === "cjs") {
      options.logOverride = {
        "empty-import-meta": "silent",
      };
    }
  },
});
