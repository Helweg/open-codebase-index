#!/usr/bin/env python3
"""Synthetic #584 acceptance using two installed packages and the pinned Codex client."""

import argparse
import concurrent.futures
import contextlib
import errno
import hashlib
import importlib.util
import http.server
import io
import json
import os
import pathlib
import platform
import shutil
import socket
import struct
import subprocess
import tempfile
import threading
import time

import isolated_packaged as route

Path = pathlib.Path
SVC, CLIENT, OLD = route.SVC, route.ALLOWED, route.DENIED
NATIVE = 'native/codebase-index-native.linux-x64-gnu.node'
TOOLS = {'index_status', 'index_codebase', 'codebase_search'}


def repo(root):
    root.mkdir(mode=0o755)
    route.run('git', '-C', root, 'init', '-qb', 'main')
    route.run('git', '-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture', '--allow-empty')


def pdf(text, marker):
    content = f'BT /F1 14 Tf 50 100 Td ({text}) Tj ET\n'.encode() if text else b''
    objects = [b'<< /Type /Catalog /Pages 2 0 R >>', b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
               b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 220 160] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
               b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
               f'<< /Length {len(content)} >>\nstream\n'.encode() + content + b'endstream']
    data = f'%PDF-1.4\n% {marker}\n'.encode()
    offsets = []
    for i, body in enumerate(objects, 1):
        offsets.append(len(data))
        data += f'{i} 0 obj\n'.encode() + body + b'\nendobj\n'
    xref = len(data)
    return (data + b'xref\n0 6\n0000000000 65535 f \n' + b''.join(f'{offset:010} 00000 n \n'.encode() for offset in offsets)
            + f'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n'.encode())


def sql(store, statement, params=()):
    # SQLite can create WAL/SHM sidecars even on a read-only connection.
    # Inspect as the store owner so the fixture never leaves root-owned sidecars.
    code = ('import json,sqlite3,sys; '
            'with_args = json.loads(sys.argv[3]); '
            'db = sqlite3.connect(sys.argv[1], uri=True); '
            'print(json.dumps(db.execute(sys.argv[2], with_args).fetchall())); db.close()')
    uri = f'{(store / "codebase.db").as_uri()}?mode=ro'
    owner = store.stat().st_uid
    identity = route.drop(owner) if owner != os.getuid() else {}
    return [tuple(row) for row in json.loads(route.run('python3', '-c', code, uri, statement, json.dumps(params), **identity))]


def schema(store):
    return sql(store, "SELECT value FROM metadata WHERE key='schema_version'")[0][0]


def unchanged(audit, before, *roots):
    after = audit.inventory(*roots)
    if after != before:
        entries = {key: (before["entries"].get(key), after["entries"].get(key))
                   for key in set(before["entries"]) | set(after["entries"])
                   if before["entries"].get(key) != after["entries"].get(key)}
        assert False, dict(diff=entries, before=before["sha256"], after=after["sha256"])


def private_directory(directory, uid, mode=0o700):
    directory.mkdir(mode=mode)
    os.chown(directory, uid, route.SOCKET_GROUP)
    directory.chmod(mode)


def assert_status(status, state):
    assert set(status) == {'state', 'indexed', 'indexedChunks', 'branch', 'currentBranch', 'freshness', 'branchReadiness'}, status
    assert status['state'] == state and status['freshness'] == 'not_checked', status
    assert status['indexed'] == (state == 'ready'), status
    count = status['indexedChunks']
    assert status['branchReadiness'] == dict(state=state, activeCatalogChunkCount=count, registeredCatalog=state != 'missing'), status
    assert (count > 0) == status['indexed'], status
    return status


