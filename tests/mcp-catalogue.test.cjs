const test = require('node:test'), assert = require('node:assert/strict');
const path = require('node:path'), os = require('node:os'), fs = require('node:fs');
const { createHash } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const { toolCatalogue, defaultConfig } = require('../dist/config');
const { loadedIdentity, reads } = require('../dist/mcp-bridge');
const { buildOperationSchema } = require('../scripts/generate-operation-schema.cjs');

const root = path.resolve(__dirname, '..');
const script = path.join(root, 'scripts/git-desk-mcp.py');
const core = require('../static/mcp-tools.core.json');
const python = spawnSync('python3', ['--version']).status === 0;
const pythonTest = (name, fn) => test(name, { skip: !python && 'Python 3 is required', timeout: 30000 }, fn);
function fixture(t) {
    const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gd-catalogue-')));
    t.after(() => fs.rmSync(project, { recursive: true, force: true }));
    return project;
}
function cli(project, args) {
    return spawnSync('python3', ['-B', script, '--project', project, ...args], {
        encoding: 'utf8', timeout: 15000, env: { ...process.env, GIT_DESK_TOOLSETS: 'common' }
    });
}
async function session(t, project, groups, entry = script) {
    const child = spawn('python3', ['-B', entry, '--project', project], {
        stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, GIT_DESK_TOOLSETS: groups }
    });
    t.after(() => child.kill());
    const reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 0;
    const send = msg => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    const notifications = [];
    const request = async (method, params = {}) => {
        send({ id: ++id, method, params });
        for (;;) {
            const line = await reader.next();
            assert.ok(!line.done, 'adapter exited without a reply');
            const payload = JSON.parse(line.value);
            if (!('id' in payload)) { notifications.push(payload.method); continue; }
            assert.equal(payload.id, id);
            return payload;
        }
    };
    const init = (await request('initialize', { protocolVersion: '2025-11-25' })).result;
    send({ method: 'notifications/initialized' });
    const list = async () => {
        const tools = [], cursors = new Set();
        let cursor;
        do {
            const { result } = await request('tools/list', { cursor });
            assert.ok(result.tools.length);
            tools.push(...result.tools);
            cursor = result.nextCursor;
            if (cursor) {
                assert.ok(!cursors.has(cursor), 'pagination must advance');
                cursors.add(cursor);
            }
        } while (cursor);
        return { tools, cursors };
    };
    return { init, request, list, notifications };
}

test('operation branches and read operations match their TypeScript definitions', () => {
    const operation = core.find(t => t.name === 'git_desk_prepare').inputSchema.properties.operation;
    assert.deepEqual(operation, buildOperationSchema());
    assert.deepEqual(operation.oneOf.map(branch => branch.properties.action.const), operation.properties.action.enum);
    assert.deepEqual([...core.find(t => t.name === 'git_desk_query').inputSchema.properties.op.enum].sort(), [...reads].sort());
    for (const tool of toolCatalogue()) {
        assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean', tool.name);
        assert.equal(tool.inputSchema.type, 'object', tool.name);
    }
});

pythonTest('all tools paginate and stale cursors fail after a configuration change', async t => {
    const project = fixture(t);
    const { list, init, request, notifications } = await session(t, project, 'all');
    assert.equal(init.capabilities.tools.listChanged, true);
    const { tools, cursors } = await list();
    assert.ok(cursors.size > 0);
    assert.deepEqual(tools.map(t => t.name), toolCatalogue(defaultConfig()).map(t => t.name));
    assert.ok(tools.every(tool => !('timeoutClass' in tool)));
    fs.writeFileSync(path.join(project, 'git-desk.config.json'), JSON.stringify({ i18n: { keyPattern: 'txt_[a-z]+' } }));
    const invalid = await request('tools/list', { cursor: [...cursors][0] });
    assert.equal(invalid.error.code, -32602);
    assert.deepEqual(notifications, ['notifications/tools/list_changed']);
    assert.deepEqual((await list()).tools.map(t => t.name), toolCatalogue().map(t => t.name));
    const report = (await request('tools/call', { name: 'creator_environment_diagnose', arguments: { includeGit: false } })).result.structuredContent.data;
    assert.equal(report.session.visibleToolCount, toolCatalogue().length);
    assert.equal(report.session.adapterMatchesDisk, true);
    assert.equal(report.adapter.catalogueSha256, (await loadedIdentity(root, project)).catalogueSha256);
    assert.equal(report.git.omitted, true);
    assert.equal(report.runtime.available, false);
    assert.equal(report.partial, true);
    assert.equal(report.taskReview.policy.mode, 'strict');
    assert.equal(report.taskReview.policy.required, true);
});

pythonTest('default tools block hidden writes and advanced actions even when called by name', async t => {
    const project = fixture(t);
    const { list, request } = await session(t, project, '');
    const { tools } = await list();
    assert.ok(!tools.some(t => t.name === 'creator_asset_delete'));
    const operation = tools.find(t => t.name === 'git_desk_prepare').inputSchema.properties.operation;
    assert.ok(operation.properties.action.enum.includes('syncPush'));
    assert.ok(!operation.properties.action.enum.includes('deleteBranch'));
    for (const params of [
        { name: 'creator_asset_delete' },
        { name: 'git_desk_prepare', arguments: { operation: { action: 'deleteBranch' } } }
    ]) {
        const { structuredContent: result } = (await request('tools/call', params)).result;
        assert.equal(result.code, 'TOOLSET_DISABLED');
        assert.equal(result.mayHaveSideEffects, false);
    }
    const branch = cli(project, ['schema', 'git_desk_prepare', '--action', 'deleteBranch']);
    assert.equal(branch.status, 0, branch.stderr);
    assert.equal(JSON.parse(branch.stdout).properties.action.const, 'deleteBranch');
    for (const name of ['creator_asset_write', 'git_desk_prepare', 'git_desk_execute', 'browser_debug_click']) {
        const denied = cli(project, ['call', name, '{}']);
        assert.equal(denied.status, 2);
        assert.match(denied.stderr, /Read-only CLI/);
        assert.equal(denied.stdout, '');
    }
});

