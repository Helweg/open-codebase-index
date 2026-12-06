const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { appendFileSync, readFileSync, realpathSync } = require('node:fs');
const { threadId } = require('node:worker_threads');

const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const node = realpathSync(process.execPath);
assert.equal(process.version, 'v22.22.0');
assert.equal(hash(node), process.env.PROOF_NODE_SHA);
assert.equal(process.env.npm_config_engine_strict, 'true');
const trace = (record) => appendFileSync(process.env.PROOF_TRACE, `${JSON.stringify({
  pid: process.pid, threadId, node, nodeSha: process.env.PROOF_NODE_SHA,
  version: process.version, napi: process.versions.napi, platform: process.platform, arch: process.arch,
  cwd: process.cwd(), ...record,
})}\n`);
const entry = process.argv[1] && realpathSync(process.argv[1]);
trace({ event: 'node', entry, entrySha: entry && hash(entry), argv: process.argv.slice(2) });

// The Windows CommonJS loader passes a verbatim path. Use the OS resolver, not the JS path walker.
const resolveAddon = process.platform === 'win32' ? realpathSync.native : realpathSync;
const dlopen = process.dlopen;
process.dlopen = function (module, filename, ...args) {
  const addon = process.env.PROOF_ADDON;
  const canonicalAddon = resolveAddon(filename);
  assert.equal(canonicalAddon, resolveAddon(addon));
  const addonSha = hash(filename);
  assert.equal(addonSha, process.env.PROOF_ADDON_SHA);
  const result = dlopen.call(this, module, filename, ...args);
  trace({ event: 'loaded', addon, canonicalAddon, loaderFilename: filename, addonSha });
  return result;
};