class Enrolled(route.Fixture):
    def __init__(self, root, codex, out, store=None):
        self.root, self.codex, self.out = root, codex, out
        self.store = store or root / 'enrolled'
        self.scratch, self.run = [root / n for n in ('scratch', 'run')]
        for p in (self.store, self.scratch, self.run):
            private_directory(p, SVC, 0o2755 if p == self.run else 0o700)
        self.socket, self.policy, self.allowed = self.run / 'index.sock', root / 'policy.json', root / 'peers.json'
        self.set_peers([CLIENT])
        self.a, self.b = root / 'project-a', root / 'project-b'
        repo(self.a)
        repo(self.b)
        self.home = root / 'home'
        self.home.mkdir()
        for uid in (SVC, CLIENT, OLD):
            private_directory(self.home / str(uid), uid)
            if uid == CLIENT:
                private_directory(self.home / str(uid) / ".codex", uid)
        self.requests, self.commands, self.service_logs, self.relay_logs = [], [], [], []
        self.live, self.serial, self.active_log = None, 0, None
        self.failing = set()
        self.provider_hold = None

    def setup_provider(self):
        fixture = self

        class Provider(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                texts = json.loads(self.rfile.read(int(self.headers['content-length'])))['input']
                if isinstance(texts, str):
                    texts = [texts]
                fixture.requests.append([hashlib.sha256(text.encode()).hexdigest() for text in texts])
                assert self.path == '/v1/embeddings'
                hold = fixture.provider_hold
                if hold and texts == [hold[0]] and not hold[1].is_set():
                    hold[1].set()
                    assert hold[2].wait(15), 'reader was not released'
                if any(marker in text for marker in fixture.failing for text in texts):
                    self.send_error(503, 'Synthetic embedding failure')
                    return
                output = json.dumps({'data': [dict(index=i, embedding=[0.1 + byte / 256 for byte in hashlib.sha256(text.encode()).digest()[:16]])
                                             for i, text in enumerate(texts)]}).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(output)))
                self.end_headers()
                self.wfile.write(output)

            def log_message(self, *_):
                pass

        provider = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Provider)
        threading.Thread(target=provider.serve_forever, daemon=True).start()
        self.provider_config = dict(baseUrl=f'http://127.0.0.1:{provider.server_port}/v1', model='fixture-vector-16', dimensions=16)
        return provider

    def launch(self, bin_path, project, enrollment=1, store=None, reject=False, environment=None):
        self.serial += 1
        data = dict(serviceUid=SVC, projectRoot=str(project), gitCommonDir=str(project / '.git'), store=str(store or self.store),
                    scratch=str(self.scratch), socket=str(self.socket), allowedPeers=str(self.allowed), provider=self.provider_config)
        if enrollment is not None:
            data['enrollment'] = enrollment
        self.policy.write_text(json.dumps(data))
        os.chown(self.policy, 0, route.SOCKET_GROUP)
        self.policy.chmod(0o640)
        self.active_log = self.root / f'protected-service-{self.serial}.jsonl'
        argv = [bin_path, 'isolated-service', '--policy', self.policy]
        self.commands.append(dict(uid=SVC, cwd=str(self.root), argv=list(map(str, argv)), policy=data))
        env = self.environment(SVC)
        if environment:
            env.update(environment)
            self.commands[-1]['environment'] = environment
        with self.active_log.open('xb') as log:
            self.active_log.chmod(0o600)
            self.live = route.invoke(argv, self.root, SVC, env=env, stdout=log, stderr=log)
        for _ in range(400):
            if 'service_ready' in self.active_log.read_text():
                assert not reject
                package = Path(bin_path).resolve().parent.parent
                loaded = str(package / NATIVE)
                objects = route.run('cat', f'/proc/{self.live.pid}/maps', **route.drop(SVC))
                assert loaded in objects, objects
                self.out['loaded'].append(dict(pid=self.live.pid, addon=loaded, sha256=route.digest(loaded),
                                               cli=str(Path(bin_path).resolve()), cliSha256=route.digest(bin_path)))
                return
            if self.live.poll() is not None:
                status = self.live.returncode
                self.live = None
                assert reject and status != 0 and not self.socket.exists(), self.active_log.read_text()
                self.out['rejections'].append(self.active_log.read_text())
                return
            time.sleep(0.02)
        raise TimeoutError(self.active_log.read_text())

    def scope(self, project, branch):
        keys = sql(self.store, 'SELECT catalog_key FROM enrolled_branches WHERE project_id=?', (str(project),))
        key, = [name for (name,) in keys if name.endswith(':' + branch)]
        files = sql(self.store, 'SELECT canonical_path,source_sha256,evidence FROM enrolled_files WHERE catalog_key=? ORDER BY canonical_path', (key,))
        attempts = sql(self.store, 'SELECT canonical_path,source_sha256,chunk_id,evidence FROM enrolled_attempts WHERE catalog_key=? ORDER BY chunk_id', (key,))
        evidence, = sql(self.store, 'SELECT evidence FROM enrolled_branches WHERE catalog_key=?', (key,))[0]
        return dict(key=key, files={Path(p).name: [sha, json.loads(row)] for p, sha, row in files},
                    attempts=[(Path(p).name, sha, chunk, json.loads(row)['failures']) for p, sha, chunk, row in attempts],
                    branch=json.loads(evidence))


