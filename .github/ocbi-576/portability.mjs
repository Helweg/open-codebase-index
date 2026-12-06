import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';

const candidate = '0ae5b06d339345d112c81378b209e08bd376ca97';
const version = '0.40.2';
const identities = ['opencode-codebase-index', 'open-codebase-index'];
const linuxTars = {
  'opencode-codebase-index': 'b8d3760305a72a7fcf22c40bc007871522d56dce70485b77bccc4bc40a9229fc',
  'open-codebase-index': '8b41866e53591e88b02e75da1ee3375ac1ceabb41f234cc439e05ebfd3c9ead4',
};
const linuxAddon = 'e6d58e7014f108fb84c0c8624a21d5255e59c56b9181f1b95e5a4c055940b731';
const runtimes = {
  'darwin-x64': ['darwin-x64.tar.gz', '5ea50c9d6dea3dfa3abb66b2656f7a4e1c8cef23432b558d45fb538c7b5dedce'],
  'linux-arm64': ['linux-arm64.tar.gz', '25ba95dfb96871fa2ef977f11f95ea90818c8fa15c0f2110771db08d4ba423be'],
  'linux-x64': ['linux-x64.tar.gz', 'c33c39ed9c80deddde77c960d00119918b9e352426fd604ba41638d6526a4744'],
  'win32-x64': ['win-x64.zip', 'c97fa376d2becdc8863fcd3ca2dd9a83a9f3468ee7ccf7a6d076ec66a645c77a'],
  'win32-arm64': ['win-arm64.zip', '5b44fd410df7b4cd0a1891a05a7b606f8fb7d8786a94997b996a372e82478d7a'],
};
const target = `${process.platform}-${process.arch}`;
const windows = process.platform === 'win32';
const addonName = `codebase-index-native.${target}${windows ? '-msvc' : process.platform === 'linux' ? '-gnu' : ''}.node`;
const self = fileURLToPath(import.meta.url);
const observer = realpathSync(join(import.meta.dirname, 'observe.cjs'));
const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const pin = (file) => ({ path: realpathSync(file), sha256: hash(file) });
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });

function run(command, args, { cwd, env = process.env, log } = {}) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (log) writeJson(log, { command, args, cwd, status: result.status, signal: result.signal,
    stdout: result.stdout, stderr: result.stderr, error: result.error?.message });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${command}: ${result.stderr}`);
  return result.stdout;
}

function replay() {
  const path = 'invoice.ts';
  const source = [
    'export function lineTotal(units: number, amount: number): number {',
    '  const subtotal = units * amount;',
    '  return Math.round(subtotal * 100) / 100;',
    '}',
    '',
  ].join('\n');
  const native = createRequire(import.meta.url)(process.env.PROOF_ADDON);
  const [parsed] = native.parseFiles([{ path, content: source }]);
  assert.equal(parsed.parseFailed, false);
  const chunks = parsed.chunks.map(({ chunkType: kind, name, startLine, endLine, content }) =>
    ({ kind, name, startLine, endLine, hash: native.hashContent(content), source: content }));
  const witnesses = parsed.symbols.map(({ name, kind, startLine, startCol, endLine, endCol }) => {
    const prefix = `structural-js:shared:${path}:${name}:${kind}:${startLine}:${startCol}:${endLine}:${endCol}:`;
    return { prefix, id: `sym_${native.hashContent(prefix + parsed.hash)}`, startLine, endLine };
  });
  assert.ok(witnesses.length);
  assert.deepEqual(Object.getOwnPropertyNames(native).filter((name) => name === 'IndexedFunctionReplay'), ['IndexedFunctionReplay']);
  const instance = new native.IndexedFunctionReplay();
  const snapshot = { rows: chunks.map((_, i) => i), witnesses };
  instance.queue(path, chunks, [snapshot], source);
  const [proof] = instance.finish(() => assert.fail('small inline catalog must complete without reload'));
  assert.equal(proof.replayBudgetExhausted, false);
  assert.ok(proof.keys.length > 0, 'expected a classified indexed wrapper');
  assert.equal(instance.pendingBytes(), 0);
  instance.queue(path, chunks, [snapshot], source);
  instance.discard();
  assert.equal(instance.pendingBytes(), 0);
  assert.deepEqual(instance.finish(() => assert.fail('discarded catalog must not reload')), []);
  return { proof, discarded: true };
}

async function consume(out, input, expectedTarget, rustTarget) {
  assert.equal(target, expectedTarget);
  mkdirSync(out, { recursive: false });
  const prepacked = input !== 'source';
  if (prepacked) assert.equal(target, 'linux-x64');
  const lockNames = ['package.json', 'package-lock.json', 'native/Cargo.toml', 'native/Cargo.lock'];
  const locks = () => lockNames.map((file) => pin(resolve(file)));
  const before = prepacked ? null : locks();
  if (!prepacked) assert.equal(run('git', ['rev-parse', 'HEAD']).trim(), candidate);
  const [suffix, archiveSha] = runtimes[target];
  const archiveName = `node-v22.22.0-${suffix}`;
  const archive = join(out, archiveName);
  const url = `https://nodejs.org/dist/v22.22.0/${archiveName}`;
  const response = await fetch(url);
  assert.equal(response.status, 200);
  writeFileSync(archive, Buffer.from(await response.arrayBuffer()), { flag: 'wx' });
  assert.equal(hash(archive), archiveSha);
  const tar = windows ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
  run(tar, ['-xf', archive, '-C', out]);
  const home = join(out, archiveName.replace(/\.(tar\.gz|zip)$/, ''));
  const bin = windows ? home : join(home, 'bin');
  const node = pin(join(bin, windows ? 'node.exe' : 'node'));
  const npm = pin(join(home, ...(windows ? [] : ['lib']), 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  const globalNpmrc = join(out, 'empty-global-npmrc');
  const cache = join(out, 'cache');
  const temp = join(out, 'tmp');
  writeFileSync(globalNpmrc, '', { flag: 'wx' });
  const npmrc = join(out, 'empty-npmrc');
  mkdirSync(temp);
  writeFileSync(npmrc, '', { flag: 'wx' });
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, NODE_ENV: 'production',
    npm_config_engine_strict: 'true', npm_config_cache: cache, npm_config_userconfig: npmrc,
    npm_config_globalconfig: globalNpmrc, TMPDIR: temp, TMP: temp, TEMP: temp, PROOF_NODE_SHA: node.sha256,
    NODE_OPTIONS: `--import=${pathToFileURL(observer).href}` };
  const trace = join(out, 'processes.jsonl');
  env.PROOF_TRACE = trace;
  const runtime = run(node.path, ['-p', 'JSON.stringify({ version: process.version, arch: process.arch, platform: process.platform })'], { env });
  const addonSha = prepacked ? linuxAddon : hash(resolve('native', addonName));
  const receipt = { candidate, rustTarget, target, runtime: JSON.parse(runtime), archiveName, archiveSha,
    node, npm, npmVersion: run(node.path, [npm.path, '--version'], { env }).trim(),
    harness: pin(self), observer: pin(observer), locks: before, addonSha, installScripts: false,
    source: prepacked ? 'CI 47647156557 artifact 15986308826' : 'frozen candidate checkout' };
  writeJson(join(out, 'inputs.json'), receipt);
  for (const identity of identities) {
    const archiveBase = `${identity}-${version}.tgz`;
    const stage = join(out, `stage-${identity}`);
    let tarball = resolve(input, archiveBase);
    if (!prepacked) {
      run(process.execPath, ['scripts/prepare-package-metadata.mjs', '--package-name', identity,
        '--project-root', process.cwd(), '--output-dir', stage], { log: join(out, `${identity}-stage.json`) });
      const { stagePackedDependencies } = await import(pathToFileURL(resolve('scripts/packed-dependencies.mjs')).href);
      stagePackedDependencies(process.cwd(), stage);
      assert.equal(hash(join(stage, 'native', addonName)), addonSha);
      run(node.path, [npm.path, 'pack', '--ignore-scripts', '--json'], { cwd: stage, env, log: join(out, `${identity}-pack.json`) });
      tarball = join(stage, archiveBase);
    }
    const tarPin = pin(tarball);
    if (prepacked) assert.equal(tarPin.sha256, linuxTars[identity]);
    writeJson(join(out, `${identity}-tar.json`), tarPin);
    const fixture = join(out, `install-${identity}`);
    mkdirSync(fixture);
    writeJson(join(fixture, 'package.json'), { private: true });
    run(node.path, [npm.path, 'install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact', tarball],
      { cwd: fixture, env, log: join(out, `${identity}-install.json`) });
    const root = join(fixture, 'node_modules', identity);
    const manifestFile = join(root, 'package.json');
    const manifest = readJson(manifestFile);
    assert.equal(manifest.name, identity);
    assert.equal(manifest.version, version);
    assert.equal(manifest.bin.ocbi, 'dist/cbi.js');
    const addon = pin(join(root, 'native', addonName));
    assert.equal(addon.sha256, addonSha);
    assert.equal(hash(tarball), tarPin.sha256);
    const cli = pin(join(root, manifest.bin.ocbi));
    writeJson(join(out, `${identity}-installed.json`), { manifest: pin(manifestFile), addon, cli });
    const consumerEnv = { ...env, PROOF_ADDON: addon.path, PROOF_ADDON_SHA: addonSha };
    assert.match(run(node.path, [cli.path, '--help'], { cwd: fixture, env: consumerEnv,
      log: join(out, `${identity}-cli.json`) }), /Usage: ocbi/);
    run(node.path, [self, '--exercise'], { cwd: fixture, env: consumerEnv, log: join(out, `${identity}-replay.json`) });
    const events = readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(events.some((e) => e.entry === cli.path && e.entrySha === cli.sha256));
    assert.ok(events.some((e) => e.entry === npm.path && e.entrySha === npm.sha256 && e.cwd === realpathSync(fixture)));
    const loads = events.filter((e) => e.event === 'loaded' && e.addon === addon.path);
    assert.ok(loads.some((e) => e.threadId === 0));
    assert.ok(loads.some((e) => e.threadId > 0));
  }
  if (!prepacked) assert.deepEqual(locks(), before);
  writeJson(join(out, 'status.json'), { passed: true, target, identities });
}

if (!isMainThread) {
  parentPort.postMessage(replay());
} else if (process.argv[2] === '--exercise') {
  const main = replay();
  const worker = new Worker(new URL(import.meta.url));
  let other;
  worker.once('message', (message) => { other = message; });
  await new Promise((ok, reject) => {
    worker.once('error', reject);
    worker.once('exit', (code) => code === 0 ? ok() : reject(new Error(`Worker exit ${code}`)));
  });
  assert.deepEqual(other, main);
  console.log(JSON.stringify({ main, worker: other }));
} else {
  const [, , out, input, expectedTarget, rustTarget] = process.argv;
  assert.ok(out && input && expectedTarget && rustTarget);
  await consume(resolve(out), input, expectedTarget, rustTarget);
}
