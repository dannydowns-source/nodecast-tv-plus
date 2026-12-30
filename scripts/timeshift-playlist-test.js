'use strict';

const assert = require('node:assert/strict');
const { trimPlaylist } = require('../server/services/timeshiftPlaylist');

const playlist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:8',
    '#EXT-X-MEDIA-SEQUENCE:41',
    '#EXT-X-DISCONTINUITY-SEQUENCE:2',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:7.500,',
    '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00.000Z',
    'seg0000000041.ts',
    '#EXTINF:3.000,',
    'seg0000000042.ts',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:4.000,',
    '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:10.500Z',
    'seg0000000043.ts',
    ''
].join('\n');
assert.equal(trimPlaylist(playlist, 120), playlist);
const trimmed = trimPlaylist(playlist, 7);
assert.match(trimmed, /#EXT-X-MEDIA-SEQUENCE:42\n/);
assert.match(trimmed, /#EXT-X-DISCONTINUITY-SEQUENCE:3\n/);
assert.doesNotMatch(trimmed, /seg0000000041/);
assert.match(trimmed, /#EXTINF:3\.000,\nseg0000000042\.ts/);
assert.match(trimmed, /#EXT-X-DISCONTINUITY\n#EXTINF:4\.000,/);
assert.match(trimmed, /#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:10.500Z/);
assert.equal(trimPlaylist(playlist, 1), null);
assert.equal(trimPlaylist(trimmed, 7), trimmed);
const noSequence = playlist.replace(/^#EXT-X-(?:MEDIA|DISCONTINUITY)-SEQUENCE:.*\n/gm, '');
assert.match(trimPlaylist(noSequence, 7), /#EXT-X-MEDIA-SEQUENCE:1\n/);
console.log('Timeshift playlist tests passed.');

 // Simulate six hours of variable-duration media, without a six-hour wait.
 const start = Date.UTC(2026,0,1);
 let elapsed = 0;
 const lines = ['#EXTM3U','#EXT-X-VERSION:3','#EXT-X-TARGETDURATION:9','#EXT-X-MEDIA-SEQUENCE:0'];
 for(let i=0;i<5400;i++){
     const duration = [2,4,6][i%3];
     lines.push('#EXT-X-PROGRAM-DATE-TIME:'+new Date(start+elapsed*1000).toISOString(),
         '#EXTINF:'+duration+',','seg'+String(i).padStart(10,'0')+'.ts');
     elapsed += duration;
 }
 const long = trimPlaylist(lines.join('\n'),7200);
 const total = [...long.matchAll(/#EXTINF:([\d.]+)/g)].reduce((n,m)=>n+Number(m[1]),0);
 assert.ok(total<=7200 && total>7194);
 assert.match(long,/seg0000005399\.ts/);
 assert.equal(trimPlaylist(long,7200),long);
 const gap = ['#EXTM3U','#EXT-X-TARGETDURATION:4','#EXT-X-MEDIA-SEQUENCE:0',
 '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z','#EXTINF:4,','seg0000000000.ts',
 '#EXT-X-DISCONTINUITY','#EXT-X-PROGRAM-DATE-TIME:2026-01-01T03:00:00Z','#EXTINF:4,','seg0000000001.ts'].join('\n');
 assert.doesNotMatch(trimPlaylist(gap,7200),/seg0000000000/);
 console.log('Long-duration retention tests passed.');
