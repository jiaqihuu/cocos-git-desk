export interface ClientOptions { clients?: string[]; python?: string; backupRoot?: string }
export interface ClientResult { written: string[]; skills: string[]; snippets: { codex: string; claudeCode: string } }
export function openBrowser(project: string, options?: { url?: string | null; projectId?: string }): Promise<string>;
export function configureClients(project: string, options?: ClientOptions): ClientResult;
export function clientsConfigured(project: string, options?: ClientOptions): boolean;
export function setPreviewUrl(project: string, value: string): string;
export function launchExternal(project: string, profile?: string): Promise<{ profile: string; port: number; alreadyRunning: boolean; launchedByGitDesk: boolean; launchError?: string; targets: import('./external.cjs').ExternalTarget[]; note: string }>;
export function waitForPreview(options: {port: number; url: string}, readTargets?: (port: number) => Promise<unknown>, timing?: { timeoutMs?: number; intervalMs?: number; now?: () => number; pause?: (ms: number) => Promise<void> }): Promise<void>;
