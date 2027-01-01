'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const { guard, ownUntilClose, ownHttpRequest } = require('../server/services/burstSyncOwnership');
const { fetchWithPolicy } = require('../server/services/outboundSecurity');
const { setTimeout: delay } = require('node:timers/promises');
const key = 'a'.repeat(64);
const busy = { code: 'connection_busy' };
async function idle() {
    for (let n = 0; n < 150; n++) {
        const s = guard.ordinaryStatus();
        if (!(s.active + s.closing + s.quarantined)) return;
        await delay(10);
    }
    assert.fail('ordinary transport did not close');
}

test('request lease survives EOF/request close until its assigned socket closes', async () => {
    const request = new EventEmitter();
    const socket = new EventEmitter();
    assert.equal(ownHttpRequest(() => request), request);
    request.emit('socket', socket);
    request.emit('close');
    assert.throws(() => guard.reserveSession(key), busy);
    socket.emit('close');
    await idle();
    const token = guard.reserveSession(key);
    assert.throws(() => ownHttpRequest(() => assert.fail('must not create socket')), busy);
    assert.equal(guard.releaseSession(key, token), true);
});

test('real child owns ordinary lease until process closes, not kill request', async () => {
    const child = ownUntilClose(() => spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)']));
    assert.throws(() => guard.reserveSession(key), busy);
    const closed = once(child, 'close');
    child.kill();
    assert.throws(() => guard.reserveSession(key), busy);
    await closed;
    await idle();
    assert.throws(() => ownUntilClose(() => { throw Error('invalid spawn'); }), /invalid spawn/);
    await idle();
});

test('actual pinned HTTP media blocks exclusivity and abort releases only after socket closes', async () => {
    process.env.ALLOW_LOCAL_MEDIA_URLS = 'true';
    let hits = 0;
    const server = http.createServer((_req, res) => {
        hits++;
        res.writeHead(200, { 'content-type': 'video/mp2t' });
        res.write('fixture');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    const policy = { allowPrivateHosts: [url], ordinaryMedia: true };
    const controller = new AbortController();
    try {
        const response = await fetchWithPolicy(url, { signal: controller.signal }, policy);
        assert.ok(response.ok);
        response.body.on('error', () => {});
        assert.throws(() => guard.reserveSession(key), busy);
        controller.abort();
        await idle();
        const token = guard.reserveSession(key);
        try {
            await assert.rejects(fetchWithPolicy(url, {}, policy), busy);
            assert.equal(hits, 1);
        } finally { assert.equal(guard.releaseSession(key, token), true); }
    } finally {
        controller.abort();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});

test('actual TCP socket remains owned through an exclusive admission attempt', async () => {
    const server = net.createServer(socket => socket.on('error', () => {}));
    server.listen(0,'127.0.0.1');
    await once(server, 'listening');
    const socket = ownUntilClose(() => net.connect(server.address().port, '127.0.0.1'));
    try {
        await once(socket, 'connect');
        assert.throws(() => guard.reserveSession(key), busy);
        const closed = once(socket, 'close');
        socket.destroy();
        await closed;
        await idle();
    } finally {
        socket.destroy();
        await new Promise(resolve => server.close(resolve));
    }
});

test('authenticated media-tool checkpoint rejects HTTP and CONNECT during exclusive reservation', async () => {
    process.env.ALLOW_LOCAL_MEDIA_URLS = 'true';
    let hits = 0;
    const server = http.createServer((_req, res) => { hits++; res.end('fixture'); });
    let connections = 0;
    server.on('connection', () => connections++);
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const mediaAccessPath = require.resolve('../server/services/mediaAccess');
    require.cache[mediaAccessPath] = { id: mediaAccessPath, filename: mediaAccessPath,
        loaded: true, exports:{ configuredSourceUrls:async () => [origin] } };
    const checkpoint = require('../server/services/mediaToolNetwork');
    const proxy = new URL(await checkpoint.start());
    const auth = 'Basic ' + Buffer.from(proxy.username + ':' + proxy.password).toString('base64');
    function get() {
        return new Promise((resolve,reject) => {
            const req = http.request({ hostname:proxy.hostname, port:proxy.port, path:origin,
                agent:false, headers:{'Proxy-Authorization':auth} }, res => {
                res.resume();
                res.once('end',()=>resolve(res.statusCode));
            });
            req.once('error',reject);
            req.end();
        });
    }
    function connect() {
        return new Promise((resolve,reject) => {
            const req = http.request({ hostname:proxy.hostname,port:proxy.port,
                method:'CONNECT',path:new URL(origin).host,agent:false,
                headers:{'Proxy-Authorization':auth} });
            req.once('connect',(res,socket)=>{socket.destroy();resolve(res.statusCode);});
            req.once('error',reject);
            req.end();
        });
    }
    const token = guard.reserveSession(key);
    try {
        assert.equal(await get(),503);
        assert.equal(await connect(),503);
        assert.equal(connections,0);
        assert.equal(hits,0);
    } finally {
        guard.releaseSession(key,token);
    }
    try {
        assert.equal(await get(),200);
        assert.equal(hits,1);
        await idle();
        assert.equal(await connect(),200);
        await idle();
    } finally {
        await checkpoint.stop();
        server.closeAllConnections();
        await new Promise(resolve=>server.close(resolve));
    }
});
