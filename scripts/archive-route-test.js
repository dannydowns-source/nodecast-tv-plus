'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

async function main() {
    const registered = [];
    const middleware = [];
    const calls = [];
    const auth = { requireAuth: () => {} };
    const router = {
        use: (...args) => middleware.push(args),
        get: (route, ...handlers) => registered.push(['GET', route, handlers.at(-1)]),
        post: (route, ...handlers) => registered.push(['POST', route, handlers.at(-1)])
    };
    let visible = true;
    const archiveHls = {
        start: opts => { calls.push(opts); return { id: 'opaque-id', state: 'running', ready: false }; },
        status: (id, owner) => { assert.equal(id, 'opaque-id'); assert.equal(owner, 7); return { ready: true }; },
        playlist: (id, owner) => { assert.equal(id, 'opaque-id'); assert.equal(owner, 7); return '#EXTM3U\nsegment-000001.ts\n'; },
        segment: (id, owner, segment) => { assert.equal(id, 'opaque-id'); assert.equal(owner, 7); assert.equal(segment, 'segment-000001.ts'); return '/private/segment-000001.ts'; },
        stop: async (id, owner) => { assert.equal(id, 'opaque-id'); assert.equal(owner, 7); }
    };
    const source = { sourceId: 3, source: {}, channel: {} };
    const observe=()=>{};const observationRequests=[];
    const deps = {
        express: { Router: () => router },
        'express-rate-limit': { rateLimit: () => () => {} },
        '../auth': auth,
        '../config/basePath': { requestBasePath: () => '/tv', withBasePath: (value, prefix) => prefix + value },
        '../services/timeshiftService': { resolveChannel: async (id, itemId) => { assert.equal(id, '3'); assert.equal(itemId, '9'); return source; } },
        '../services/catalogueService': { getLiveChannel: () => visible },
        '../services/xtreamCatchup': { resolveXtreamArchive: async (resolved, input) => { assert.equal(resolved, source); assert.equal(input.format, 'ts'); return 'https://provider.example/secret'; } },
        '../services/archiveHls': { archiveHls },
        '../db': { sourceConnectionRevision:()=>4 },
        '../db/sqlite': { getDb:()=>{} },
        '../config/security': { jwtSecret:'s'.repeat(32) },
        '../services/burstSyncApplicationBindings': {createBurstSyncApplicationBindings:()=>({
            archiveObservation:async request=>{observationRequests.push(request);return observe;}
        })}
    };
    vm.runInNewContext(fs.readFileSync(require.resolve('../server/routes/archive.js'), 'utf8'), {
        require: name => { assert.ok(deps[name], name); return deps[name]; }, module: { exports: {} }
    });
    assert.equal(middleware[0][0], auth.requireAuth, 'All routes must be authenticated before registration');
    function result() {
        return { code: 200, status(code) { this.code = code; return this; }, set() { return this; }, type() { return this; },
            json(body) { this.body = body; return this; }, send(body) { this.body = body; return this; }, end() {},
            sendFile(file) { this.file = file; } };
    }
    async function invoke(method, route, params, body) {
        const fn = registered.find(entry => entry[0] === method && entry[1] === route)[2];
        const res = result();
        await fn({ params, body, user: { id: 7 }, authSession:{sid:'viewer-login',authEpoch:3} }, res);
        return res;
    }
    const input = { itemId: '9', startAt: 60500, endAt: 70500, url: 'http://169.254.169.254/' };
    const start = await invoke('POST', '/sources/:sourceId/start', { sourceId: '3' }, input);
    assert.equal(start.code, 201);
    assert.equal(calls[0].url, 'https://provider.example/secret', 'Never use a client-provided URL');
    assert.equal(calls[0].durationSeconds, 10);
    assert.equal(calls[0].skipSeconds, 0.5);
    assert.equal(calls[0].onObservation,observe);
    assert.equal(observationRequests.length,1);
    assert.equal(observationRequests[0].owner,7);
    assert.equal(observationRequests[0].sessionId,'viewer-login');
    assert.equal(observationRequests[0].expectedRevision,4);
    assert.equal(observationRequests[0].itemId,'9');
    assert.equal(start.body.playlistUrl, '/tv/api/archive/opaque-id/index.m3u8');
    assert.ok(!JSON.stringify(start.body).includes('secret'));
    const params = { id: 'opaque-id' };
    assert.equal((await invoke('GET', '/:id/status', params)).body.ready, true);
    assert.match((await invoke('GET', '/:id/index.m3u8', params)).body, /segment-000001.ts/);
    assert.equal((await invoke('GET', '/:id/:segment', { ...params, segment: 'segment-000001.ts' })).file, '/private/segment-000001.ts');
    assert.equal((await invoke('POST', '/:id/stop', params)).code, 204);
    visible = false;
    assert.equal((await invoke('POST', '/sources/:sourceId/start', { sourceId: '3' }, input)).code, 404);
    assert.equal(calls.length, 1);
    console.log('Archive route wiring, authentication registration, catalogue visibility, base path and credential isolation tests passed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
