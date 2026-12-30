'use strict';

const assert = require('node:assert/strict');
const { createCaptureKey } = require('../server/services/timeshiftIdentity');

const baseXtream = {
    sourceId: 10,
    connectionRevision: 0,
    sourceType: 'xtream',
    itemId: '501'
};

const first = createCaptureKey(baseXtream);
assert.match(first, /^[a-f0-9]{64}$/);
assert.equal(createCaptureKey(baseXtream), first, 'The same Xtream channel identity must be deterministic.');
assert.notEqual(
    createCaptureKey({ ...baseXtream, sourceId: 11 }),
    first,
    'Different IPTV sources must never share a capture key.'
);
assert.notEqual(
    createCaptureKey({ ...baseXtream, connectionRevision: 1 }),
    first,
    'A changed provider connection revision must get a new capture key.'
);
assert.notEqual(
    createCaptureKey({ ...baseXtream, itemId: '502' }),
    first,
    'Different provider stream IDs must get different capture keys.'
);
assert.notEqual(
    createCaptureKey({ ...baseXtream, sourceType: 'm3u', streamUrl: 'https://provider.example/live/501' }),
    first,
    'Different source types must get different capture keys.'
);

const baseM3u = {
    sourceId: 20,
    connectionRevision: 3,
    sourceType: 'm3u',
    itemId: 'news__variant_a',
    streamUrl: 'https://playlist.example/live/channel-a.m3u8?token=secret-one'
};
const m3uKey = createCaptureKey(baseM3u);
assert.equal(createCaptureKey(baseM3u), m3uKey, 'The same M3U channel URL must be deterministic.');
assert.notEqual(
    createCaptureKey({ ...baseM3u, itemId: 'news__variant_b' }),
    m3uKey,
    'M3U variants must remain separate.'
);
assert.notEqual(
    createCaptureKey({ ...baseM3u, streamUrl: 'https://playlist.example/live/channel-a.m3u8?token=secret-two' }),
    m3uKey,
    'A changed M3U channel URL must not silently attach to the previous capture.'
);
assert.ok(!m3uKey.includes('secret-one'), 'The opaque key must not expose URL credentials or tokens.');

assert.throws(() => createCaptureKey({ ...baseXtream, sourceId: 0 }), /sourceId/);
assert.throws(() => createCaptureKey({ ...baseXtream, connectionRevision: -1 }), /connectionRevision/);
assert.throws(() => createCaptureKey({ ...baseXtream, sourceType: 'epg' }), /sourceType/);
assert.throws(() => createCaptureKey({ ...baseXtream, itemId: '' }), /itemId/);
assert.throws(() => createCaptureKey({ ...baseM3u, streamUrl: '' }), /streamUrl/);
assert.throws(() => createCaptureKey({ ...baseM3u, streamUrl: 'file:///etc/passwd' }), /HTTP or HTTPS/);

console.log('Timeshift identity tests passed.');
