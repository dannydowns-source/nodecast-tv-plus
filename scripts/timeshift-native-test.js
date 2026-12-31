'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const {validNativePlaylist,rewriteNativePlaylist,buildNativeOutputArgs} = require('../server/services/timeshiftNative');
const {trimPlaylist} = require('../server/services/timeshiftPlaylist');
const playlist = [
    '#EXTM3U','#EXT-X-VERSION:7','#EXT-X-TARGETDURATION:4','#EXT-X-MEDIA-SEQUENCE:7',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXT-X-PROGRAM-DATE-TIME:2026-12-31T10:00:00.000+0000',
    '#EXTINF:4.000000,','seg1234567890.m4s',
    '#EXTINF:4.000000,','seg1234567891.m4s',
    '#EXTINF:4.000000,','seg1234567892.m4s',''
].join('\n');
assert.equal(validNativePlaylist(playlist),true);
const trimmed = trimPlaylist(playlist,8,true);
assert.equal(validNativePlaylist(trimmed),true);
assert.match(trimmed,/#EXT-X-MAP:URI="init.mp4"/);
assert.match(trimmed,/#EXT-X-MEDIA-SEQUENCE:8/);
assert.doesNotMatch(trimmed,/seg1234567890/);
assert.match(trimmed,/seg1234567892/);
assert.equal(trimPlaylist(playlist,2,true),null);
const rewritten = rewriteNativePlaylist(trimmed, name => '/api/timeshift/capture/segments/'+name+'?leaseId=test');
assert.match(rewritten,/#EXT-X-MAP:URI="\/api\/timeshift\/capture\/segments\/init\.mp4\?leaseId=test"/);
assert.match(rewritten,/seg1234567891\.m4s\?leaseId=test/);
for (const bad of [
    playlist.replace('init.mp4','https://example.test/init.mp4'),
    playlist.replace('init.mp4','../init.mp4'),
    playlist.replace('seg1234567891.m4s','https://example.test/seg1234567891.m4s'),
    playlist.replace('seg1234567891.m4s','../seg1234567891.m4s'),
    playlist.replace('seg1234567891.m4s','seg1234567891.ts'),
    playlist.replace('#EXTINF:4.000000,','#EXT-X-KEY:METHOD=AES-128,URI="https://example.test/key"\n#EXTINF:4.000000,'),
    playlist.replace('seg1234567891.m4s','seg1234567891.m4s\n#EXT-X-MAP:URI="init.mp4"'),
    playlist.replace('#EXT-X-MAP:URI="init.mp4"','')
]) {
    assert.equal(validNativePlaylist(bad),false);
    assert.equal(trimPlaylist(bad,8,true),null);
    assert.equal(rewriteNativePlaylist(bad, name=>name),null);
}
const args = buildNativeOutputArgs('/tmp/native',7200,4);
assert.equal(args[args.indexOf('-c:v')+1],'copy');
assert.equal(args[args.indexOf('-hls_segment_type')+1],'fmp4');
assert.equal(args[args.indexOf('-hls_list_size')+1],'1800');
assert.ok(!args.includes('-vf'));
assert.ok(!args[args.indexOf('-hls_flags')+1].includes('append_list'));
// Exercise drive-letter and UNC Windows paths even on Linux CI.
for (const [directory, expected] of [
    ['C:\\DVR buffers\\generation', 'C:/DVR buffers/generation'],
    ['\\\\server\\share\\generation', '//server/share/generation']
]) {
    const windows = buildNativeOutputArgs(directory,7200,4,path.win32);
    assert.equal(windows[windows.indexOf('-hls_segment_filename')+1],expected+'/seg%010d.m4s');
    assert.equal(windows.at(-1),expected+'/index.m3u8');
}
console.log('Timeshift native playlist tests passed.');