def contract_and_pdf_variants(f, service_bin, relay_bin):
    """Use a fresh enrolled route and compare sealed evidence across normal reopen."""
    labels = {'upper.PDF': 'Upper PDF evidence', 'mixed.PdF': 'Mixed PDF evidence'}
    for name, label in labels.items():
        (f.a / name).write_bytes(pdf(label, 'first bytes'))

    def publish():
        f.launch(service_bin, f.a)
        try:
            with f.session(f.a, relay_bin) as call:
                indexed = call('index_codebase')
                assert indexed['outcome'] == 'complete' and indexed['totalFiles'] == len(labels), indexed
                assert_status(call('index_status'), 'ready')
                for name, label in labels.items():
                    hits = call('codebase_search', {'query': label})['results']
                    assert any(row['filePath'] == name and label in row['content'] for row in hits), hits
        finally:
            f.stop()
        evidence = f.scope(f.a, 'main')
        assert evidence['branch']['sealed'] and not evidence['attempts']
        assert {name: row[0] for name, row in evidence['files'].items()} == {
            name: route.digest(f.a / name) for name in labels
        }
        return evidence, sql(f.store, 'SELECT file_path, chunk_id, source_text FROM chunks ORDER BY file_path')

    first, first_chunks = publish()
    for name, label in labels.items():
        (f.a / name).write_bytes(pdf(label, 'changed bytes, identical text'))
    assert all(first['files'][name][0] != route.digest(f.a / name) for name in labels)
    second, second_chunks = publish()
    assert second_chunks == first_chunks and len(second_chunks) == len(labels)

    state = sql(f.store, 'SELECT proof, fence FROM enrolled_state')
    (proof, fence), = state
    revision = json.loads(proof)['revision']
    assert revision and fence is None
    def durable_bytes():
        # A quiescent SQLite read may create empty WAL/transient SHM sidecars;
        # the service's read/write open may remove them on close.
        wal = f.store / 'codebase.db-wal'
        assert not wal.exists() or wal.stat().st_size == 0
        transient = {str(wal), str(f.store / 'codebase.db-shm')}
        return {name: sha for name, sha in route.snapshot(f.store, f.scratch).items() if name not in transient}

    before = durable_bytes()
    provider_count = len(f.requests)
    original_provider = f.provider_config
    fixture_key = 'fixture-provider-credential'
    f.provider_config = {**original_provider, 'baseUrl': original_provider['baseUrl'] + '/different', 'apiKey': fixture_key}
    try:
        f.launch(service_bin, f.a)
        with f.session(f.a, relay_bin) as call:
            public = call('index_codebase', failure=True)
            assert public == 'Isolated indexing outcome is unknown. Check catalog status before deciding whether to index again.', public
        diagnostic, = [event for event in f.events() if event['event'] == 'enrolled_publication_unavailable']
        assert diagnostic == dict(event='enrolled_publication_unavailable', reason='incompatible_enrolled_contract',
                                  revision=revision, action='Restore the matching embedding contract or provision a separate store.'), diagnostic
        assert not any(event['event'] == 'enrolled_publication' for event in f.events())
        assert fixture_key not in f.active_log.read_text() and fixture_key not in public
    finally:
        f.stop()
        f.provider_config = original_provider
    assert len(f.requests) == provider_count, f.requests[provider_count:]
    after = durable_bytes()
    assert after == before, dict(before=before, after=after)
    assert sql(f.store, 'SELECT proof, fence FROM enrolled_state') == state
    assert f.scope(f.a, 'main') == second
    f.out['contractAndPdfVariants'] = dict(first=first, second=second, chunks=second_chunks,
                                           diagnostic=diagnostic, wireError=public, providerCallsOnRefusal=0,
                                           unchangedDurableBytes={Path(name).name: sha for name, sha in before.items()})


