'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {EventEmitter}=require('node:events');
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
function load(file,dependencies){
    const module={exports:{}};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname,'..',file),'utf8'),{
        module,require:specifier=>{
            if(Object.hasOwn(dependencies,specifier))return dependencies[specifier];
            if(specifier.startsWith('node:'))return require(specifier);
            throw Error('Unexpected dependency: '+specifier);
        },setInterval,clearInterval,setTimeout,clearTimeout
    },{filename:file});
    return module.exports;
}
function catalogue(){
    return {reclaim:async()=>({canFit:true}),create:async()=>({id:'clip'}),
        transition:async()=>{},mediaPath:()=>'/test/clip.ts'};
}
const {PermanentRecorder}=load('server/services/permanentRecorder.js',{
    './recordingCatalogue':{RecordingCatalogue:class{}},
    './mediaAccess':{authorizeMediaUrl:async x=>x},
    './mediaToolNetwork':{spawnMediaTool:()=>{throw Error('Unexpected media process');}},
    './ffmpegBinary':{resolveFFmpegPath:()=>({path:'/test/ffmpeg'})},
    './urlSecurity':{FFMPEG_PROTOCOL_WHITELIST:'http'}
});
function manager(options={}){
    return new PermanentRecorder('/test',{catalogue:catalogue(),...options});
}
const request={title:'test',ownerId:1,mediaUrl:'https://example.invalid/test',durationSeconds:5};
test('single synchronous writer reservation rejects competing clip and separate provider recording',async()=>{
    const r=manager(),work=deferred();
    const running=r.withWriterReservation(()=>work.promise);
    assert.equal(r.starting,true);
    await assert.rejects(r.start(request),/Recorder busy/);
    await assert.rejects(r.withWriterReservation(()=>assert.fail('competing clip ran')),/Recorder busy/);
    work.resolve('saved');
    assert.equal(await running,'saved');assert.equal(r.starting,false);
    await assert.rejects(r.withWriterReservation(()=>{throw Error('clip failed');}),/clip failed/);
    assert.equal(await r.withWriterReservation(()=>42),42);
    const old=r.acquireWriterReservation();old();
    const current=r.acquireWriterReservation();old();
    assert.equal(r.starting,true);current();
});
test('active separate recording blocks local writer until actual close',async()=>{
    const child=new EventEmitter();child.kill=()=>true;
    const r=manager({spawn:()=>child});
    await r.start(request);
    assert.equal(r.active.size,1);assert.equal(r.starting,false);
    await assert.rejects(r.withWriterReservation(()=>assert.fail('clip raced provider recording')),/Recorder busy/);
    child.emit('close',0);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(r.active.size,0);
    assert.equal(await r.withWriterReservation(()=>true),true);
});
test('shutdown blocks new writers, waits for local clip cleanup and prevents pending provider spawn',async()=>{
    const r=manager(),work=deferred();
    const pending=r.withWriterReservation(()=>work.promise);
    let drained=false;
    const closing=r.shutdown().then(()=>{drained=true;});
    await Promise.resolve();assert.equal(drained,false);
    await assert.rejects(r.withWriterReservation(()=>assert.fail('late clip')),/Recorder busy/);
    work.resolve();await pending;await closing;assert.equal(drained,true);
    const authorized=deferred();let spawned=false;
    const other=manager({authorize:()=>authorized.promise,spawn:()=>{spawned=true;}});
    const starting=other.start(request);const stopped=other.shutdown();
    authorized.resolve(request.mediaUrl);
    await assert.rejects(starting,/Unable to start recording/);await stopped;
    assert.equal(spawned,false);assert.equal(other.starting,false);
});
test('real route composition shares one manager and never provides unmanaged binaries',async()=>{
    const routes={};const recorder=manager();let source='system',finish,clipCalled=0;
    const router={use(){},get(){},post(p,fn){routes[p]=fn;},delete(){},patch(){}};
    const timeshift={resolveChannel:async()=>({mediaUrl:request.mediaUrl})};
    class Shared {
        async start({onFinish}){finish=onFinish;return {id:'shared'};}
        async shutdown(){finish?.();}
    }
    const app=load('server/routes/recordings.js',{
        express:{Router:()=>router},'../db':{dataDir:'/test'},'../auth':{requireAuth(){}},
        '../services/permanentRecorder':{PermanentRecorder:class{constructor(){return recorder;}}},
        '../services/timeshiftService':timeshift,
        '../services/smartRecordBuffer':{saveRecentDvr:async()=>{clipCalled++;return {id:'recent'};}},
        '../services/sharedDvrRecorder':{SharedDvrRecorder:Shared},
        '../services/recordingPlayback':{RecordingPlayback:class{}},
        '../services/recordingStoragePolicy':{readRecordingStorage:async()=>({})},
        '../services/ffmpegBinary':{resolveFFmpegPath:()=>({source,path:'/test/ffmpeg'}),resolveFFprobePath:()=>({source,path:'/test/ffprobe'})},
        '../services/recordingScheduler':{RecordingScheduler:class{}}
    });
    assert.equal(app.burstSyncRecordingDependencies(),null);
    source='managed';const dep=app.burstSyncRecordingDependencies();
    assert.equal(dep.catalogue,recorder.catalogue);
    const call=async(p,body)=>{
        let status=200,result;
        const res={status(s){status=s;return this;},json(x){result=x;this.headersSent=true;return this;}};
        await routes[p]({body,user:{id:1}},res);return {status,result};
    };
    const req={captureId:'capture',viewerLeaseId:'lease',title:'test',durationSeconds:5,seconds:5};
    assert.equal((await call('/start-shared',req)).status,201);
    await assert.rejects(dep.withReservation(()=>assert.fail('BurstSync raced shared DVR')),/Recorder busy/);
    assert.equal((await call('/save-buffer',req)).status,409);
    finish();
    const held=deferred(),running=dep.withReservation(()=>held.promise);
    assert.equal((await call('/start-shared',req)).status,409);
    assert.equal((await call('/save-buffer',req)).status,409);
    held.resolve();await running;
    assert.equal((await call('/save-buffer',req)).status,201);assert.equal(clipCalled,1);
    await app.shutdown();assert.equal(app.burstSyncRecordingDependencies(),null);
    assert.throws(()=>dep.withReservation(()=>assert.fail('late work')),/Server stopping/);
});
