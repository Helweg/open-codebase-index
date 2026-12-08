#!/usr/bin/env python3
"""Packaged Linux x64 service/relay acceptance, with no hosted model or backing store.

Run as fixture administrator inside a disposable, network-disabled container.
Arguments: preferred bin, compatibility bin, pinned Codex executable, receipt path.
"""

import argparse
import contextlib
import hashlib
import http.server
import io
import json
import os
import pathlib
import platform
import select
import signal
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time

SVC, ALLOWED, DENIED, SOCKET_GROUP = 21001, 21002, 21003, 21000
LIMIT = 25


def run(*argv, **kwargs):
    return subprocess.check_output(argv, text=True, **kwargs).strip()


def digest(file):
    return hashlib.sha256(pathlib.Path(file).read_bytes()).hexdigest()


def drop(uid):
    return dict(user=uid, group=SOCKET_GROUP, extra_groups=[])


def invoke(argv, cwd, uid, **kwargs):
    return subprocess.Popen(argv, cwd=cwd, **drop(uid), **kwargs)


def prepare_repo(root, name):
    root.mkdir()
    run('git', '-C', root, 'init', '-q', '-b', 'main')
    (root / f'{name}.ts').write_text(f'export function {name}() {{ return "{name} token"; }}\n')
    run('git', '-C', root, 'add', '.')
    run('git', '-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture')
    (root / '.gitattributes').write_text('*.ts diff=fixture\n')
    run('git', '-C', root, 'add', '.gitattributes')
    run('git', '-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Sentinel attributes')


def arm_git_sentinels(root, name, scratch, sentinels):
    # Repository-owned executable configuration, armed after fixture git use:
    # an unconstrained git helper in the service must leave a marker behind.
    for kind, setting, script_name in (('fsmonitor', 'core.fsmonitor', 'fsmonitor-sentinel'),
                                       ('textconv', 'diff.fixture.textconv', 'textconv-sentinel')):
        script = root.parent / f'{name}-{script_name}.sh'
        marker = scratch / f'{name}-{kind}-ran'
        script.write_text(f'#!/bin/sh\ntouch "{marker}"\n')
        script.chmod(0o755)
        run('git', '-C', root, 'config', setting, str(script))
        sentinels.append(dict(repo=str(root), kind=kind, config=setting, script=str(script), scriptSha256=digest(script), marker=str(marker)))
    hooks = root / '.git' / 'sentinel-hooks'
    hooks.mkdir()
    for hook in ('pre-auto-gc', 'post-checkout'):
        path = hooks / hook
        path.write_text(f'#!/bin/sh\ntouch "{scratch}/{name}-hook-ran"\n')
        path.chmod(0o755)
    run('git', '-C', root, 'config', 'core.hooksPath', str(hooks))
    sentinels.append(dict(repo=str(root), kind='hooks', config='core.hooksPath', marker=str(scratch / f'{name}-hook-ran')))


def snapshot(*roots):
    output = {}
    for root in roots:
        for entry in sorted(root.rglob('*')):
            if entry.is_file():
                output[str(entry)] = digest(entry)
    return output


class Lines:
    def __init__(self, process):
        self.process = process
        self.buffer = b''
        self.next_id = 0
        self.responses = []

    def send(self, payload):
        self.process.stdin.write(json.dumps(payload).encode() + b'\n')
        self.process.stdin.flush()

    def rpc(self, method, params, *, codex=False):
        self.next_id += 1
        mid = self.next_id
        message = dict(id=mid, method=method, params=params)
        if not codex:
            message['jsonrpc'] = '2.0'
        self.send(message)
        deadline = time.monotonic() + LIMIT
        while time.monotonic() < deadline:
            while b'\n' not in self.buffer:
                left = deadline - time.monotonic()
                if left <= 0 or not select.select([self.process.stdout], [], [], left)[0]:
                    raise TimeoutError(method)
                data = os.read(self.process.stdout.fileno(), 65536)
                assert data, (method, self.process.poll())
                self.buffer += data
            line, self.buffer = self.buffer.split(b'\n', 1)
            message = json.loads(line)
            if message.get('id') == mid:
                assert 'error' not in message, message
                result = message['result']
                self.responses.append(dict(method=method, params=params, result=result))
                return result
        raise TimeoutError(method)


