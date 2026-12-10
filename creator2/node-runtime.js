'use strict';

// Creator 2.4.15 embeds Node 14.16. Do not patch the editor's built-ins or global prototypes.
const crypto = require('crypto');
const http = require('http');

function uuid() {
    const value = crypto.randomBytes(16);
    value[6] = (value[6] & 0x0f) | 0x40;
    value[8] = (value[8] & 0x3f) | 0x80;
    return value.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}
function createServer(...args) {
    const server = http.createServer(...args);
    if (!server.closeAllConnections) {
        const sockets = new Set();
        server.on('connection', socket => {
            sockets.add(socket);
            socket.once('close', () => sockets.delete(socket));
        });
        server.closeAllConnections = () => { for (const socket of sockets) socket.destroy(); };
    }
    return server;
}
exports.crypto = crypto.randomUUID ? crypto : Object.assign(Object.create(crypto), { randomUUID: uuid });
exports.http = Object.assign(Object.create(http), { createServer });
