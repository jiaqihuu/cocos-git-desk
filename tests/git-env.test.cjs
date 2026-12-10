const test = require('node:test'), assert = require('node:assert/strict');
const { gitEnvironment, redactSecrets } = require('../dist/git-env');

test('Git child processes drop location and trace variables that could leak credentials', () => {
    const env = gitEnvironment({ PATH: '/bin', HOME: '/h', GIT_DIR: '/other/.git', GIT_TRACE: '1', GIT_TRACE_CURL: '1', GIT_TRACE_PACKET: '2',
        GIT_CURL_VERBOSE: '1', GIT_SSH_VERBOSE: '1', GIT_CONFIG_GLOBAL: '/tmp/cfg', GIT_SSH_COMMAND: 'ssh -i key' });
    assert.deepEqual(Object.keys(env).sort(), ['GIT_CONFIG_GLOBAL', 'GIT_SSH_COMMAND', 'HOME', 'PATH']);
    // 写到文件的普通命令跟踪保留（排查用，不进任务日志）；带 HTTP 头的跟踪写到文件也去掉。
    const file = gitEnvironment({ GIT_TRACE: '/tmp/trace.log', GIT_TRACE_PERFORMANCE: 'C:\\t\\perf.log', GIT_TRACE_CURL: '/tmp/curl.log', GIT_TRACE_SETUP: '2' });
    assert.deepEqual(Object.keys(file).sort(), ['GIT_TRACE', 'GIT_TRACE_PERFORMANCE']);
});

test('credentials are masked in URLs, query strings and HTTP headers', () => {
    const text = [
        'fatal: https://alice:s3cret@gitlab.example/x.git',
        'ssh://bob:pw@host:22/repo',
        'GET /api?private_token=abc123&page=2',
        '=> Send header: Authorization: Basic YWxpY2U6czNjcmV0',
        '=> Send header: authorization: Bearer eyJhbGciOi',
        'Private-Token: glpat-xyz',
    ].join('\n');
    const masked = redactSecrets(text);
    for (const secret of ['s3cret', 'alice', ':pw@', 'abc123', 'YWxpY2U6czNjcmV0', 'eyJhbGciOi', 'glpat-xyz']) assert.ok(!masked.includes(secret), secret + ' 没有打码：' + masked);
    assert.match(masked, /Authorization: Basic \*\*\*/);
    assert.match(masked, /page=2/);
    assert.match(masked, /gitlab\.example\/x\.git/);
});