def selection(f, preferred, compat):
    for project, letter in ((f.a, 'A'), (f.b, 'B')):
        (project / 'anchor.ts').write_text(f'export function {letter}Beacon() {{ return "{letter}Beacon"; }}\n')
        (project / 'retry.ts').write_text(f'export function {letter}Retry() {{ return "{letter}Retry"; }}\n')
    p = f.a / 'sample.pdf'
    p.write_bytes(pdf('Equal extracted evidence 584', 'one'))
    sha_one = route.digest(p)
    f.failing.update(('ARetry', 'BRetry'))
    f.launch(preferred, f.a)
    with f.session(f.a, compat, codex=True) as call:
        f.out['missing'] = assert_status(call('index_status'), 'missing')
        assert 'incomplete' in call('index_codebase', failure=True).lower()
        f.out['readyA'] = assert_status(call('index_status'), 'ready')
        a_search = call('codebase_search', {'query': 'ABeacon'})['results']
        assert any(row['filePath'] == 'anchor.ts' and 'ABeacon' in row['content'] for row in a_search), a_search
        assert all('BBeacon' not in row['content'] for row in a_search)
    f.stop()
    assert schema(f.store) == '10'
    a_scope = f.scope(f.a, 'main')
    assert a_scope['files']['sample.pdf'][0] == sha_one and a_scope['attempts'][0][3] == 1, a_scope

    f.launch(compat, f.b)
    with f.session(f.b, preferred) as call:
        assert_status(call('index_status'), 'missing')
        assert 'incomplete' in call('index_codebase', failure=True).lower()
        b_search = call('codebase_search', {'query': 'BBeacon'})['results']
        assert any(row['filePath'] == 'anchor.ts' and 'BBeacon' in row['content'] for row in b_search), b_search
        assert all('ABeacon' not in row['content'] for row in b_search)
    f.stop()
    assert f.scope(f.a, 'main') == a_scope
    b_scope = f.scope(f.b, 'main')
    assert b_scope['attempts'][0][3] == 1

    route.run('git', '-C', f.a, 'switch', '-qc', 'second')
    f.launch(preferred, f.a)
    with f.session(f.a, compat) as call:
        assert 'incomplete' in call('index_codebase', failure=True).lower()
    f.stop()
    second = f.scope(f.a, 'second')
    assert second['attempts'][0][:3] == a_scope['attempts'][0][:3]
    assert second['files']['sample.pdf'][0] == sha_one
    p.write_bytes(pdf('Equal extracted evidence 584', 'another raw revision'))
    sha_two = route.digest(p)
    assert sha_two != sha_one
    f.launch(preferred, f.a)
    with f.session(f.a, compat) as call:
        assert 'incomplete' in call('index_codebase', failure=True).lower()
    f.stop()
    second_after = f.scope(f.a, 'second')
    assert second_after['files']['sample.pdf'][0] == sha_two and second_after['attempts'][0][3] == 2
    assert f.scope(f.a, 'main') == a_scope and f.scope(f.b, 'main') == b_scope
    pdf_members = sql(f.store, 'SELECT branch,chunk_id,source_text FROM branch_chunks JOIN chunks USING(chunk_id) WHERE file_path=? ORDER BY branch', (str(p),))
    assert len(pdf_members) == 2 and pdf_members[0][1:] == pdf_members[1][1:], pdf_members

    route.run('git', '-C', f.a, 'switch', '-q', 'main')
    f.launch(preferred, f.a)
    with f.session(f.a, compat) as call:
        assert call('codebase_search', {'query': 'ABeacon'})['results'] == a_search
    f.stop()
    assert f.scope(f.a, 'main')['files']['sample.pdf'][0] != route.digest(p)
    assert f.scope(f.a, 'second')['files']['sample.pdf'][0] == route.digest(p)
    f.failing.clear()
    (f.a / 'retry.ts').write_text('export const changedARetry = "new raw bytes";\n')
    p.write_bytes(b'Not a PDF')
    (f.a / 'unreadable.ts').write_text('export const cannotRead = true;\n')
    (f.a / 'unreadable.ts').chmod(0)
    (f.a / 'empty.pdf').write_bytes(pdf('', 'empty'))
    f.launch(preferred, f.a)
    with f.session(f.a, compat) as call:
        assert 'incomplete' in call('index_codebase', failure=True).lower()
    f.stop()
    interrupted = f.scope(f.a, 'main')
    assert interrupted['files']['empty.pdf'][1]['outcome'] == 'settled', interrupted
    assert interrupted['files']['unreadable.ts'][0] is None
    assert interrupted['files']['sample.pdf'][1]['outcome'] == 'preparation_failed'
    assert not interrupted['branch']['sealed'] and not interrupted['attempts']
    assert f.scope(f.a, 'second') == second_after and f.scope(f.b, 'main') == b_scope
    p.write_bytes(pdf('Equal extracted evidence 584', 'restored'))
    (f.a / 'unreadable.ts').unlink()
    (f.a / '.gitignore').write_text('retry.ts\n')
    f.launch(preferred, f.a)
    with f.session(f.a, compat) as call:
        assert call('index_codebase')['outcome'] == 'complete'
        assert 'Equal extracted evidence' in repr(call('codebase_search', {'query': 'Equal extracted evidence'}))
    f.stop()
    current = f.scope(f.a, 'main')
    assert current['branch']['sealed'] and 'retry.ts' not in current['files']
    assert f.scope(f.a, 'second') == second_after and f.scope(f.b, 'main') == b_scope
    # Seal both branch catalogs, reopen their real routes, and compare the selected
    # bytes against the internal evidence without adding a public freshness field.
    route.run('git', '-C', f.a, 'switch', '-q', 'second')
    p.write_bytes(pdf('Equal extracted evidence 584', 'sealed second revision'))
    f.launch(compat, f.a)
    with f.session(f.a, preferred) as call:
        assert call('index_codebase')['outcome'] == 'complete'
    f.stop()
    sealed_second = f.scope(f.a, 'second')
    durable_main = f.scope(f.a, 'main')
    assert durable_main == current
    for branch, evidence, is_current in [('main', durable_main, False), ('second', sealed_second, True)]:
        route.run('git', '-C', f.a, 'switch', '-q', branch)
        f.launch(preferred, f.a)
        with f.session(f.a, compat) as call:
            assert_status(call('index_status'), 'ready')
            assert 'Equal extracted evidence' in repr(call('codebase_search', {'query': 'Equal extracted evidence'}))
        f.stop()
        assert f.scope(f.a, branch) == evidence and evidence['branch']['sealed'] and not evidence['attempts']
        assert (evidence['files']['sample.pdf'][0] == route.digest(p)) == is_current
        assert evidence['branch']['commit'] == route.run('git', '-C', f.a, 'rev-parse', 'HEAD').strip()
        assert all(sha == route.digest(f.a / name) for name, (sha, _) in evidence['files'].items() if name != 'sample.pdf')
    sealed_members = sql(f.store, 'SELECT branch,chunk_id,source_text FROM branch_chunks JOIN chunks USING(chunk_id) WHERE file_path=? ORDER BY branch', (str(p),))
    assert sealed_members == pdf_members
    f.out['sealedPdfAcrossReopen'] = dict(main=durable_main, second=sealed_second, liveSha256=route.digest(p), members=sealed_members)
    (f.b / 'retry.ts').unlink()
    f.launch(compat, f.b)
    with f.session(f.b, preferred) as call:
        assert call('codebase_search', {'query': 'BBeacon'})['results'] == b_search
        assert call('index_codebase')['outcome'] == 'complete'
    assert not f.scope(f.b, 'main')['attempts']
    f.out['selection'] = dict(first=a_scope, second=second, changed=second_after, incomplete=interrupted, final=current, other=b_scope, samePdfMembers=pdf_members)


