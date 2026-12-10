import path from 'path';

// 比较两个本机路径是否指同一处。Windows 上 Git 输出正斜杠（C:/a/b），Node 的 realpath 给反斜杠，
// 盘符和目录的大小写也可能不同，直接用 === 或 startsWith 会永远对不上；这里先规范化分隔符和 . / ..，
// Windows 再统一成小写。macOS、Linux 保持原样比较（realpath 已经给出真实路径，不在这里折叠大小写）。
export function pathKey(value: string, platform: NodeJS.Platform = process.platform): string {
    if (platform === 'win32') return path.win32.resolve(value).toLowerCase();
    return path.posix.resolve(value);
}
export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
    return pathKey(a, platform) === pathKey(b, platform);
}
// child 是否在 parent 之下（不含 parent 本身）。
export function isInside(child: string, parent: string, platform: NodeJS.Platform = process.platform): boolean {
    const sep = platform === 'win32' ? '\\' : '/', base = pathKey(parent, platform);
    return pathKey(child, platform).startsWith(base.endsWith(sep) ? base : base + sep);
}
