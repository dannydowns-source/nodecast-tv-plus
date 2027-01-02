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
        },setInterval,clearInterval,setTimeout,clearTimeout,process,console,Buffer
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
    const timeshift={resolveChannel:async()=>({mediaUrl:request.mediaUrl}),prepareBurstSyncHandoff:({acquireWriter})=>{
        try{return {dispose:acquireWriter()};}catch{return null;}
    }};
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
    assert.equal(app.prepareBurstSyncHandoff({}),null,'an active recording cannot be interrupted');
    await assert.rejects(dep.withReservation(()=>assert.fail('BurstSync raced shared DVR')),/Recorder busy/);
    assert.equal((await call('/save-buffer',req)).status,409);
    finish();
    const plan=app.prepareBurstSyncHandoff({});
    assert.ok(plan);assert.equal((await call('/start-shared',req)).status,409);
    assert.equal((await call('/save-buffer',req)).status,409);plan.dispose();
    const held=deferred(),running=dep.withReservation(()=>held.promise);
    assert.equal((await call('/start-shared',req)).status,409);
    assert.equal((await call('/save-buffer',req)).status,409);
    held.resolve();await running;
    assert.equal((await call('/save-buffer',req)).status,201);assert.equal(clipCalled,1);
    await app.shutdown();assert.equal(app.burstSyncRecordingDependencies(),null);
    assert.throws(()=>dep.withReservation(()=>assert.fail('late work')),/Server stopping/);
});

test('timeshift attach route passes verified session rather than client-supplied identity',async()=>{
    const routes={};let attached;
    const router={use(){},get(){},post(p,fn){routes[p]=fn;}};
    load('server/routes/timeshift.js',{
        express:{Router:()=>router},'../auth':{requireAuth(){}},
        '../services/timeshiftService':{attachChannel:async input=>{attached=input;return {captureId:'capture',viewerLeaseId:'lease'};}},
        '../services/timeshiftNative':{},'../config/basePath':{requestBasePath:()=>'',withBasePath:p=>p}
    });
    const res={set(){return this;},json(){}};
    await routes['/sources/:sourceId/attach']({params:{sourceId:'1'},body:{itemId:'1',sessionId:'forged',authEpoch:999,viewerId:99},
        user:{id:7},authSession:{sid:'verified-session',authEpoch:3}},res);
    assert.equal(attached.viewerId,7);assert.equal(attached.sessionId,'verified-session');assert.equal(attached.authEpoch,3);
});
test('actual timeshift service composes owner-bound stop plan and refuses a new viewer under the handoff barrier',async()=>{
    const os=require('node:os'),fsp=require('node:fs/promises');
    const {ConnectionGuard}=require('../server/services/burstSyncCore');
    const {dvrViewerBinding}=require('../server/services/burstSyncDvrHandoff');
    const root=await fsp.mkdtemp(path.join(os.tmpdir(),'burstsync-dvr-composition-'));
    const guard=new ConnectionGuard(),recorder=manager(),key='a'.repeat(64),childTokens=new WeakMap();
    const source={id:1,type:'xtream',enabled:true,connectionRevision:2,url:'https://fixture.invalid',username:'fixture',password:'fixture'};
    const {createTimeshiftService}=load('server/services/timeshiftService.js',{
        '../db':{sources:{getById:async()=>source},sourceConnectionRevision:s=>s.connectionRevision,dataDir:root},
        '../db/sqlite':{getDb:()=>{throw Error('unexpected DB');}},
        './mediaAccess':{authorizeMediaUrl:async u=>u},
        './mediaToolNetwork':{spawnMediaTool:()=>{throw Error('unexpected process');},mediaToolLeaseTokens:c=>childTokens.get(c)||null},
        './burstSyncOwnership':{guard},'./burstSyncDvrHandoff':require('../server/services/burstSyncDvrHandoff'),
        './ffmpegBinary':{resolveFFmpegPath:()=>({path:'/test/ffmpeg'})},
        './urlSecurity':{FFMPEG_PROTOCOL_WHITELIST:'http,https,tcp'},
        './timeshiftIdentity':{createCaptureKey:()=>key},'./timeshiftPlaylist':{trimPlaylist:p=>p},
        './recordingStoragePolicy':{readRecordingStorage:async()=>({})},
        './timeshiftStorage':{sweepTimeshiftStorage:async()=>({canWrite:true}),removeOwnedNativeGeneration:async()=>{}},
        './timeshiftHandoff':{confirmChildRelease:async child=>{if(child)await child.kill();}},
        './timeshiftNative':require('../server/services/timeshiftNative')
    });
    const service=createTimeshiftService({rootDirectory:root,loadCaptureRecord:()=>null,getSource:async()=>source,
        getChannel:async(_id,item_id)=>({item_id}),authorizeUrl:async u=>u,ffmpegPath:'/test/ffmpeg',
        persist:()=>{},persistSegments:()=>{},clearSegmentIndex:()=>{},deleteCaptureRecord:()=>{},
        spawnTool:(_command,args)=>{
            const child=new EventEmitter(),token=guard.beginOrdinary();
            childTokens.set(child,[token]);child.exitCode=null;
            child.kill=async()=>{child.exitCode=0;await guard.finishOrdinary(token,()=>true);childTokens.set(child,[]);child.emit('close',0);};
            const playlist=args.at(-1),segment='seg1234567890.ts';
            fs.writeFileSync(path.join(path.dirname(playlist),segment),'fixture');
            fs.writeFileSync(playlist,'#EXTM3U\n#EXTINF:4.000,\n'+segment+'\n');
            return child;
        }
    });
    let plan,barrier;
    try{
        const attached=await service.attachChannel({sourceId:1,itemId:'1',viewerId:7,sessionId:'session-one',authEpoch:3});
        const status=await service.getStatus({captureId:attached.captureId,viewerId:7,viewerLeaseId:attached.viewerLeaseId});
        assert.equal(status.state,'live');
        const capture=service._captures.get(attached.captureId);
        assert.equal(capture.viewers.get(attached.viewerLeaseId).sessionBinding,dvrViewerBinding('session-one',3));
        const args={owner:7,sessionId:'session-one',authEpoch:3,pair:{accountKey:key,resolved:[{sourceId:1,source,channel:{item_id:'1'}}]},
            acquireWriter:()=>recorder.acquireWriterReservation()};
        assert.equal(service.prepareBurstSyncHandoff({...args,sessionId:'session-two'}),null);
        const writer=recorder.acquireWriterReservation();
        assert.equal(service.prepareBurstSyncHandoff(args),null);writer();
        plan=service.prepareBurstSyncHandoff(args);assert.ok(plan);assert.equal(recorder.starting,true);
        barrier=guard.beginHandoff(key,plan.ordinaryTokens);
        await assert.rejects(service.attachChannel({sourceId:1,itemId:'1',viewerId:8,sessionId:'other',authEpoch:0}),e=>e.statusCode===503);
        assert.equal(await plan.release(barrier),true);
        assert.equal(service._captures.size,0);assert.equal(guard.handoffDrained(barrier),true);
        assert.equal(recorder.starting,true);plan.dispose();assert.equal(recorder.starting,false);
        assert.ok(guard.endAdmission(barrier));barrier=null;
    }finally{
        plan?.dispose();
        await service.shutdown();
        if(barrier)guard.endAdmission(barrier);
        await fsp.rm(root,{recursive:true,force:true});
    }
});