def standalone_seed(f, audit, launcher):
    p = f.root / 'rollback-project'
    repo(p)
    (p / 'legacyBeacon.ts').write_text('export const legacyBeacon = \"known schema-9 evidence\";\n')
    for name in ('extracted.pdf', 'upper.PDF', 'mixed.PdF'):
        (p / name).write_bytes(pdf('Standalone must not select PDF 584', name))
    original = f.root / 'standalone-original'
    private_directory(original, CLIENT)
    conf = audit.config(f, f.root / 'legacy-config.json', original)
    row = audit.command(f, f.out.setdefault('rollback', {}).setdefault('commands', []),
                        [launcher, 'index', *audit.cli_flags(p, conf)], CLIENT, p)
    assert row['exit'] == 0 and '1 new chunks embedded' in row['stdout'] and schema(original) == '9', row
    assert sql(original, "SELECT file_path FROM chunks WHERE file_path LIKE '%.pdf'") == []
    snapshot = f.root / 'legacy-snapshot'
    shutil.copytree(original, snapshot)
    for file in [snapshot, *snapshot.rglob('*')]:
        os.chown(file, 0, 0)
        file.chmod(0o500 if file.is_dir() else 0o400)
    assert schema(original) == '9' and audit.logical_sqlite_digest(snapshot) == audit.logical_sqlite_digest(original)
    # Read the preserved snapshot only before it becomes protected evidence:
    # opening a WAL catalog updates codebase.db-shm mtime even for reads.
    return p, original, snapshot, schema(snapshot), audit.logical_sqlite_digest(snapshot)


def rollback(f, audit, launcher, seed):
    p, original, snapshot, snapshot_schema, snapshot_digest = seed
    assert not f.socket.exists() and json.loads(f.allowed.read_text()) == []
    out = f.out['rollback']
    protected = audit.inventory(original, snapshot, f.store, f.scratch)
    restored = f.root / 'restored-standalone'
    shutil.copytree(snapshot, restored)
    for file in [restored, *restored.rglob('*')]:
        os.chown(file, CLIENT, route.SOCKET_GROUP)
        file.chmod(0o700 if file.is_dir() else 0o600)
    assert schema(restored) == snapshot_schema and audit.logical_sqlite_digest(restored) == snapshot_digest
    config = audit.config(f, f.root / 'restored.json', restored)
    overrides = dict(command=str(launcher), args=audit.mcp_args(p, config), cwd=str(p), required=True)
    argv = [str(f.codex), 'app-server']
    for k, v in overrides.items():
        argv += ['-c', f'mcp_servers.standalone.{k}={json.dumps(v)}']
    out['commands'].append(dict(argv=argv, cwd=str(p), uid=CLIENT))
    with tempfile.TemporaryFile() as err:
        process = route.invoke(argv, p, CLIENT, env=f.environment(CLIENT), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=err)
        lines = route.Lines(process)
        try:
            lines.rpc('initialize', {'clientInfo': {'name': 'ocbi-enrolled-rollback', 'version': '1'},
                                     'capabilities': {'experimentalApi': True}}, codex=True)
            lines.send({'method': 'initialized'})
            tid = lines.rpc('thread/start', {'cwd': str(p), 'ephemeral': True}, codex=True)['thread']['id']
            catalog = lines.rpc('mcpServerStatus/list', {'threadId': tid}, codex=True)['data']
            row, = [entry for entry in catalog if entry['tools']]
            assert row['name'] == 'standalone' and TOOLS <= set(row['tools']), catalog

            def call(tool, **kw):
                result = lines.rpc('mcpServer/tool/call', {'threadId': tid, 'server': 'standalone', 'tool': tool, 'arguments': kw}, codex=True)
                assert not result.get('isError'), result
                return repr(result)

            assert 'legacyBeacon.ts' in call('codebase_search', query='legacyBeacon')
            (p / 'rollbackWriteBeacon.ts').write_text('export const rollbackWriteBeacon = \"fresh standalone write\";\n')
            call('index_codebase')
            assert 'rollbackWriteBeacon.ts' in call('codebase_search', query='rollbackWriteBeacon')
            out['rpc'] = lines.responses
        finally:
            process.stdin.close()
            try:
                assert process.wait(timeout=10) == 0
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=3)
                err.seek(0)
                out['hostStderr'] = err.read().decode(errors='replace')
    assert schema(restored) == '9' and audit.logical_sqlite_digest(restored) != snapshot_digest
    assert snapshot_schema == '9'
    unchanged(audit, protected, original, snapshot, f.store, f.scratch)
    out['schema'] = 9
    out['unchanged'] = protected


