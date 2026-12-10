'use strict';

require('../dist/i18n').setLanguage(/^zh/i.test(Editor.lang) ? 'zh' : 'en');
const panel = require('../dist/panel');
const host = require('./panel-host');

Editor.Panel.extend({
    style: panel.style + '\n#browser-debug-menu, #browser-debug-feedback { display:none !important; }',
    template: panel.template,
    $: panel.$,
    messages: host.messages,
    ready() {
        // Creator 2 binds selectors to this.$app. The shared panel expects this.$.app.
        this.desk = { $: { app: this.$app } };
        panel.ready.call(this.desk);
    },
    close() {
        if (this.desk) panel.close.call(this.desk);
        this.desk = undefined;
    },
});
