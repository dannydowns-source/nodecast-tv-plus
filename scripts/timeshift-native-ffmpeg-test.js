'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {buildNativeOutputArgs,validNativePlaylist,NATIVE_SEGMENT} = require('../server/services/timeshiftNative');
const {trimPlaylist} = require('../server/services/timeshiftPlaylist');
const {resolveFFmpegPath} = require('../server/services/ffmpegBinary');

const root = fs.mkdtempSync(path.join(os.tmpdir(),'nodecast-native-hevc-'));
function run(command,args) {
    const result = spawnSync(command,args,{encoding:'utf8',timeout:120000});
    assert.equal(result.status,0,result.stderr || String(result.error || result.signal));
    return result.stdout;
}
try {
    const ffmpeg = resolveFFmpegPath().path;
    assert.ok(ffmpeg,'FFmpeg required');
    const input = path.join(root,'input.ts');
    const output = path.join(root,'buffer');
    fs.mkdirSync(output);
    run(ffmpeg,[
        '-hide_banner','-loglevel','error','-filter_threads','1',
        '-f','lavfi','-i','testsrc2=size=3840x2160:rate=2',
        '-f','lavfi','-i','anullsrc=r=48000:cl=stereo',
        '-t','8','-c:v','libx265','-pix_fmt','yuv420p10le','-preset','ultrafast',
        '-threads:v','2','-x265-params','pools=2:frame-threads=1:log-level=error:keyint=4:min-keyint=4:scenecut=0',
        '-c:a','aac',input
    ]);
    run(ffmpeg,['-hide_banner','-loglevel','error','-i',input,...buildNativeOutputArgs(output,6,2)]);
    const playlist = fs.readFileSync(path.join(output,'index.m3u8'),'utf8');
    assert.equal(validNativePlaylist(playlist),true,playlist);
    const trimmed = trimPlaylist(playlist,6,true);
    assert.ok(trimmed && validNativePlaylist(trimmed));
    const segment = trimmed.split(/\r?\n/).find(line=>NATIVE_SEGMENT.test(line));
    assert.ok(segment);
    const sample = path.join(root,'sample.mp4');
    fs.writeFileSync(sample,Buffer.concat([fs.readFileSync(path.join(output,'init.mp4')),fs.readFileSync(path.join(output,segment))]));
    const media = JSON.parse(run('ffprobe',['-v','error','-show_entries','stream=codec_name,codec_type,profile,width,height,pix_fmt','-of','json',sample]));
    const video = media.streams.find(stream=>stream.codec_type==='video');
    assert.equal(video.codec_name,'hevc');
    assert.equal(video.profile,'Main 10');
    assert.equal(video.width,3840);
    assert.equal(video.height,2160);
    assert.equal(video.pix_fmt,'yuv420p10le');
    assert.equal(media.streams.find(stream=>stream.codec_type==='audio')?.codec_name,'aac');
    console.log('Native DVR fMP4 HEVC 4K/Main10 video-copy and AAC test passed.');
} finally {
    fs.rmSync(root,{recursive:true,force:true});
}
