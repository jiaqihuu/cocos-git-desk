'use strict';

const fs = require('fs');
const path = require('path');
const { crypto } = require('./node-runtime');
const { createHost, navigate, refresh, requireSaved } = require('./host');
const { GitDesk } = require('../dist/git');
const { WorkspaceContexts } = require('../dist/contexts');
const { startMcpBridge } = require('../dist/mcp-bridge');
const { openContainingFolder } = require('../dist/editor-files');
const { TRASH_LIMIT, trashTargets, trashQuestion, trashDetail, trashFiles } = require('../dist/file-trash');
const { openConfirmWindow } = require('../dist/confirm-window');
const { buildConfirmDetail } = require('../dist/confirm-dialog');
const { PANEL_ONLY_MESSAGES, PANEL_SESSION_FILE, PANEL_SESSION_KEY } = require('../dist/panel-session');
const { t, setLanguage } = require('../dist/i18n');

const name = 'cocos-git-desk';
const root = path.resolve(__dirname, '..');
const cache = path.join(root, '.cache');
const sessionFile = path.join(root, PANEL_SESSION_FILE);
const reason = error => String(error && error.message || error);
let running;

async function confirmHuman(request, options = {}) {
    const electron = require('electron');
    const result = await openConfirmWindow(electron, request, { actionName: request.action, deadline: options.deadline })
        .catch(() => 'unavailable');
    if (result !== 'unavailable') return result === true;
    const answer = await electron.dialog.showMessageBox({
        type: 'warning', title: 'Git Desk', message: request.action + ' · ' + request.title,
        detail: buildConfirmDetail(request), buttons: [t('panel.html.cancel'), t('panel.html.confirm')], defaultId: 0, cancelId: 0,
    });
    return answer.response === 1;
}

