import { catalogueNames } from './config';
import { readFileSync, statSync } from 'fs';
import path from 'path';
import { createHash } from 'crypto';

export const versionedModules = ['scene-tools', 'prefab-diff'] as const;
type ModuleName = typeof versionedModules[number];
export type LoadedRevisions = Partial<Record<ModuleName, string | undefined>>;
interface DiskBuild { sha256: string; stampValid: boolean; }
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const footer = (sha256: string) => Buffer.from(`\nexports.gitDeskModuleRevision = require("./environment-diagnostics").verifyModuleBuild?.(__filename, "${sha256}");\n`);
const footerSize = footer('0'.repeat(64)).length;

// 构建把正文摘要写在文件末尾；先移除标记，避免摘要引用自身。
function splitBuild(bytes: Buffer) {
    const tail = bytes.subarray(-footerSize);
    const hash = tail.toString('utf8').match(/"([a-f0-9]{64})"\);\n$/)?.[1];
    const stamp = hash && tail.equals(footer(hash)) ? hash : undefined;
    const body = stamp ? bytes.subarray(0, -footerSize) : bytes;
    return { body, sha256: digest(body), stamp };
}

export function stampModuleBuild(bytes: Buffer): Buffer {
    const { body, sha256 } = splitBuild(bytes);
    return Buffer.concat([body, footer(sha256)]);
}

// 模块执行时核对一次。如果未重新构建就修改了 JS，旧标记不能代表正在执行的代码。
export function verifyModuleBuild(file: string, embedded: string): string | undefined {
    try {
        const { sha256, stamp } = splitBuild(readFileSync(file));
        return embedded === sha256 && embedded === stamp ? embedded : undefined;
    } catch { return undefined; }
}

export interface ExtensionIdentity {
    observedAt: string;
    version: string | null;
    toolCount: number | null;
    files: Record<string, string | null>;
    missing: string[];
    moduleBuilds: Partial<Record<ModuleName, DiskBuild>>;
}
const identityFiles = ['package.json', 'scripts/git-desk-mcp.py', ...catalogueNames.map(name => 'static/mcp-tools.' + name + '.json'),
    'dist/main.js', 'dist/creator-tools.js', 'dist/environment-diagnostics.js', 'dist/asset-trace.js',
    'dist/preview-debug.js', 'dist/preview-evidence.js', 'dist/preview-capture.js',
    ...versionedModules.map(name => `dist/${name}.js`)];

export function extensionIdentity(directory: string): ExtensionIdentity {
    const result: ExtensionIdentity = { observedAt: new Date().toISOString(), version: null, toolCount: null, files: {}, missing: [], moduleBuilds: {} };
    for (const name of identityFiles) {
        try {
            const file = path.join(directory, name);
            if (!statSync(file).isFile() || statSync(file).size > 4 * 1024 * 1024) throw Error('unsupported file');
            const bytes = readFileSync(file);
            result.files[name] = digest(bytes);
            const moduleName = versionedModules.find(module => name === `dist/${module}.js`);
            if (moduleName) {
                const { sha256, stamp } = splitBuild(bytes);
                result.moduleBuilds[moduleName] = { sha256, stampValid: sha256 === stamp };
            }
            if (name === 'package.json') {
                const value: unknown = JSON.parse(bytes.toString('utf8'));
                if (value && typeof value === 'object' && 'version' in value && typeof value.version === 'string') result.version = value.version;
            }
            if (name.startsWith('static/mcp-tools.')) {
                const value: unknown = JSON.parse(bytes.toString('utf8'));
                if (Array.isArray(value)) result.toolCount = (result.toolCount ?? 0) + value.length;
            }
        } catch { result.files[name] = null; result.missing.push(name); }
    }
    return result;
}

export function compareExtensionIdentity(loaded: ExtensionIdentity, disk: ExtensionIdentity, revisions: LoadedRevisions = {}): Record<string, unknown> {
    const names = [...new Set([...Object.keys(loaded.files), ...Object.keys(disk.files)])];
    return {
        observedAtLoad: loaded, onDisk: disk,
        changedSinceLoad: names.filter(name => loaded.files[name] !== disk.files[name]),
        moduleRevisions: Object.fromEntries(versionedModules.map(name => {
            const loadedSha256 = revisions[name] ?? null;
            const build = disk.moduleBuilds[name];
            const status = !loadedSha256 || !build ? 'unknown' : build.stampValid && loadedSha256 === build.sha256 ? 'match' : 'mismatch';
            return [name, { loadedSha256, diskSha256: build?.sha256 ?? null, diskStampValid: build?.stampValid ?? null, status }];
        })),
        compiledFreshness: 'unknown',
        coverage: 'moduleRevisions 核对 Creator 工具实际引用的两个模块与磁盘 JS 正文；files 是完整文件摘要。源码与产物对应关系及运行资源另行核对。',
    };
}
