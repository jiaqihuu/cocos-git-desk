// 面板会话号的位置和参数名，主进程和面板共用。文件在扩展目录的 .cache 下，相对 dist/ 解析。
export const PANEL_SESSION_FILE = '.cache/panel-session';
export const PANEL_SESSION_KEY = 'gitDeskPanelSession';
// 只有这些面板专用操作要带会话号；details 等查询和 Agent 文档里的公开接口不受影响。
export const PANEL_ONLY_MESSAGES: readonly string[] = ['prepare', 'execute', 'prepare-editor', 'scope-review-decision', 'open-file-folder', 'delete-files'];
