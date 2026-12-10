const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildConfirmDetail, displayRows, CONFIRM_DETAIL_MAX_ROWS } = require('../dist/confirm-dialog');

const FOOTER = '这一步由 AI 发起，只有你点“确认执行”才会做。';
const rowsOf = text => text.split('\n').reduce((sum, line) => sum + displayRows(line), 0);

test('短正文原样保留注意事项、涉及文件和结尾说明', () => {
    const detail = buildConfirmDetail({ description: 'DemoGame\ndev → origin/dev', paths: ['a.ts'], warnings: ['不强推'] });
    assert.equal(detail, 'DemoGame\ndev → origin/dev\n\n注意：\n· 不强推\n\n涉及：\na.ts\n\n' + FOOTER);
});

test('长正文截断到行数上限内，并保留省略说明和结尾说明', () => {
    const description = Array.from({ length: 40 }, (_, i) => `第 ${i} 行：将把本地提交依次接到远端最新提交之后再推送，不产生合并提交。`).join('\n');
    const paths = Array.from({ length: 12 }, (_, i) => `assets/hallbundle/script/tournamentList/manager/File${i}.ts`);
    const warnings = Array.from({ length: 6 }, (_, i) => `注意事项 ${i}：使用 reset --keep 移动分支，只更新远端改动的文件；与之无关的本地改动保持不动。`);
    const detail = buildConfirmDetail({ description, paths, warnings });
    assert.ok(rowsOf(detail) <= CONFIRM_DETAIL_MAX_ROWS, `rows=${rowsOf(detail)}`);
    assert.ok(detail.endsWith(FOOTER));
    assert.match(detail, /其余 \d+ 行已省略/);
    assert.ok(detail.startsWith('第 0 行'));
});

test('注意事项和文件列表各自限量', () => {
    const detail = buildConfirmDetail({ description: 'x', paths: Array.from({ length: 8 }, (_, i) => `p${i}`), warnings: Array.from({ length: 6 }, (_, i) => `w${i}`) }, 100);
    assert.match(detail, /…另有 2 条/);
    assert.match(detail, /…共 8 项/);
    assert.ok(!detail.includes('p5'));
    assert.ok(!detail.includes('w4'));
});

test('全角字符按双倍宽度估算折行', () => {
    assert.equal(displayRows(''), 1);
    assert.equal(displayRows('a'.repeat(64)), 1);
    assert.equal(displayRows('a'.repeat(65)), 2);
    assert.equal(displayRows('中'.repeat(33)), 2);
});

test('仓库很多时，会覆盖、清理内容的注意事项仍然显示，排在跳过说明前面', () => {
    const description = '范围：当前 Creator 项目主仓库及已初始化子模块。\n目标分支：dev\n' + Array.from({ length: 14 }, (_, i) => `assets/sub${i} → dev · ${'a'.repeat(40)} · origin`).join('\n');
    const warnings = [
        ...Array.from({ length: 5 }, (_, i) => `本次跳过：assets/skip${i} · 子模块未初始化`),
        '将覆盖目标本地分支的独有提交、暂存区和已跟踪文件修改，并清理列出的未跟踪文件。写入前先把原 HEAD、被覆盖的本地分支、暂存区和工作区改动备份。',
        '还会清理列出的未跟踪文件和目录；忽略文件及独立嵌套 Git 仓库保留。',
        '插件原生执行，不打开终端、不读取项目脚本或 Fork 配置；不自动提交、推送、初始化子模块或设置上游。',
    ];
    const paths = Array.from({ length: 30 }, (_, i) => `assets/sub${i}/file${i}.ts`);
    const detail = buildConfirmDetail({ description, paths, warnings });
    assert.ok(rowsOf(detail) <= CONFIRM_DETAIL_MAX_ROWS, `rows=${rowsOf(detail)}`);
    assert.match(detail, /将覆盖目标本地分支的独有提交/);
    assert.match(detail, /还会清理列出的未跟踪文件和目录/);
    assert.ok(detail.indexOf('将覆盖') < detail.indexOf('本次跳过'));
    assert.match(detail, /其余 \d+ 行已省略/);
    assert.ok(detail.startsWith('范围：'));
    assert.ok(detail.endsWith(FOOTER));
});
