const fs = require('node:fs');
const path = require('node:path');
const { versionedModules, stampModuleBuild } = require('../dist/environment-diagnostics');

for (const name of versionedModules) {
    const file = path.resolve(__dirname, '../dist', name + '.js');
    const bytes = fs.readFileSync(file);
    const stamped = stampModuleBuild(bytes);
    if (!stamped.equals(bytes)) fs.writeFileSync(file, stamped);
}
