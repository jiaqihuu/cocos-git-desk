// Git 子进程的环境：Creator 可能是从别的检出目录的终端里启动的，带着指向那里的 GIT_* 变量；
// 调试用的 GIT_TRACE*／GIT_CURL_VERBOSE 会把命令和 HTTP 头（含 Authorization）打到 stderr，进任务日志。
// 带 HTTP 头或协议包的几种一律去掉；其余 GIT_TRACE* 只有写到绝对路径的文件时保留（开发者自己要的排查日志，不进任务日志）。
const LOCATION_KEYS = ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_GRAFT_FILE', 'GIT_SHALLOW_FILE'];
const TRACE_KEYS = ['GIT_CURL_VERBOSE', 'GIT_SSH_VERBOSE', 'GIT_REDACT_COOKIES', 'GIT_TRACE_CURL', 'GIT_TRACE_CURL_NO_DATA', 'GIT_TRACE_PACKET', 'GIT_TRACE_PACKFILE', 'GIT_TRACE_REDACT'];
const toFile = (value: string | undefined) => !!value && (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value));

export function gitEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const environment = { ...source };
    for (const key of Object.keys(environment)) {
        const name = process.platform === 'win32' ? key.toUpperCase() : key;
        if (LOCATION_KEYS.includes(name) || TRACE_KEYS.includes(name) || (name.startsWith('GIT_TRACE') && !toFile(environment[key]))) delete environment[key];
    }
    return environment;
}

// 日志和错误里的凭据打码：任意协议 URL 里的用户名和密码、查询串里的令牌、HTTP 认证头。
export function redactSecrets(text: string): string {
    return text
        .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@')
        .replace(/([?&](?:token|access_token|private_token|password|passwd|key|sig|signature)=)[^\s&#]+/gi, '$1***')
        .replace(/((?:proxy-)?authorization:\s*)(?:(basic|bearer|token|negotiate|digest)\s+)?[^\r\n]+/gi, (_match, head: string, scheme?: string) => head + (scheme ? scheme + ' ' : '') + '***')
        .replace(/((?:private-token|x-api-key|cookie|set-cookie):\s*)[^\r\n]+/gi, '$1***');
}