class Fixture:
    def __init__(self, root, preferred, compatibility, codex):
        self.root, self.preferred, self.compatibility, self.codex = root, preferred, compatibility, codex
        self.store, self.scratch, self.run = [root / name for name in ('store', 'scratch', 'run')]
        for directory in (self.store, self.scratch, self.run):
            directory.mkdir()
            os.chown(directory, SVC, SOCKET_GROUP)
            directory.chmod(0o2755 if directory == self.run else 0o700)
        self.socket = self.run / 'index.sock'
        self.policy = root / 'policy.json'
        self.allowed = root / 'peers.json'
        self.set_peers([ALLOWED])
        self.ordinary, self.linked, self.neighbor = [root / name for name in ('ordinary', 'linked', 'neighbor')]
        prepare_repo(self.ordinary, 'ordinaryBeacon')
        prepare_repo(self.neighbor, 'neighborBeacon')
        run('git', '-C', self.ordinary, 'worktree', 'add', '-qb', 'fixture-linked', self.linked)
        self.sentinels = []
        (self.linked / 'ordinaryBeacon.ts').unlink()
        (self.linked / 'linkedBeacon.ts').write_text('export function linkedBeacon() { return "linkedBeacon token"; }\n')
        arm_git_sentinels(self.ordinary, 'ordinaryBeacon', self.scratch, self.sentinels)
        arm_git_sentinels(self.neighbor, 'neighborBeacon', self.scratch, self.sentinels)
        self.home = root / 'home'
        self.home.mkdir()
        for uid in (ALLOWED, DENIED, SVC):
            directory = self.home / str(uid)
            directory.mkdir(mode=0o700)
            os.chown(directory, uid, SOCKET_GROUP)
            if uid == ALLOWED:
                codex_home = directory / '.codex'
                codex_home.mkdir(mode=0o700)
                os.chown(codex_home, uid, SOCKET_GROUP)
        self.requests = []
        self.provider_unavailable = False
        self.commands = []
        self.service_logs = []
        self.relay_logs = []
        self.live = None
        self.active_log = None
        self.serial = 0

    def environment(self, uid):
        home = self.home / str(uid)
        return {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': str(home), 'CODEX_HOME': str(home / '.codex'), 'LANG': 'C.UTF-8'}

    def set_peers(self, peers):
        staging = self.allowed.with_suffix('.next')
        staging.write_text(json.dumps(peers))
        staging.chmod(0o644)
        staging.replace(self.allowed)

    def setup_provider(self):
        requests = self.requests

        fixture = self

        class Provider(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                assert self.path == '/v1/embeddings'
                msg = json.loads(self.rfile.read(int(self.headers['content-length'])))
                inputs = msg['input']
                if isinstance(inputs, str):
                    inputs = [inputs]
                requests.append(dict(count=len(inputs), digests=[hashlib.sha256(text.encode()).hexdigest() for text in inputs]))
                if fixture.provider_unavailable:
                    self.send_error(503, 'Synthetic provider unavailable')
                    return
                data = []
                for i, text in enumerate(inputs):
                    hashes = hashlib.sha256(text.encode()).digest()
                    vector = [0.2 + byte / 512 for byte in hashes[:16]]
                    for col, beacon in enumerate(('ordinaryBeacon', 'linkedBeacon', 'neighborBeacon')):
                        if beacon in text:
                            vector[col] += 2
                    data.append(dict(index=i, embedding=vector))
                body = json.dumps(dict(data=data)).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_):
                pass

        provider = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Provider)
        worker = threading.Thread(target=provider.serve_forever, daemon=True)
        worker.start()
        return provider

    def launch(self, bin_path, project):
        self.serial += 1
        common = self.neighbor if project == self.neighbor else self.ordinary
        data = dict(serviceUid=SVC, projectRoot=str(project), gitCommonDir=str(common / '.git'), store=str(self.store),
                    scratch=str(self.scratch), socket=str(self.socket), allowedPeers=str(self.allowed), provider=self.provider_config)
        self.policy.write_text(json.dumps(data))
        os.chown(self.policy, 0, SOCKET_GROUP)
        self.policy.chmod(0o640)
        self.active_log = self.root / f'protected-service-{self.serial}.jsonl'
        argv = [str(bin_path), 'isolated-service', '--policy', str(self.policy)]
        self.commands.append(dict(uid=SVC, cwd=str(self.root), argv=argv, policy=data))
        with self.active_log.open('xb') as log:
            self.active_log.chmod(0o600)
            self.live = invoke(argv, self.root, SVC, env=self.environment(SVC), stdout=log, stderr=log)
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if 'service_ready' in self.active_log.read_text():
                return
            if self.live.poll() is not None:
                raise RuntimeError(self.active_log.read_text())
            time.sleep(0.02)
        raise TimeoutError(self.active_log.read_text())

    def events(self):
        events = []
        for line in self.active_log.read_text().splitlines():
            try:
                events.append(json.loads(line))
            except json.JSONDecodeError:
                continue
        return events

    def stop(self):
        if self.live is None:
            return
        self.live.send_signal(signal.SIGTERM)
        assert self.live.wait(timeout=10) == 0, self.active_log.read_text()
        assert not self.socket.exists()
        self.service_logs.append(dict(path=str(self.active_log), sha256=digest(self.active_log), events=self.events(), text=self.active_log.read_text()))
        self.live = None

    @contextlib.contextmanager
    def session(self, project, bin_path, uid=ALLOWED, codex=False):
        self.serial += 1
        relay_args = ['isolated-relay', '--socket', str(self.socket), '--project', str(project)]
        if codex:
            overrides = dict(command=str(bin_path), args=relay_args, cwd=str(project), required=True)
            argv = [str(self.codex), 'app-server']
            for k, v in overrides.items():
                toml = 'true' if v is True else json.dumps(v)
                argv += ['-c', f'mcp_servers.isolated.{k}={toml}']
        else:
            argv = [str(bin_path), *relay_args]
        self.commands.append(dict(uid=uid, cwd=str(project), argv=argv))
        log_path = self.root / f'protected-relay-{self.serial}.log'
        with log_path.open('xb') as log:
            log_path.chmod(0o600)
            process = invoke(argv, project, uid, env=self.environment(uid), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log)
        lines = Lines(process)
        try:
            if codex:
                lines.rpc('initialize', {'clientInfo': {'name': 'ocbi-isolation-acceptance', 'version': '1'},
                                         'capabilities': {'experimentalApi': True}}, codex=True)
                lines.send({'method': 'initialized'})
                thread_id = lines.rpc('thread/start', {'cwd': str(project), 'ephemeral': True}, codex=True)['thread']['id']
                catalog = lines.rpc('mcpServerStatus/list', {'threadId': thread_id}, codex=True)['data']
                row, = [server for server in catalog if server['tools']]
                assert row['name'] == 'isolated' and set(row['tools']) == {'index_status', 'index_codebase', 'codebase_search'}, catalog

                def call(name, args=None, *, failure=False):
                    reply = lines.rpc('mcpServer/tool/call', {'threadId': thread_id, 'server': 'isolated',
                                                            'tool': name, 'arguments': args or {}}, codex=True)
                    return result(reply, failure)
            else:
                lines.rpc('initialize', {'protocolVersion': '2024-11-05', 'capabilities': {}, 'clientInfo': {'name': 'fixture', 'version': '1'}})
                lines.send({'jsonrpc': '2.0', 'method': 'notifications/initialized'})
                catalog = lines.rpc('tools/list', {})['tools']
                assert {row['name'] for row in catalog} == {'index_status', 'index_codebase', 'codebase_search'}, catalog

                def call(name, args=None, *, failure=False):
                    return result(lines.rpc('tools/call', {'name': name, 'arguments': args or {}}), failure)
            yield call
        finally:
            process.stdin.close()
            try:
                assert process.wait(timeout=10) == 0, log_path.read_text()
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=3)
                raise
            self.relay_logs.append(dict(path=str(log_path), sha256=digest(log_path), text=log_path.read_text(), responses=lines.responses))


