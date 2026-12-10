export interface ExternalPreviewStatus { present: boolean; connected: boolean; targetId: string | null; generation: number }
export class ExternalPreview {
    options: { url: string; root: string; id: string; port: number; profile: string; profileName: string };
    profileName: string;
    rawTargetId: string;
    onEvent(listener: (method: string, params: Record<string, unknown>) => void): () => void;
    status(): ExternalPreviewStatus;
    describe(): Record<string, unknown> & ExternalPreviewStatus;
    command(method: string, params?: Record<string, unknown>): Promise<any>;
    evaluate(expression: string, options?: { awaitPromise?: boolean }): Promise<unknown>;
    screenshot(): Promise<Buffer>;
    screenshotRegion(space: import('../src/preview-debug').ScreenshotSpace, padding: number): Promise<import('../src/preview-debug').ScreenshotRegion>;
    inspectorCall(method: string, args: unknown[]): Promise<unknown>;
    reload(options?: { timeoutMs?: number; clearHttpCache?: boolean }): Promise<Record<string, unknown>>;
    close(): void;
}
export interface ExternalTarget { targetId: string; type: string; url: string; eligible: boolean }
// nativeImage 用于节点截图从同一张整屏图裁切；在 Creator 主进程里传 require('electron').nativeImage。
export interface ExternalNativeImage { createFromBuffer(buffer: Buffer, options?: { scaleFactor?: number }): { isEmpty(): boolean; getSize(): { width: number; height: number }; crop(rect: { x: number; y: number; width: number; height: number }): { toPNG(): Buffer } } }
export function attachExternal(project: string, profile: string, targetId: string, deps?: { logger?: Pick<Console, 'log' | 'debug' | 'warn' | 'error' | 'info'>; nativeImage?: ExternalNativeImage }): Promise<ExternalPreview>;
export function listTargets(options: { port: number; url: string }, read?: (port: number) => Promise<unknown>, launched?: boolean): Promise<ExternalTarget[] | null>;
export function verifyLaunch(options: unknown): unknown;
export function describeProfile(project: string, profile: string): Promise<{ profile: string; port: number; previewUrl: string; launchedByGitDesk: boolean; launch: { pid: number; launchedAt: string } | null; launchError: string | null; reachable: boolean; targets: ExternalTarget[] }>;
/** Same origin and path as the project preview URL; query strings and #hash added by the engine are ignored. */
export function previewUrlMatches(value: string, expected: string): boolean;