function start(editor) {
    const project = editor.Project.path;
    setLanguage(/^zh/i.test(editor.lang) ? 'zh' : 'en');
    fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(cache).isSymbolicLink()) throw new Error(t('main.mcpCacheSymlink'));
    const session = crypto.randomUUID();
    const temp = sessionFile + '.' + session;
    fs.writeFileSync(temp, session, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, sessionFile);

    let contexts, remotePending = false, enabled = true;
    const host = createHost(editor, project, cache, () => contexts);
    const desk = new GitDesk(project, cache, host);
    const busy = () => !enabled || host.busy() || contexts.running();
    const reveal = (...args) => navigate(editor, project, desk, busy, ...args);
    contexts = new WorkspaceContexts(desk, reveal, async id => {
        editor.Panel.open(name);
        editor.Ipc.sendToPanel(name, name + ':scope-review-requested', id);
    }, { confirmHuman });
    const identity = {
        extensionVersion: JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version,
        catalogueSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'static/mcp-tools.core.json'))).digest('hex'),
    };
    const bridge = contexts.worktrees.ready.then(() => enabled && startMcpBridge(cache, project,
        (repo, query, context) => contexts.handle(repo, query, context), undefined, 10000, identity))
        .catch(error => { editor.error(t('main.mcpNotStarted'), reason(error)); });

    function validRepo(repo) {
        if (typeof repo !== 'string' || !repo || repo.length > 4096) throw new Error(t('main.invalidRepo'));
    }
    async function fetchRemote(repo) {
        validRepo(repo);
        if (busy() || contexts.externallyBusy('remote-refresh')) return null;
        const current = (await desk.snapshot(true)).repositories.find(item => item.id === repo);
        if (!current?.initialized || current.error) throw new Error(t('main.repoUnreadable'));
        const plan = await desk.prepare({ repo, version: current.version, action: 'fetch' });
        return desk.execute(plan.token);
    }
    const handlers = {
        async snapshot(force = false, changedRepo) {
            if (changedRepo !== undefined) validRepo(changedRepo);
            return { ...await desk.snapshot(force, changedRepo), task: contexts.displayTask() };
        },
        details(repo, query) {
            if (!query) return desk.details(repo);
            switch (query.kind) {
                case undefined: return desk.compare(repo, query);
                case 'reflog': return desk.reflog(repo, query);
                case 'remotes': return desk.remotePage(repo, query);
                case 'merge':
                    if (Object.keys(query).length !== 1) throw new Error(t('main.mergeQueryArgs'));
                    return desk.mergeState(repo);
                case 'tree': return desk.tree(repo, query);
                case 'tags': return desk.tags(repo, query);
                case 'draft': return desk.commitDraft(repo, query);
                default: throw new Error(t('main.detailsKindUnsupported'));
            }
        },
        diff: request => desk.diff(request),
        history(repo, skip = 0, query) {
            if (!query) return desk.history(repo, skip);
            switch (query.kind) {
                case undefined: return desk.historyPage(repo, query);
                case 'sync': return desk.syncPage(repo, query);
                case 'commit': return desk.commitDetails(repo, query.revision);
                case 'blame': return desk.blame(repo, query);
                default: throw new Error(t('main.historyKindUnsupported'));
            }
        },
        'commit-files'(repo, revision, kind = 'commit') {
            if (kind === 'stash') return desk.stashFiles(repo, revision);
            if (kind !== 'commit') throw new Error(t('main.commitKindUnsupported'));
            return desk.commitFiles(repo, revision);
        },
        prepare: request => desk.prepare(request),
        execute: (token, immediate) => desk.execute(token, undefined, immediate === true),
        task: () => contexts.displayTask(),
        'prepare-editor': async () => { await requireSaved(editor); return true; },
        'scope-reviews': () => contexts.reviews.list(),
        'scope-review-view': id => contexts.reviews.view(id),
        'scope-review-decision'(id, digest, approve) {
            if (typeof approve !== 'boolean') throw new Error(t('main.reviewDecisionInvalid'));
            return contexts.reviewDecision(id, digest, approve);
        },
        'refresh-remote': fetchRemote,
        async 'check-remote'(repo) {
            validRepo(repo);
            if (remotePending || busy() || contexts.externallyBusy('remote-check')) return { state: 'busy' };
            remotePending = true;
            try {
                const changed = await desk.remoteChanged(repo), checkedAt = new Date().toISOString();
                if (busy() || contexts.externallyBusy('remote-check')) return { state: 'busy' };
                if (!changed) return { state: 'unchanged', checkedAt };
                const task = await fetchRemote(repo);
                return task ? { state: 'changed', checkedAt, task } : { state: 'busy' };
            } finally { remotePending = false; }
        },
        reveal,
        async 'open-file-folder'(repo, file) {
            await openContainingFolder(project, await desk.fileTarget(repo, file), require('electron').shell);
            return { opened: true };
        },
        async 'delete-files'(repo, names) {
            validRepo(repo);
            if (!Array.isArray(names) || !names.length || names.length > TRASH_LIMIT ||
                names.some(file => typeof file !== 'string' || !file)) throw new Error(t('main.host.invalidFiles'));
            if (busy()) throw new Error(t('main.host.deleteBusy'));
            const files = await desk.trashPaths(repo, [...new Set(names)]);
            const targets = await trashTargets(project, files.root, files.files);
            const { dialog, shell } = require('electron');
            const answer = await dialog.showMessageBox({ title: t('main.host.trashTitle'), type: 'warning', message: trashQuestion(targets),
                detail: trashDetail(targets), buttons: [t('panel.html.cancel'), t('main.host.trash')], defaultId: 0, cancelId: 0 });
            if (answer.response !== 1) return { cancelled: true, trashed: [], failed: [] };
            await requireSaved(editor);
            if (busy()) throw new Error(t('main.host.deleteRace'));
            const result = await trashFiles(targets, shell);
            try { await refresh(editor, project, result.trashed); } catch (error) { result.note = t('main.host.refreshError') + reason(error) + t('main.host.refreshManually'); }
            return result;
        },
    };

    return {
        async request(method, args) {
            if (!enabled || typeof method !== 'string' || !Object.prototype.hasOwnProperty.call(handlers, method) ||
                !Array.isArray(args)) throw new Error('Unsupported Creator 2.x request');
            if (PANEL_ONLY_MESSAGES.includes(method)) {
                const credential = args.pop();
                if (!credential || credential[PANEL_SESSION_KEY] !== session) {
                    return { ok: false, code: 'PANEL_SESSION_REQUIRED', error: t('main.host.sessionRequired') };
                }
            }
            // Agent queries use the gated, project-scoped MCP channel, never raw panel write handlers.
            if (method === 'details' && args[1]?.kind === 'agent') return contexts.handle(args[0], args[1]);
            return { ok: true, data: await handlers[method](...args) };
        },
        async close() {
            enabled = false;
            try { if (fs.readFileSync(sessionFile, 'utf8') === session) fs.unlinkSync(sessionFile); } catch { /* Already replaced. */ }
            // Creator 2 does not await unload. A replacement package must observe unfinished writes.
            const slot = Symbol.for('cocos-git-desk.orphan-write');
            const alive = () => contexts.running() || host.busy() || remotePending;
            if (alive()) globalThis[slot] = { title: 'Git Desk', startedAt: new Date().toISOString(), owner: contexts, alive };
            const service = await bridge;
            if (service) await service.close();
            while (alive()) await new Promise(resolve => setTimeout(resolve, 100));
            if (globalThis[slot]?.owner === contexts) delete globalThis[slot];
        },
    };
}

module.exports = {
    load() { if (!running) running = start(Editor); },
    unload() {
        const previous = running;
        running = undefined;
        return previous?.close().catch(error => Editor.error(reason(error)));
    },
    messages: {
        open() { Editor.Panel.open(name); },
        async rpc(event, method, args) {
            if (typeof event?.reply !== 'function') return;
            let response;
            try {
                if (!running) throw new Error(t('main.notEnabled'));
                response = await running.request(method, args);
            } catch (error) { response = { ok: false, error: reason(error) }; }
            event.reply(null, response);
        },
    },
};
