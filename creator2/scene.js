'use strict';

// Creator 2.4 has one scene sandbox, with a separate editing root in Prefab mode.
// A reload, missing Undo implementation or unknown sandbox must never mean “clean”.
module.exports = {
    state(event) {
        try {
            if (typeof _Scene === 'undefined' || _Scene._inited !== true || _Scene.isLoadingScene !== false ||
                typeof cc === 'undefined' || !cc.engine || !('editingRootNode' in cc.engine) || !_Scene.currentScene()) {
                throw new Error('Creator scene is not ready');
            }
            const dirty = _Scene.Undo.dirty();
            const editorDirty = Editor.Undo.dirty();
            if (typeof dirty !== 'boolean' || typeof editorDirty !== 'boolean') throw new Error('Unknown Creator Undo state');
            event.reply(null, { dirty: dirty || editorDirty, prefab: !!cc.engine.editingRootNode });
        } catch (error) { event.reply(error); }
    },
};