def result(reply, failure):
    assert bool(reply.get('isError')) == failure, reply
    content, = reply['content']
    assert content['type'] == 'text', reply
    return content['text'] if failure else json.loads(content['text'])


def ipc(fixture, uid, message):
    command = ['python3', '-c', 'import json,socket,sys; s=socket.socket(socket.AF_UNIX); s.settimeout(4); s.connect(sys.argv[1]); f=s.makefile("rb"); assert json.loads(f.readline())=={"ready":True}; s.sendall(sys.argv[2].encode()+b"\\n"); print(f.readline().decode(),end="")',
               str(fixture.socket), json.dumps(message)]
    fixture.commands.append(dict(uid=uid, cwd=str(fixture.root), argv=command))
    return json.loads(run(*command, **drop(uid)))


def search(call, query, expected, excluded):
    hits = call('codebase_search', {'query': query})['results']
    assert hits and any(hit['filePath'] == expected and query in hit['content'] for hit in hits), hits
    assert all(excluded not in json.dumps(hit) for hit in hits), hits
    return hits


def check_missing_main_status(call):
    status = call('index_status')
    assert status == dict(state='missing', indexed=False, indexedChunks=0, branch='main', currentBranch='main',
                          freshness='not_checked',
                          branchReadiness=dict(state='missing', activeCatalogChunkCount=0, registeredCatalog=False)), status
    return status


