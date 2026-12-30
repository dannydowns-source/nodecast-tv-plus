'use strict';

const assert = require('node:assert/strict');
const { recordingStorageSnapshot, readRecordingStorage, planRecordingEviction } = require('../server/services/recordingStoragePolicy');

const recording = (id, createdAt, sizeBytes, extra = {}) => ({
    id, createdAt, sizeBytes, state: 'completed', protected: false, inUse: false, ...extra
});
const recordings = [
    recording('new', 200, 200),
    recording('protected-oldest', 1, 400, { protected: true }),
    recording('old', 10, 100),
    recording('playing', 2, 100, { inUse: true }),
    recording('in-progress', 3, 100, { state: 'recording' }),
    recording('unknown-protection', 4, 100, { protected: undefined })
];
const space = { totalBytes: 2000, availableBytes: 200, reservePercent: 5, minimumFreeBytes: 0 };
const snapshot = recordingStorageSnapshot({ ...space, recordings });
assert.equal(snapshot.availablePercent, 10);
assert.equal(snapshot.usedPercent, 90);
assert.equal(snapshot.recordingBytes, 1000);
assert.equal(snapshot.protectedBytes, 400);
assert.equal(snapshot.reclaimableBytes, 300);
assert.equal(snapshot.recordingHeadroomBytes, 100);
assert.deepEqual(planRecordingEviction({ ...space, recordings, incomingBytes: 100 }).evictIds, []);
const one = planRecordingEviction({ ...space, recordings, incomingBytes: 180 });
assert.equal(one.neededBytes, 80);
assert.deepEqual(one.evictIds, ['old']);
const two = planRecordingEviction({ ...space, recordings, incomingBytes: 250 });
assert.deepEqual(two.evictIds, ['old', 'new']);
const impossible = planRecordingEviction({ ...space, recordings, incomingBytes: 500 });
assert.equal(impossible.canFit, false);
assert.deepEqual(impossible.evictIds, []);
assert.equal(impossible.reason, 'INSUFFICIENT_RECLAIMABLE_SPACE');
assert.deepEqual(planRecordingEviction({ ...space, recordings, quotaBytes: 1000, incomingBytes: 20 }).evictIds, ['old']);
// A completely protected library must never propose an eviction.
assert.equal(planRecordingEviction({ ...space, incomingBytes: 300, recordings: [
    recording('protected', 1, 1000, { protected: true })
] }).canFit, false);
assert.throws(() => recordingStorageSnapshot({ ...space, availableBytes: 3000 }), /Invalid disk/);
assert.throws(() => recordingStorageSnapshot({ ...space, recordings: [recordings[0], recordings[0]] }), /unique/);

async function main() {
    let checkedPath;
    const actual = await readRecordingStorage('/recordings', { reservePercent: 0, minimumFreeBytes: 0 }, async (directory, options) => {
        checkedPath = directory;
        assert.equal(options.bigint, true);
        return { bsize: 4096n, blocks: 1000n, bfree: 400n, bavail: 250n };
    });
    assert.equal(checkedPath, '/recordings');
    assert.equal(actual.availablePercent, 25);
    assert.equal(actual.availableBytes, 1024000);
    assert.equal(actual.recordingHeadroomBytes, actual.availableBytes);
    await assert.rejects(readRecordingStorage('/missing', {}, async () => { throw new Error('Disk unavailable'); }), /Disk unavailable/);
    console.log('Recording storage policy tests passed.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