pythonTest('the Creator 2.4 adapter uses its packages connection and only the Git catalogue', async t => {
    const project = fixture(t);
    const pkg = path.join(project, 'packages/cocos-git-desk');
    for (const dir of ['scripts', 'static']) fs.mkdirSync(path.join(pkg, dir), { recursive: true });
    const entry = path.join(pkg, 'scripts/git-desk-mcp.py');
    fs.copyFileSync(script, entry);
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ editor: '>=2.4.15 <3.0.0', version: '1.2.3', panel: {} }));
    fs.writeFileSync(path.join(pkg, 'static/mcp-tools.core.json'), JSON.stringify(core));
    const { init, list, request } = await session(t, project, 'all', entry);
    assert.equal(init.serverInfo.version, '1.2.3');
    assert.doesNotMatch(init.instructions, /creator_environment_diagnose|runtime_inspector/);
    assert.deepEqual((await list()).tools.map(t => t.name), core.filter(t => t.name.startsWith('git_desk_')).map(t => t.name));
    const offline = (await request('tools/call', { name: 'git_desk_query', arguments: { op: 'status' } })).result.structuredContent;
    assert.equal(offline.code, 'CREATOR_UNAVAILABLE');
    assert.match(offline.error, /packages[\\/]cocos-git-desk[\\/]\.cache/);
});

pythonTest('native receipts verify local artifacts and never infer missing evidence', t => {
    const project = fixture(t);
    const inspect = (args = {}) => cli(project, ['call', 'git_desk_build_provenance', JSON.stringify({ packageDir: '.', verifyArtifacts: true, ...args })]);
    assert.equal(JSON.parse(inspect().stdout).data.status, 'unknown');
    const apk = Buffer.from('test artifact');
    const snapshot = { complete: true, repositories: [{ path: '.', head: 'a'.repeat(40), dirty: 'clean' }] };
    const manifest = {
        schemaVersion: 1, kind: 'native-build', platform: 'android', versionName: '1.0.0', buildId: 'id', buildCodeNum: 1,
        sourceStatus: 'observedClean', flowMode: 'full', before: snapshot, after: snapshot,
        artifacts: [{ fileName: 'test.apk', artifactType: 'apk', size: apk.length, sha256: createHash('sha256').update(apk).digest('hex') }]
    };
    fs.writeFileSync(path.join(project, 'test.apk'), apk);
    fs.writeFileSync(path.join(project, 'native-build-provenance.json'), JSON.stringify(manifest));
    const report = JSON.parse(inspect().stdout).data;
    assert.equal(report.status, 'recorded');
    assert.equal(report.artifacts.status, 'matched');
    assert.equal(report.coverage.compiledFixPresence, 'notProven');
    fs.writeFileSync(path.join(project, 'test.apk'), 'bad');
    assert.equal(JSON.parse(inspect().stdout).data.status, 'mismatch');
    assert.equal(inspect({ repo: '../outside', fixCommit: 'a'.repeat(40) }).status, 2);
});

pythonTest('live diagnostics identify an adapter updated on disk and preserve the effective review policy', async t => {
    const project = fixture(t);
    const pkg = path.join(project, 'extensions/cocos-git-desk');
    for (const dir of ['scripts', 'static', '.cache']) fs.mkdirSync(path.join(pkg, dir), { recursive: true });
    const entry = path.join(pkg, 'scripts/git-desk-mcp.py');
    fs.copyFileSync(script, entry);
    for (const name of ['package.json', 'static/mcp-tools.core.json', 'static/mcp-tools.inspector.json', 'static/mcp-tools.bridge.json']) {
        fs.copyFileSync(path.join(root, name), path.join(pkg, name));
    }
    fs.writeFileSync(path.join(project, 'package.json'), '{}');
    const { request } = await session(t, project, 'inspect', entry);
    const diagnose = async () => (await request('tools/call', {
        name: 'creator_environment_diagnose', arguments: { includeGit: false }
    })).result.structuredContent.data;
    const first = await diagnose();
    assert.equal(first.session.adapterMatchesDisk, true);
    assert.deepEqual(first.session.toolsets, ['inspect']);
    assert.equal(first.taskReview.policy.mode, 'strict');
    fs.appendFileSync(entry, '\n# simulated update\n');
    const settings = path.join(pkg, '.cache/agent-settings.json');
    fs.writeFileSync(settings, JSON.stringify({ requireHumanReview: false }));
    const updated = await diagnose();
    assert.equal(updated.session.adapterMatchesDisk, false);
    assert.equal(updated.session.loadedAdapterSha256, first.session.loadedAdapterSha256);
    assert.equal(updated.taskReview.policy.mode, 'tiered');
    assert.ok(updated.issues.some(item => item.kind === 'adapter_changed_since_startup'));
    fs.writeFileSync(settings, JSON.stringify({ reviewPolicy: 'warn', requireHumanReview: true }));
    assert.equal((await diagnose()).taskReview.policy.mode, 'warn');
});