def schema9_service(f, preferred):
    p = f.root / 'schema9-service'
    repo(p)
    (p / 'servedBeacon.ts').write_text('export function servedBeacon() { return "schema nine service evidence"; }\n')
    for name in ('extracted.pdf', 'upper.PDF', 'mixed.PdF'):
        (p / name).write_bytes(pdf('Schema nine service must not select PDF 584', name))
    store = f.root / 'schema9-store'
    private_directory(store, SVC)
    f.set_peers([CLIENT])
    f.launch(preferred, p, enrollment=None, store=store)
    try:
        with f.session(p, preferred) as call:
            assert_status(call('index_status'), 'missing')
            indexed = call('index_codebase')
            searched = call('codebase_search', {'query': 'Schema nine service must not select'})
    finally:
        f.stop()
        f.set_peers([])
    assert indexed['outcome'] == 'complete' and indexed['totalFiles'] == 1, indexed
    assert not any(row['filePath'].lower().endswith('.pdf') for row in searched['results']), searched
    assert schema(store) == '9'
    pdf_rows = sql(store, "SELECT file_path FROM chunks WHERE file_path LIKE '%.pdf'")
    assert pdf_rows == [], pdf_rows
    assert sql(store, "SELECT count(*) FROM chunks WHERE file_path LIKE '%servedBeacon.ts'")[0][0] > 0
    f.out['schema9Service'] = dict(totalFiles=indexed['totalFiles'], pdfChunks=pdf_rows)


def permission_fence(f, audit, released, bind_roots):
    assert schema(f.store) == '10' and not f.socket.exists()
    primary, alternate = bind_roots
    alias = alternate / f.store.name
    mount_rows = [line.split() for line in Path('/proc/self/mountinfo').read_text().splitlines()]
    views = []
    for mount, store in ((primary, f.store), (alternate, alias)):
        binding, = [row for row in mount_rows if row[4] == str(mount)]
        assert 'rw' in binding[5].split(',') and not store.is_symlink() and f.store.samefile(store)
        assert (store.stat().st_uid, store.stat().st_gid, store.stat().st_mode & 0o777) == (SVC, route.SOCKET_GROUP, 0o700)
        views.append(dict(path=str(store), mount=binding, device=store.stat().st_dev, inode=store.stat().st_ino,
                          backing={name: route.digest(store / name) for name in ('codebase.db', 'vectors', 'vectors.meta.json', 'inverted-index.json')}))
    assert views[0]['mount'][0] != views[1]['mount'][0] and views[0]['backing'] == views[1]['backing']
    f.out['provisionedViews'] = views
    positives = f.out['bindWritablePositives'] = []
    for uid in (CLIENT, OLD):
        writable = primary / f'writable-{uid}'
        private_directory(writable, uid)
        for mount in bind_roots:
            control = mount / writable.name / 'fixture-sidecar'
            audit.raw(f, positives, uid, f.a, control, 'create', 0)
            audit.raw(f, positives, uid, f.a, control, 'write-open', 0)
            control.unlink()
    before = audit.inventory(f.store, f.scratch)
    watches = [audit.Watch(f.store), audit.Watch(f.scratch)]
    rows = f.out['rawDenials'] = []
    try:
        before_calls = len(f.requests)
        for uid in (CLIENT, OLD):
            for directory in (f.store, alias):
                for name in ('codebase.db', 'vectors', 'vectors.meta.json', 'inverted-index.json'):
                    for op in ('read', 'write-open'):
                        audit.raw(f, rows, uid, f.a, directory / name, op, errno.EACCES)
                audit.raw(f, rows, uid, f.a, directory / 'probe-sidecar', 'create', errno.EACCES)
        assert len(f.requests) == before_calls
        for i, (package, row) in enumerate(released.items()):
            audit.exercise(f, row, Path(row['path']), package, '0.40.2', i, alias, before)
            assert len(row['rows']) == 9 and all(item['status'] == 'passed' for item in row['rows']), row['rows']
        unchanged(audit, before, f.store, f.scratch)
    finally:
        f.out['protectedMutationEvents'] = [watch.drain() for watch in watches]
        for watch in watches:
            os.close(watch.fd)
    assert not any(f.out['protectedMutationEvents']), f.out['protectedMutationEvents']