def scenarios(fixture):
    f = fixture
    config = f.ordinary / ".codebase-index" / "config.json"
    config.parent.mkdir()
    config.write_text("this fixture's project config must never be loaded\n")
    config_before = snapshot(config.parent)
    # Neighbor is actually populated and searchable, in the same backing store.
    f.launch(f.compatibility, f.neighbor)
    with f.session(f.neighbor, f.compatibility) as call:
        assert call('index_codebase')['indexedChunks'] > 0
        search(call, 'neighborBeacon', 'neighborBeacon.ts', 'ordinaryBeacon')
    f.stop()
    f.launch(f.preferred, f.ordinary)
    with f.session(f.ordinary, f.preferred, codex=True) as call:
        check_missing_main_status(call)
        written = call('index_codebase')
        assert written['outcome'] == 'complete' and written['indexedChunks'] > 0 and written['failedChunks'] == 0, written
        status = call('index_status')
        assert status['indexed'] and status['branchReadiness']['registeredCatalog'], status
        assert status['state'] == 'ready' and status['indexedChunks'] == written['indexedChunks'], status
        search(call, 'ordinaryBeacon', 'ordinaryBeacon.ts', 'neighborBeacon')
        neighbors = call('codebase_search', {'query': 'neighborBeacon'})['results']
        assert all('neighborBeacon' not in json.dumps(hit) for hit in neighbors), neighbors
        relay_pids = {row['pid'] for row in f.events() if row.get('event') == 'dispatch'}
        assert len(relay_pids) == 1, relay_pids
        relay_pid, = relay_pids
        actual = pathlib.Path(f'/proc/{relay_pid}/cmdline').read_bytes().split(b'\0')
        assert str(f.preferred).encode() in actual and b'isolated-relay' in actual, actual
        proc_status = pathlib.Path(f'/proc/{relay_pid}/status').read_text()
        assert int(next(line.split()[1] for line in proc_status.splitlines() if line.startswith('Uid:'))) == ALLOWED
        kernel_process = dict(pid=relay_pid, uid=ALLOWED, serviceUid=SVC, cmdline=[arg.decode() for arg in actual if arg])

        before_files = snapshot(f.store, f.scratch)
        before_calls = len(f.requests)
        before_dispatch = len([row for row in f.events() if row.get('event') == 'dispatch'])
        mismatch = subprocess.run([str(f.compatibility), 'isolated-relay', '--socket', str(f.socket), '--project', str(f.ordinary)],
                                  cwd=f.neighbor, env=f.environment(ALLOWED), capture_output=True, **drop(ALLOWED))
        assert mismatch.returncode != 0 and b'explicitly registered project as cwd' in mismatch.stderr, mismatch.stderr
        with f.session(f.ordinary, f.compatibility, uid=DENIED) as denied:
            rejection = denied('index_codebase', failure=True)
        assert any(row.get('event') == 'peer_denied' and row.get('uid') == DENIED for row in f.events())
        raw = dict(version=1, project=str(f.ordinary), tool='index_codebase', arguments={})
        assert ipc(f, ALLOWED, {**raw, 'project': str(f.neighbor)}) == dict(ok=False, error='rejected')
        assert ipc(f, ALLOWED, {**raw, 'arguments': {'force': False}}) == dict(ok=False, error='rejected')
        assert ipc(f, ALLOWED, {**raw, 'tool': 'index_health_check'}) == dict(ok=False, error='rejected')
        f.set_peers([])
        assert call('index_status', failure=True) == rejection
        f.set_peers([ALLOWED])
        outside = f.root / 'outside.ts'
        outside.write_text('export const outsideApprovedSelection = 1;\n')
        link = f.ordinary / 'not-in-project.ts'
        link.symlink_to(outside)
        try:
            assert call('index_codebase', failure=True) == rejection
        finally:
            link.unlink()
        assert len(f.requests) == before_calls
        assert len([row for row in f.events() if row.get('event') == 'dispatch']) == before_dispatch, f.events()
        assert snapshot(f.store, f.scratch) == before_files
        active = f.active_log
        f.stop()
        stopped_snapshot = snapshot(f.store, f.scratch)
        stopped_bytes = active.read_bytes()
        assert call('index_status', failure=True)
        assert active.read_bytes() == stopped_bytes and len(f.requests) == before_calls
        assert snapshot(f.store, f.scratch) == stopped_snapshot
    assert [row for row in f.relay_logs if '"code":"rejected"' in row['text']], f.relay_logs
    # A directly spawned relay keeps its own protected stderr, so denial and outage stay distinguishable here.
    with f.session(f.ordinary, f.compatibility) as outage_call:
        assert outage_call('index_status', failure=True)
    outage_row = f.relay_logs[-1]
    assert '"code":"outage"' in outage_row['text'], outage_row
    assert '"code":"rejected"' not in outage_row['text'], outage_row

    # Reopen the ordinary catalog, then use an actual linked checkout against the same schema-9 store.
    f.launch(f.preferred, f.ordinary)
    with f.session(f.ordinary, f.compatibility) as call:
        assert call('index_status')['indexedChunks'] == written['indexedChunks']
        assert call('index_codebase')['indexedChunks'] == 0
    f.stop()
    f.launch(f.compatibility, f.linked)
    with f.session(f.linked, f.preferred) as call:
        assert call('index_status')['branch'] == 'fixture-linked'
        assert call('index_codebase')['indexedChunks'] > 0
        search(call, 'linkedBeacon', 'linkedBeacon.ts', 'neighborBeacon')
        metadata = pathlib.Path(run('git', '-C', f.linked, 'rev-parse', '--absolute-git-dir'))
        pointer = metadata / 'commondir'
        original = pointer.read_bytes()
        previous = len(f.requests), snapshot(f.store, f.scratch), len([r for r in f.events() if r.get('event') == 'dispatch'])
        pointer.write_text(str(f.neighbor / '.git') + '\n')
        try:
            call('index_codebase', failure=True)
        finally:
            pointer.write_bytes(original)
        assert (len(f.requests), snapshot(f.store, f.scratch), len([r for r in f.events() if r.get('event') == 'dispatch'])) == previous
    f.stop()
    for sentinel in f.sentinels:
        assert not pathlib.Path(sentinel['marker']).exists(), sentinel
    raw_store = f.store / 'codebase.db'
    store_alias = f.root / 'raw-catalog-alias.db'
    store_alias.symlink_to(raw_store)
    for uid in (ALLOWED, DENIED):
        assert subprocess.run(['test', '!', '-r', raw_store], **drop(uid)).returncode == 0
        assert subprocess.run(['test', '!', '-w', f.store], **drop(uid)).returncode == 0
        assert subprocess.run(['test', '!', '-r', store_alias], **drop(uid)).returncode == 0
        assert subprocess.run(['test', '-r', f.ordinary / 'ordinaryBeacon.ts'], **drop(uid)).returncode == 0
        assert not (f.home / str(uid) / '.codebase-index').exists()
    for root in (f.neighbor, f.ordinary, f.linked):
        for name in ('.codebase-index', '.opencode', '.claude'):
            if root == f.ordinary and name == '.codebase-index':
                assert snapshot(config.parent) == config_before
            else:
                assert not (root / name).exists()
    with contextlib.closing(sqlite3.connect(f'file:{raw_store}?mode=ro', uri=True)) as db:
        version, = db.execute("SELECT value FROM metadata WHERE key='schema_version'").fetchone()
        assert version == '9'
    return {'kernelProcess': kernel_process, 'schema': version, 'linkedGitDir': str(metadata),
            'linkedGitCommit': run('git', '-C', f.linked, 'rev-parse', 'HEAD'),
            'gitSentinelsNotExecuted': f.sentinels}


