'use strict';

const fs = require('fs');
const { refreshTargets } = require('../dist/asset-refresh');
const { editorFile } = require('../dist/editor-files');
const { t } = require('../dist/i18n');
const { creatorGitBusyPath, headlessGitLockPath, HEADLESS_GIT_STALE_MS, lockHeldSync } = require('../dist/task-lock');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(test) {
    for (let i = 0; i < 100; i++) {
        if (test()) return;
        await sleep(100);
    }
    throw new Error(t('main.assetDbBusy'));
}
function sceneState(editor) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(t('creator.tools.prepSceneStateUnknown'))), 6000);
        try {
            editor.Scene.callSceneScript('cocos-git-desk', 'state', null, (error, state) => {
                clearTimeout(timer);
                if (error || !state || typeof state.dirty !== 'boolean' || typeof state.prefab !== 'boolean') {
                    reject(new Error(t('creator.tools.prepSceneStateUnknown')));
                } else resolve(state);
            });
        } catch (error) { clearTimeout(timer); reject(error); }
    });
}
async function requireSaved(editor) {
    const state = await sceneState(editor);
    if (state.dirty) throw new Error(t('creator.tools.prepSaveScenes'));
    if (state.prefab) throw new Error(t('creator.tools.prepSaveAndExitPrefab'));
}
async function refresh(editor, project, written) {
    const targets = written ? await refreshTargets(project, written) : ['db://assets'];
    for (const target of targets) {
        await new Promise((resolve, reject) => editor.assetdb.refresh(target, error => error ? reject(error) : resolve()));
    }
    return targets.length;
}

function createHost(editor, project, cache, contexts) {
    const db = editor.assetdb;
    let paused = false;
    let probes = 0;
    function assertAvailable() {
        if (contexts()?.externallyBusy('creator') || lockHeldSync(headlessGitLockPath(cache), HEADLESS_GIT_STALE_MS)) {
            throw new Error(t('main.worktreeBusy'));
        }
    }
    async function resume() {
        if (!paused) return;
        try {
            db.watchON();
            await waitFor(() => db.getWatchState() === 'watch-on');
        } finally { paused = false; }
    }
    return {
        assertAvailable,
        gitBusyMarker: creatorGitBusyPath(cache),
        remoteProbe(active) { probes = Math.max(0, probes + (active ? 1 : -1)); },
        busy: () => paused || probes > 0,
        async checkEditor() { assertAvailable(); await requireSaved(editor); },
        async beforeWorktreeChange() {
            assertAvailable();
            await waitFor(() => editor.AssetDB.loading === false && !db._curTask &&
                !['watch-stopping', 'watch-starting'].includes(db.getWatchState()));
            await requireSaved(editor);
            // Creator can report undefined before its first watch cycle. Require an
            // observed watch-off before writing, and restore only our own pause.
            if (db.getWatchState() !== 'watch-off') {
                paused = true;
                try {
                    db.watchOFF();
                    await waitFor(() => db.getWatchState() === 'watch-off' && !db._curTask);
                    await requireSaved(editor);
                } catch (error) { await resume(); throw error; }
            }
        },
        async afterWorktreeChange(_relevant, written) {
            await resume();
            if (await refresh(editor, project, written)) {
                // Never force a save or reload over edits made while Git was running.
                await requireSaved(editor);
                editor.Ipc.sendToPanel('scene', 'scene:soft-reload');
            }
        },
    };
}

// Creator 2 registers separate IPC handlers per asset type. Unknown importers
// remain locatable, but have no generic open command in the 2.x editor.
function openMessage(url) {
    if (/\.fire$/i.test(url)) return 'scene:open-by-uuid';
    if (/\.prefab$/i.test(url)) return 'scene:enter-prefab-edit-mode';
    if (/\.(?:js|ts|json|txt|xml|plist|csv|effect|vert|frag)$/i.test(url)) return 'assets:open-text-file';
    if (/\.(?:png|jpe?g|webp|bmp|gif)$/i.test(url)) return 'assets:open-texture-file';
}

// Reuse the same path, symlink and file-identity checks as the Creator 3 panel.
async function navigate(editor, project, desk, busy, repo, name, action = 'reveal') {
    const db = editor.assetdb;
    function available() { if (busy()) throw new Error(t('main.gitRunningNavigate')); }
    if (action !== 'describe') available();
    const result = await editorFile(project, await desk.fileTarget(repo, name), action, async (channel, method, value) => {
        if (channel === 'asset-db' && method === 'query-asset-info') {
            const asset = db.assetInfoByPath(value);
            if (!asset || !asset.uuid || db.uuidToFspath(asset.uuid) !== value) return null;
            return { uuid: asset.uuid, file: value, url: asset.url, isDirectory: fs.statSync(value).isDirectory(),
                imported: !!db.loadMetaByUuid(asset.uuid), invalid: false };
        }
        if (channel === 'scene' && method === 'query-dirty') return (await sceneState(editor)).dirty;
        if (channel === 'scene' && method === 'multi-scene-query') {
            const state = await sceneState(editor);
            return [{ ...state, type: state.prefab ? 'prefab' : 'scene' }];
        }
        available();
        if (channel === 'assets' && method === 'twinkle') {
            editor.Selection.select('asset', value);
            editor.Ipc.sendToPanel('assets', 'assets:hint', value);
        } else if (channel === 'asset-db' && method === 'open-asset') {
            const message = openMessage(db.uuidToUrl(value));
            if (!message) throw new Error(t('creator.tools.unsupportedFileAction'));
            if (message.startsWith('scene:')) await requireSaved(editor);
            available();
            editor.Ipc.sendToMain(message, value);
        } else throw new Error('Unsupported Creator 2.x asset operation');
    });
    if (result.canOpen && !openMessage(result.url)) {
        result.canOpen = false;
        result.reason = t('creator.tools.unsupportedFileAction');
    }
    if (action === 'describe' && result.canOpen && /\.fire$/i.test(result.url)) {
        try { await requireSaved(editor); }
        catch (error) { result.canOpen = false; result.reason = error.message; }
    }
    return result;
}

module.exports = { createHost, navigate, refresh, requireSaved };
