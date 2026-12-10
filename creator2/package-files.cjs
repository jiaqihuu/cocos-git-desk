'use strict';

const fs = require('node:fs');
const path = require('node:path');
const manifest = require('./package.json');

const runtime = ['main.js', 'host.js', 'panel.js', 'panel-host.js', 'node-runtime.js', 'scene.js'];
const json = value => JSON.stringify(value, null, 2) + '\n';

// Work only on a fresh staging copy. Creator 2's package manager expects a single panel
// and package IPC, while the 3.x package uses contributions and multiple panel entries.
function prepareCreator2(root) {
    root = path.resolve(root);
    const filename = path.join(root, 'package.json');
    const source = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (root === path.resolve(__dirname, '..') || source.name !== manifest.name || !source.panels ||
        fs.existsSync(path.join(root, '.git')) || fs.existsSync(path.join(root, 'src'))) {
        throw new Error('Expected a fresh Git Desk release staging directory');
    }
    const folder = path.join(root, 'creator2');
    fs.mkdirSync(folder);
    for (const file of runtime) fs.copyFileSync(path.join(__dirname, file), path.join(folder, file));
    fs.writeFileSync(filename, json({ ...manifest, version: source.version, repository: source.repository,
        homepage: source.homepage, bugs: source.bugs }));

    const dir = path.join(root, 'static');
    const catalog = path.join(dir, 'mcp-tools.core.json');
    const tools = JSON.parse(fs.readFileSync(catalog, 'utf8')).filter(tool => tool.name.startsWith('git_desk_'));
    if (!tools.some(tool => tool.name === 'git_desk_prepare')) throw new Error('Missing Git Desk MCP tools');
    fs.writeFileSync(catalog, json(tools));
    for (const file of fs.readdirSync(dir)) {
        if (/^mcp-tools\..+\.json$/.test(file) && file !== 'mcp-tools.core.json') fs.unlinkSync(path.join(dir, file));
    }

    // Retain the shared panel, headless CLI and Git implementation, including their
    // transitive imports. Do not ship the Creator 3 debugger or its editor entry points.
    const dist = path.join(root, 'dist');
    const used = new Set();
    function include(file) {
        if (used.has(file)) return;
        used.add(file);
        let code = fs.readFileSync(file, 'utf8');
        for (const match of code.matchAll(/\brequire\(["'](\.{1,2}\/[^"']+)["']\)/g)) {
            const dependency = require.resolve(path.resolve(path.dirname(file), match[1]));
            if (!dependency.startsWith(root + path.sep)) throw new Error('Non-portable dependency: ' + match[1]);
            include(dependency);
        }
        if (!file.startsWith(dist + path.sep)) return;
        // CommonJS node: specifiers, crypto.randomUUID and server.closeAllConnections
        // postdate Node 14.16. Keep all fallbacks confined to this package.
        const shim = path.relative(path.dirname(file), path.join(folder, 'node-runtime')).replace(/\\/g, '/');
        code = code.replace(/require\((["'])node:/g, 'require($1')
            .replace(/require\(["'](crypto|http)["']\)/g, (_, name) => 'require(' + JSON.stringify(shim) + ').' + name);
        if (file === path.join(dist, 'panel.js')) {
            code = '"use strict";\nconst Editor = require("../creator2/panel-host").editor;\n' + code;
        }
        fs.writeFileSync(file, code);
    }
    for (const file of runtime) include(path.join(folder, file));
    include(path.join(dist, 'headless.js'));
    for (const file of fs.readdirSync(dist)) {
        const target = path.join(dist, file);
        if (file.endsWith('.js') && !used.has(target)) fs.unlinkSync(target);
    }
    fs.rmSync(path.join(root, 'browser-debug'), { recursive: true, force: true });

    // Creator 2 uses project packages and has no automatic client setup panel.
    for (const name of ['mcp.json', 'codex-config.toml']) {
        const template = path.join(root, 'templates', name);
        let content = fs.readFileSync(template, 'utf8').replaceAll('extensions/cocos-git-desk', 'packages/cocos-git-desk');
        if (name === 'codex-config.toml') {
            content = '# Replace <project> with the absolute path of the Creator 2 project.\n'
                + content.split('\n').filter(line => !line.startsWith('#')).join('\n').trimStart();
        }
        fs.writeFileSync(template, content);
    }
}

module.exports = { prepareCreator2 };
