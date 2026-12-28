import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import * as path from "node:path";
import { rolldown } from "rolldown";
import { dts } from "rolldown-plugin-dts";
import { sdkAlias, sdkDeclarationManifest } from "./packed-dependencies.mjs";

const root = path.resolve(import.meta.dirname, "..");
const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const externalPackages = Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies });
const builtins = new Set(builtinModules);
// Keep the exact upstream plugin's type ABI without installing its vulnerable Zod runtime.
const data = JSON.parse(readFileSync(path.join(import.meta.dirname, "opencode-zod-4.1.8-declarations.json"), "utf8"));
const assetRoot = path.join(root, "dist", "opencode-zod-4.1.8");
for (const file of data.files) {
  const target = path.resolve(assetRoot, file.path);
  if (!target.startsWith(`${assetRoot}${path.sep}`) || !(file.path.endsWith(".d.cts") || file.path === "LICENSE")) {
    throw new Error("Invalid OpenCode declaration asset");
  }
  if (createHash("sha256").update(file.contents).digest("hex") !== file.sha256) {
    throw new Error(`OpenCode declaration data hash mismatch: ${file.path}`);
  }
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, file.contents, { mode: 0o644 });
}
const legacyEntry = path.join(assetRoot, data.entry);
const pluginToolTypes = path.join(root, "node_modules", "@opencode-ai", "plugin", "dist", "tool.d.ts");
const pluginManifest = JSON.parse(readFileSync(path.join(root, "node_modules", "@opencode-ai", "plugin", "package.json"), "utf8"));
if (sdkDeclarationManifest.version !== pluginManifest.dependencies[sdkDeclarationManifest.name]) {
  throw new Error("The v1 declaration SDK alias must match the OpenCode plugin's exact SDK dependency");
}
function isPluginToolDeclaration(importer) {
  return !!importer && path.resolve(importer) === pluginToolTypes;
}
const bundle = await rolldown({
  input: path.join(root, "src/index.ts"),
  external(name, importer) {
    // Let resolveId retain the host SDK's nominal identity through the packed types-only alias.
    if (name === "@opencode-ai/sdk" || name.startsWith("@opencode-ai/sdk/")) return false;
    if (name === "zod" && isPluginToolDeclaration(importer)) return false;
    return name.startsWith("node:") || builtins.has(name)
      || externalPackages.some((dependency) => name === dependency || name.startsWith(`${dependency}/`));
  },
  plugins: [{
    name: "opencode-declaration-abi",
    resolveId: {
      // Preserve the ABI aliases before the declaration plugin externalizes bare imports.
      order: "pre",
      handler(name, importer) {
        if (name === "@opencode-ai/sdk" || name.startsWith("@opencode-ai/sdk/")) {
          return { id: name.replace("@opencode-ai/sdk", sdkAlias), external: true };
        }
        if (name !== "zod" || !isPluginToolDeclaration(importer)) return null;
        return { id: legacyEntry, external: true };
      },
    },
  }, dts({
    tsconfig: path.join(root, "tsconfig.json"),
    generator: "tsc",
    dtsOnly: true,
    resolver: "tsc",
    sourcemap: false,
    typecheck: true,
  })],
  onLog(level, log, handler) {
    if (log.code === "UNRESOLVED_IMPORT") throw new Error(log.message);
    handler(level, log);
  },
});
try {
  const { output } = await bundle.generate({
    format: "es",
    paths(id) {
      return path.normalize(id) === legacyEntry ? "./opencode-zod-4.1.8/index.cjs" : id;
    },
  });
  const [declaration] = output;
  if (output.length !== 1 || declaration.type !== "chunk" || declaration.fileName !== "index.d.ts") {
    throw new Error(`Expected only index.d.ts; generated ${output.map((file) => file.fileName).join(", ")}`);
  }
  for (const name of ["index.d.ts", "index.d.cts"]) {
    writeFileSync(path.join(root, "dist", name), declaration.code);
  }
} finally {
  await bundle.close();
}
console.log("DTS Built dist/index.d.ts and dist/index.d.cts with declaration-only OpenCode ABI assets");
