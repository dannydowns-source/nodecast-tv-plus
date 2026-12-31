'use strict';

const assert = require('node:assert/strict');
const {
    resolveManagedMediaPair,
    normalizeBundledPath,
    resolveFFmpegPath,
    resolveFFprobePath
} = require('../server/services/ffmpegBinary');

let bundledLoads = 0;
const systemResult = resolveFFmpegPath({
    commandAvailable: command => command === 'ffmpeg',
    loadBundled: () => {
        bundledLoads += 1;
        throw new Error('optional package is unavailable');
    }
});
assert.deepEqual(systemResult, { path: 'ffmpeg', source: 'system' });
assert.equal(bundledLoads, 0, 'The optional package must not load when system FFmpeg is available.');

const bundledResult = resolveFFmpegPath({
    commandAvailable: () => false,
    loadBundled: () => '/opt/node_modules/ffmpeg-static/ffmpeg'
});
assert.deepEqual(bundledResult, {
    path: '/opt/node_modules/ffmpeg-static/ffmpeg',
    source: 'bundled'
});

const missingResult = resolveFFmpegPath({
    commandAvailable: () => false,
    loadBundled: () => {
        throw new Error('optional package is unavailable');
    }
});
assert.deepEqual(missingResult, { path: null, source: 'unavailable' });

assert.equal(
    normalizeBundledPath('/app/resources/app.asar/node_modules/ffmpeg-static/ffmpeg'),
    '/app/resources/app.asar.unpacked/node_modules/ffmpeg-static/ffmpeg'
);
assert.equal(normalizeBundledPath(null), null);

console.log('FFmpeg binary resolution tests passed.');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-media-test-'));
try {
    const approvals = ['ffmpeg','ffprobe'].map(kind => {
        const data = Buffer.from('test fixture ' + kind);
        fs.writeFileSync(path.join(dir, kind + '.exe'), data);
        return { kind, source: 'managed', platform: process.platform + '-' + process.arch,
            sha256: crypto.createHash('sha256').update(data).digest('hex'), pairId: 'fixture-pair' };
    });
    const pair = resolveManagedMediaPair(dir, approvals);
    assert.equal(pair.ffmpeg.pairId, pair.ffprobe.pairId);
    assert.equal(resolveFFprobePath({managedDirectory:dir,approvals,commandAvailable:()=>{throw new Error('unexpected fallback');}}).path, pair.ffprobe.path);
    assert.equal(resolveFFprobePath({commandAvailable:command=>command==='ffprobe'}).path,'ffprobe');
    assert.equal(resolveFFmpegPath({managedDirectory: dir, approvals, commandAvailable: () => { throw new Error('unexpected fallback'); }}).source, 'managed');
    assert.throws(() => resolveManagedMediaPair(dir, []), /Unapproved/);
    assert.throws(() => resolveManagedMediaPair(dir, [approvals[0], {...approvals[1], pairId: 'other'}]), /mismatch/);
    assert.throws(() => resolveManagedMediaPair('relative', approvals), /Invalid/);
    fs.appendFileSync(path.join(dir, 'ffprobe.exe'), 'tampered');
    assert.throws(() => resolveFFmpegPath({managedDirectory: dir, approvals}), /Unapproved/);
    assert.throws(() => resolveFFprobePath({managedDirectory: dir, approvals}), /Unapproved/);
    fs.unlinkSync(path.join(dir, 'ffprobe.exe'));
    assert.throws(() => resolveManagedMediaPair(dir, approvals));
} finally {
    fs.rmSync(dir, {recursive:true, force:true});
}
console.log('Managed media pair regression tests passed.');
