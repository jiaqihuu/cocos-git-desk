// AI 请求的人工确认用原生对话框：macOS 的对话框不能滚动，正文过长时按钮会被挤出屏幕而无法确认。
// 这里按估算的显示行数给正文设上限，超出部分截断并说明，保证按钮始终可见。

/** 正文最多占用的显示行数；按 13 寸笔记本默认分辨率留出标题和按钮的空间。 */
export const CONFIRM_DETAIL_MAX_ROWS = 26;
/** 一行可容纳的宽度单位：ASCII 记 1，中文等全角字符记 2。 */
export const CONFIRM_DETAIL_ROW_WIDTH = 64;
const MAX_PATHS = 5;
const MAX_WARNINGS = 4;

export interface ConfirmDetailInput {
    description: string;
    paths: readonly string[];
    warnings: readonly string[];
}

function charWidth(char: string): number {
    const code = char.codePointAt(0) ?? 0;
    return code > 0x2e7f ? 2 : 1;
}

/** 估算一行文本折行后占用的显示行数，空行也占一行。 */
export function displayRows(line: string, rowWidth = CONFIRM_DETAIL_ROW_WIDTH): number {
    let width = 0;
    for (const char of line) width += charWidth(char);
    return Math.max(1, Math.ceil(width / rowWidth));
}

/** 在宽度预算内截断单行，结尾加省略号。 */
function clipLine(line: string, budget: number): string {
    let width = 0;
    let result = '';
    for (const char of line) {
        const next = charWidth(char);
        if (width + next > budget - 1) return result + '…';
        width += next;
        result += char;
    }
    return result;
}

// 会改写或删掉内容的注意事项排在前面：条数和行数受限时先保住它们（例如 fork 重置的“覆盖独有提交、清理未跟踪文件”）。
const DESTRUCTIVE = /覆盖|清理|删除|丢弃|强制|独有提交|不可恢复/;
/** 单条注意事项最多占用的显示行数，超出截断，避免一条长说明挤掉其他内容。 */
const WARNING_ROWS = 3;

function rowsOf(lines: readonly string[]): number {
    return lines.reduce((sum, line) => sum + displayRows(line), 0);
}

/** 按行数预算保留开头的行；最后一行放不下时截断。返回保留的行和完整省略的行数。 */
function fit(lines: readonly string[], budget: number): { kept: string[]; omitted: number } {
    const kept: string[] = [];
    let used = 0;
    for (const line of lines) {
        const rows = displayRows(line);
        if (used + rows <= budget) {
            kept.push(line);
            used += rows;
            continue;
        }
        const remaining = budget - used;
        if (remaining > 0) kept.push(clipLine(line, remaining * CONFIRM_DETAIL_ROW_WIDTH));
        break;
    }
    while (kept.length && kept[kept.length - 1] === '') kept.pop();
    const omitted = lines.slice(kept.length).filter(line => line !== '').length;
    return { kept, omitted };
}

/**
 * 生成确认框正文：计划说明在前，再列注意事项和涉及文件，结尾固定说明由人确认。
 * 超出行数上限时先保住注意事项（会覆盖、删除内容的排最前），再按剩余行数截断计划说明和文件列表，
 * 并提示被省略的内容；结尾说明始终保留。
 */
export function buildConfirmDetail(input: ConfirmDetailInput, maxRows = CONFIRM_DETAIL_MAX_ROWS): string {
    const description = input.description.split('\n');
    const ranked = [...input.warnings.filter(line => DESTRUCTIVE.test(line)), ...input.warnings.filter(line => !DESTRUCTIVE.test(line))];
    const warnings: string[] = [];
    if (ranked.length) {
        warnings.push('', '注意：', ...ranked.slice(0, MAX_WARNINGS).map(line => '· ' + line));
        if (ranked.length > MAX_WARNINGS) warnings.push(`· …另有 ${ranked.length - MAX_WARNINGS} 条`);
    }
    const paths: string[] = [];
    if (input.paths.length) {
        paths.push('', '涉及：', ...input.paths.slice(0, MAX_PATHS));
        if (input.paths.length > MAX_PATHS) paths.push(`…共 ${input.paths.length} 项`);
    }
    const footer = ['', '这一步由 AI 发起，只有你点“确认执行”才会做。'];
    const footerRows = rowsOf(footer);
    if (rowsOf(description) + rowsOf(warnings) + rowsOf(paths) + footerRows <= maxRows) return [...description, ...warnings, ...paths, ...footer].join('\n');

    // 注意事项每条限 WARNING_ROWS 行；省略说明连同前面的空行按两行计。
    const shownWarnings = warnings.map(line => line.startsWith('· ') && displayRows(line) > WARNING_ROWS ? clipLine(line, WARNING_ROWS * CONFIRM_DETAIL_ROW_WIDTH) : line);
    const omittedNote = (count: number): string => `…其余 ${count} 行已省略，完整计划见 AI 会话中的预览。`;
    let budget = Math.max(1, maxRows - footerRows - rowsOf(shownWarnings) - 2);
    const shownDescription = fit(description, budget);
    budget -= rowsOf(shownDescription.kept);
    // 文件列表至少要放下空行、标题和一项，否则整段省略。
    const shownPaths = budget >= 3 ? fit(paths, budget) : { kept: [], omitted: paths.filter(line => line !== '').length };
    const omitted = shownDescription.omitted + shownPaths.omitted;
    return [...shownDescription.kept, ...shownWarnings, ...shownPaths.kept, ...(omitted ? ['', omittedNote(omitted)] : []), ...footer].join('\n');
}