def pins(args, audit, module):
    result = dict(releasedHelper=dict(path=str(module), sha256=route.digest(module)), candidate={}, released={})
    for name, launch in [('open-codebase-index', args.preferred), ('opencode-codebase-index', args.compatibility)]:
        archive = args.candidate_archives / f'{name}-0.40.2.tgz'
        root = launch.resolve().parent.parent
        expected = args.preferred_sha256 if name.startswith('open-') else args.compatibility_sha256
        result['candidate'][name] = audit.check_artifact(root, archive, expected, 'candidate')
        archive = args.released_archives / f'{name}-0.40.2.tgz'
        metadata = json.loads(archive.with_suffix('.json').read_text())
        import base64
        sri = 'sha512-' + base64.b64encode(hashlib.sha512(archive.read_bytes()).digest()).decode()
        assert (metadata['name'], metadata['version'], metadata['dist']['integrity']) == (name, '0.40.2', sri)
        root = args.released_root / (name + '-0.40.2') / 'node_modules' / name
        row = audit.check_artifact(root, archive, route.digest(archive), 'released')
        result['released'][name] = {**row, 'integrity': sri}
    return result


def held_read(preferred, compat, parent, phase_hook, case, evidence):
    root = parent / case
    root.mkdir(mode=0o755)
    f = Enrolled(root, None, evidence)
    writer_root = root / 'writer'
    writer_root.mkdir(mode=0o755)
    writer = Enrolled(writer_root, None, dict(loaded=[]))
    writer.store = f.store
    evidence['writer'] = writer.out
    provider = f.setup_provider()
    writer.provider_config = f.provider_config
    public = 'Isolated service request unavailable or rejected.'
    query = 'heldRevisionBeacon'
    old, new = f.a / 'old.ts', f.a / 'new.ts'
    old.write_text(f'export const {query} = "old publication";\n')
    entered, release = threading.Event(), threading.Event()
    artifact = f.store / 'vectors'
    try:
        environment = dict(NODE_OPTIONS=f'--require={phase_hook}', OCBI_TEST_TERMINATE_PHASE='vector_written') if case == 'dirty' else None
        f.launch(preferred, f.a)
        with f.session(f.a, compat) as read:
            assert read('index_codebase')['outcome'] == 'complete'
            [[proof, fence]] = sql(f.store, 'SELECT proof, fence FROM enrolled_state')
            revision = json.loads(proof)['revision']
            assert fence is None
            assert {row['filePath'] for row in read('codebase_search', {'query': query})['results']} == {'old.ts'}
            f.provider_hold = (query, entered, release)
            with concurrent.futures.ThreadPoolExecutor(max_workers=1) as executor:
                pending = executor.submit(read, 'codebase_search', {'query': query}, failure=True)
                try:
                    assert entered.wait(8) and not pending.done()
                    if case == 'inconclusive':
                        artifact.chmod(0o644)
                    else:
                        writer.launch(compat, f.a, environment=environment)
                        old.unlink()
                        new.write_text(f'export const {query} = "new publication";\n')
                        with writer.session(f.a, preferred) as write:
                            result = write('index_codebase', failure=case == 'dirty')
                        if case == 'dirty':
                            assert writer.live.wait(5) == -9
                            assert any(event.get('phase') == 'vector_written' for event in writer.events())
                            writer.service_logs.append(dict(events=writer.events(), text=writer.active_log.read_text(),
                                                            sha256=route.digest(writer.active_log), exit=writer.live.returncode))
                            writer.live = None
                        else:
                            assert result['outcome'] == 'complete'
                finally:
                    release.set()
                assert pending.result(12) == public
            first, = [event for event in f.events() if event.get('event') == 'enrolled_publication_unavailable']
            assert first['revision'] == revision
            [[proof, fence]] = sql(f.store, 'SELECT proof, fence FROM enrolled_state')
            if case == 'dirty':
                assert first['reason'] == 'dirty_publication' and first['attempt'] == json.loads(fence)['epoch']
                assert revision == json.loads(proof)['revision'] and json.loads(fence)['dirty']
                assert not first['action'].startswith('Retry the read')
                assert read('index_status', failure=True) == public
            elif case == 'inconclusive':
                assert first['reason'] == 'unverified_publication_during_read' and 'no verified promotion' in first['action']
                assert fence is None and json.loads(proof)['revision'] == revision
                artifact.chmod(0o600)
            else:
                assert first['reason'] == 'publication_changed_during_read' and first['action'].startswith('Retry the read')
                assert fence is None and json.loads(proof)['revision'] != revision
            if case != 'dirty':
                assert_status(read('index_status'), 'ready')
                expected = 'old.ts' if case == 'inconclusive' else 'new.ts'
                fresh = read('codebase_search', {'query': query})['results']
                assert {row['filePath'] for row in fresh} == {expected}
                evidence['fresh'] = fresh
            evidence.update(diagnostic=first, wireError=public, finalRevision=json.loads(proof)['revision'], finalFence=fence)
    finally:
        release.set()
        if case == 'inconclusive' and artifact.is_file():
            artifact.chmod(0o600)
        for fixture in (f, writer):
            fixture.stop()
            fixture.out.update(commands=fixture.commands, serviceLogs=fixture.service_logs, relayLogs=fixture.relay_logs)
        provider.shutdown()
        provider.server_close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('preferred', 'compatibility', 'codex', 'receipt'):
        parser.add_argument(arg, type=Path)
    for arg in ('candidate-archives', 'released-root', 'released-archives', 'released-helper'):
        parser.add_argument('--' + arg, required=True, type=Path)
    for arg in ('preferred-sha256', 'compatibility-sha256', 'released-helper-sha256'):
        parser.add_argument('--' + arg, required=True)
    parser.add_argument('--bind-views', required=True, nargs=2, type=Path)
    parser.add_argument('--phase-hook', type=Path, required=True)
    args = parser.parse_args()
    assert Path('/.dockerenv').exists() and platform.machine() == 'x86_64' and os.getuid() == 0
    assert len(Path('/proc/net/route').read_text().splitlines()) == 1
    assert not args.receipt.exists()
    a, b = socket.socketpair()
    with a, b:
        assert struct.unpack('3i', a.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)) == (os.getpid(), 0, os.getgid())
    out = dict(os=Path('/etc/os-release').read_text(), kernel=platform.uname()._asdict(), glibc=os.confstr('CS_GNU_LIBC_VERSION'),
               harness={str(p): route.digest(p) for p in (Path(__file__), Path(route.__file__))}, loaded=[], rejections=[],
               binaries={str(p): route.digest(p) for p in (args.preferred, args.compatibility, args.codex, Path(shutil.which('node')))})
    helper = args.released_helper.resolve(strict=True)
    assert route.digest(helper) == args.released_helper_sha256
    spec = importlib.util.spec_from_file_location('released_writer_controls', helper)
    audit = importlib.util.module_from_spec(spec)
    assert Path(spec.origin).resolve() == helper
    spec.loader.exec_module(audit)
    assert Path(audit.__file__).resolve() == helper
    out.update(pins(args, audit, helper))
    assert out['binaries'][str(args.codex)] == '3ad531ae35b6619a9a6545d8d337aefb6efe9a63c7595da813a2c1e837944c1f'
    with tempfile.TemporaryDirectory(prefix='ocbi-584-', dir='/') as root:
        os.chmod(root, 0o755)
        f = Enrolled(Path(root), args.codex, out, store=args.bind_views[0] / 'enrolled')
        provider = f.setup_provider()
        try:
            seed = standalone_seed(f, audit, args.preferred.resolve().parent.parent.parent / '.bin' / 'ocbi')
            selection(f, args.preferred, args.compatibility)
            denied_before = len(f.requests), route.snapshot(f.store, f.scratch), len([x for x in f.events() if x['event'] == 'dispatch'])
            with f.session(f.a, args.preferred) as wrong_project:
                assert wrong_project('index_status', failure=True)
            with f.session(f.b, args.preferred, uid=OLD) as wrong_peer:
                assert wrong_peer('index_status', failure=True)
            assert (len(f.requests), route.snapshot(f.store, f.scratch), len([x for x in f.events() if x['event'] == 'dispatch'])) == denied_before
            f.set_peers([])
            with f.session(f.b, args.preferred) as call:
                assert isinstance(call('index_status', failure=True), str)
            f.stop()
            schema9_service(f, args.preferred)
            variants_root = f.root / 'contract-and-pdf-variants'
            variants_root.mkdir(mode=0o755)
            variants = Enrolled(variants_root, args.codex, dict(loaded=[]))
            variants.provider_config = f.provider_config
            variants.requests = f.requests
            contract_and_pdf_variants(variants, args.preferred, args.compatibility)
            out['contractAndPdfVariants'] = dict(**variants.out, commands=variants.commands,
                                                serviceLogs=variants.service_logs, relayLogs=variants.relay_logs)
            unavailable = f.root / 'partial-enrollment'
            private_directory(unavailable, SVC)
            backing = unavailable / 'vectors'
            backing.write_bytes(b'partial fixture')
            os.chown(backing, SVC, route.SOCKET_GROUP)
            backing.chmod(0o600)
            partial_before = audit.inventory(unavailable, f.scratch)
            f.launch(args.preferred, f.a, store=unavailable, reject=True)
            unchanged(audit, partial_before, unavailable, f.scratch)
            enrolled_before = audit.inventory(f.store, f.scratch)
            f.launch(args.preferred, f.a, enrollment=2, reject=True)
            assert not f.socket.exists()
            unchanged(audit, enrolled_before, f.store, f.scratch)
            permission_fence(f, audit, out['released'], args.bind_views)
            rollback(f, audit, args.preferred, seed)
            out['heldReads'] = {}
            for case in ('verified', 'dirty', 'inconclusive'):
                evidence = out['heldReads'][case] = dict(loaded=[])
                held_read(args.preferred, args.compatibility, f.root, args.phase_hook, case, evidence)
            out['result'] = 'passed'
        except BaseException as error:
            out.update(result='failed', failure=repr(error))
            raise
        finally:
            try:
                f.stop()
            finally:
                provider.shutdown()
                provider.server_close()
                out.update(commands=f.commands, providerRequests=f.requests, serviceLogs=f.service_logs, relayLogs=f.relay_logs)
                fd = os.open(args.receipt, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                with io.open(fd, 'w') as stream:
                    json.dump(out, stream, indent=2)


if __name__ == '__main__':
    main()