def review_regressions(f):
    bin_path = f.preferred
    f.launch(bin_path, f.neighbor)
    with f.session(f.neighbor, bin_path) as call:
        assert call('index_codebase')['outcome'] == 'complete'
    f.stop()

    f.launch(bin_path, f.ordinary)
    def cli(alias, *args):
        argv = [str(bin_path.parent / alias), *args, '--isolated-project', str(f.ordinary), '--isolated-socket', str(f.socket)]
        result = subprocess.run(argv, cwd=f.ordinary, env=f.environment(ALLOWED), **drop(ALLOWED),
                                capture_output=True, text=True, timeout=LIMIT)
        f.commands.append(dict(uid=ALLOWED, cwd=str(f.ordinary), argv=argv, exit=result.returncode,
                               stdout=result.stdout, stderr=result.stderr))
        return result

    with f.session(f.ordinary, bin_path) as call:
        status = call('index_status')
        assert status['state'] == 'missing' and status['indexed'] is False, status
        for alias in ('ocbi', 'cbi'):
            response = cli(alias, 'status', '--json')
            assert response.returncode == 0 and json.loads(response.stdout) == status, response

        query = {'query': 'unrelated missing term'}
        before = len(f.requests)
        assert call('codebase_search', query) == {'results': []}
        assert len(f.requests) > before  # A healthy no-hit exercised embeddings, even with no matching branch.
        for alias in ('ocbi', 'cbi'):
            response = cli(alias, 'search', query['query'])
            assert response.returncode == 0 and 'No matching code found' in response.stdout, response
        before = len(f.requests)
        f.provider_unavailable = True
        call('codebase_search', query, failure=True)
        for alias in ('ocbi', 'cbi'):
            response = cli(alias, 'search', query['query'])
            assert response.returncode == 1 and not response.stdout and 'unavailable' in response.stderr, response
        assert len(f.requests) > before and f.live.poll() is None

        # A failed batch has a known result; it is not an interrupted write.
        incomplete = call('index_codebase', failure=True)
        assert incomplete == 'Indexing incomplete: 1 files processed, 0 new chunks embedded, 0 unchanged, 0 removed, 1 failed to embed.', incomplete
        for alias in ('ocbi', 'cbi'):
            response = cli(alias, 'index')
            assert response.returncode == 1 and not response.stdout and response.stderr.strip() == incomplete, response
        f.provider_unavailable = False

    # Separate, still-unregistered linked branch; remove one backing artifact as a storage maintenance fixture.
    f.stop()
    f.launch(bin_path, f.linked)
    with f.session(f.linked, bin_path) as call:
        assert call('index_status')['state'] == 'missing'
        metadata = f.store / 'vectors.meta.json'
        saved = f.store / 'saved-vector-metadata.json'
        metadata.rename(saved)
        try:
            assert call('index_status', failure=True)
        finally:
            saved.rename(metadata)
        assert call('index_status')['state'] == 'missing'
    assert '"code":"unavailable"' in f.relay_logs[-1]['text']
    f.stop()

    f.launch(bin_path, f.ordinary)
    request = dict(version=1, project=str(f.ordinary), tool='index_status', arguments={})
    # A legitimate incomplete JSON frame delivered over a slow local stream must not occupy a slot indefinitely.
    script = """import errno,json,socket,sys,time
s=socket.socket(socket.AF_UNIX)
s.settimeout(4)
s.connect(sys.argv[1])
assert json.loads(s.makefile('rb').readline()) == {'ready': True}
start=time.monotonic()
frame=sys.argv[2].encode()
try:
    for offset in range(0, len(frame), 10):
        s.sendall(frame[offset:offset+10])
        time.sleep(0.35)
        assert time.monotonic()-start < 5
    raise AssertionError('Expected the service to close before the complete frame')
except OSError as err:
    assert err.errno in (errno.EPIPE, errno.ECONNRESET), err
elapsed=time.monotonic()-start
assert 2 < elapsed < 5, elapsed
print(elapsed)
"""
    argv = ['python3', '-c', script, str(f.socket), json.dumps(request)]
    elapsed = float(run(*argv, **drop(ALLOWED)))
    f.commands.append(dict(uid=ALLOWED, cwd=str(f.root), argv=argv, elapsed=elapsed))
    assert ipc(f, ALLOWED, request)['ok']
    assert f.live.poll() is None and not (f.ordinary / '.codebase-index').exists()
    return {'frameElapsedSeconds': elapsed, 'incomplete': incomplete, 'missingStatus': status}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ('preferred', 'compatibility', 'codex', 'receipt'):
        parser.add_argument(key, type=pathlib.Path)
    parser.add_argument('--review-regressions', action='store_true')
    args = parser.parse_args()
    assert pathlib.Path('/.dockerenv').exists() and os.getuid() == 0 and platform.machine() == 'x86_64'
    assert len(pathlib.Path('/proc/net/route').read_text().splitlines()) == 1, 'Expected network-disabled container'
    assert not args.receipt.exists()
    root = pathlib.Path(tempfile.mkdtemp(prefix='ocbi-575-', dir='/'))
    root.chmod(0o755)
    f = Fixture(root, args.preferred, args.compatibility, args.codex)
    provider = f.setup_provider()
    f.provider_config = dict(baseUrl=f'http://127.0.0.1:{provider.server_port}/v1', model='fixture-vector-16', dimensions=16)
    receipt = dict(kernel=platform.uname()._asdict(), os=pathlib.Path('/etc/os-release').read_text(), node=run('node', '--version'),
                   git=run('git', '--version'), harness=dict(path=__file__, sha256=digest(__file__)),
                   binaries={str(name): digest(name) for name in (args.preferred, args.compatibility, args.codex)}, fixtureRoot=str(root))
    try:
        receipt.update(review_regressions(f) if args.review_regressions else scenarios(f))
        receipt['result'] = 'passed'
    except BaseException as error:
        receipt.update(result='failed', failure=repr(error))
        raise
    finally:
        try:
            f.stop()
        finally:
            provider.shutdown()
            receipt.update(commands=f.commands, providerRequests=f.requests, serviceLogs=f.service_logs, relayLogs=f.relay_logs)
            fd = os.open(args.receipt, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with io.open(fd, 'w') as stream:
                json.dump(receipt, stream, indent=2)


if __name__ == '__main__':
    main()
