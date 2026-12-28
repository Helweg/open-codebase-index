import { execFileSync, execSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";

it("runs the checkout MCP CLI through both the configured and legacy names after dev:link-mcp", () => {
  const checkout = mkdtempSync(path.join(os.tmpdir(), "local-mcp-link-"));
  try {
    for (const filename of [".mcp.json", "package.json", "scripts/link-local-mcp-bin.mjs", "dist/cli.js"]) {
      const target = path.join(checkout, filename);
      mkdirSync(path.dirname(target), { recursive: true });
      copyFileSync(filename, target);
    }
    const manifest = JSON.parse(readFileSync(path.join(checkout, ".mcp.json"), "utf8")) as {
      mcpServers: Record<string, { args: string[] }>;
    };
    const configuredBinary = manifest.mcpServers["codebase-index"].args[3];
    const legacyBinary = "opencode-codebase-index-mcp";
    expect(configuredBinary).not.toBe(legacyBinary);
    const options = { cwd: checkout, encoding: "utf8", timeout: 5_000 } as const;
    execSync("npm run dev:link-mcp", options);

    for (const binary of [configuredBinary, legacyBinary]) {
      const bin = path.join("node_modules", ".bin", binary);
      let help: string;
      if (process.platform === "win32") {
        help = execSync(`.\\${bin}.cmd --help`, options);
      } else {
        const executable = path.join(checkout, bin);
        expect(realpathSync(executable)).toBe(realpathSync(path.join(checkout, "dist/cli.js")));
        help = execFileSync(executable, ["--help"], options);
      }
      expect(help).toMatch(/Usage:[\s\S]*--mcp-idle-timeout/);
    }
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});
