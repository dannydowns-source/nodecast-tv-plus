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
assert.match(trimPlaylist(playlist, 1), /seg0000000043.ts/);
assert.doesNotMatch(trimPlaylist(playlist, 1), /seg0000000042.ts/);
assert.equal(trimPlaylist(trimmed, 7), trimmed);
const noSequence = playlist.replace(/^#EXT-X-(?:MEDIA|DISCONTINUITY)-SEQUENCE:.*\n/gm, '');
assert.match(trimPlaylist(noSequence, 7), /#EXT-X-MEDIA-SEQUENCE:1\n/);
console.log('Timeshift playlist tests passed.');
