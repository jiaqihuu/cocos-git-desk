'use strict';

// Keep the shim local to the compiled panel. Other packages share the renderer's Editor object.
const review = 'cocos-git-desk:scope-review-requested';
const listeners = new Set();
const Message = {
    request(name, method, ...args) {
        return new Promise((resolve, reject) => {
            if (name !== 'cocos-git-desk') throw new Error('Unsupported Creator 2.x IPC target');
            // A single array preserves optional arguments. Never retry a timed-out write.
            Editor.Ipc.sendToMain(name + ':rpc', method, args, (error, result) => {
                if (error) reject(new Error(String(error.message || error)));
                else resolve(result);
            }, 120000);
        });
    },
    addBroadcastListener(name, listener) {
        if (name === review) listeners.add(listener);
    },
    removeBroadcastListener(name, listener) {
        if (name === review) listeners.delete(listener);
    },
};
exports.editor = { Message };
exports.messages = { [review](_event, id) { for (const listener of listeners) listener(id); } };
