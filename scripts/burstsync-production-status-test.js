'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {createBurstSyncApplicationBindings}=require('../server/services/burstSyncApplicationBindings');

test('production discovery and local pair preflight are authenticated and never admit or open a provider',async()=>{
    const routes=[],middleware=[],auth={requireAuth(){}};
    let enabled=true,hidden=false,revoked=false,lookups=0;
    const database={
        sources:{getById:async id=>{lookups++;return {id,type:'xtream',enabled,url:'https://fixture.invalid',
            username:id===2?'other':'fixture',password:'synthetic',catalogueBaseline:{connectionRevision:1}};}},
        users:{getById:async id=>id===7?{id}:null},
        userSecurity:{isSessionCurrent:(_user,s)=>!revoked&&s.sid==='login'&&s.authEpoch===3},
        sourceConnectionRevision:()=>1
    };
    const router={use:fn=>middleware.push(fn),get:(path,...handlers)=>routes.push({method:'GET',path,handlers}),
        post:(path,...handlers)=>routes.push({method:'POST',path,handlers})};
    const module={exports:{}},root=path.join(__dirname,'..');
    vm.runInNewContext(fs.readFileSync(path.join(root,'server/routes/burstSyncStatus.js'),'utf8'),{
        module,require:name=>{
            if(name==='express')return {Router:()=>router};
            if(name==='../auth')return auth;
            if(name==='express-rate-limit')return {rateLimit:()=>()=>{}};
            if(name==='../services/burstSyncApplicationBindings')return {createBurstSyncApplicationBindings};
            if(name==='../db')return database;
            if(name==='../db/sqlite')return {getDb:()=>({prepare:()=>({all:(sourceId,itemId)=>hidden?[]:[{id:sourceId+':'+itemId,item_id:itemId}]})})};
            if(name==='../config/security')return {jwtSecret:'s'.repeat(32)};
            assert.fail('Unexpected production dependency: '+name);
        }
    });
    assert.equal(middleware[0],auth.requireAuth);assert.equal(routes.length,2);
    assert.deepEqual(routes.map(r=>[r.method,r.path]),[['GET','/status'],['POST','/preflight']]);
    const invoke=async(route,req)=>{
        const res={statusCode:200,headers:{},set(key,value){this.headers[key]=value;return this;},
            status(code){this.statusCode=code;return this;},json(value){this.body=value;return this;}};
        await route.handlers.at(-1)(req,res);
        assert.equal(res.headers['Cache-Control'],'no-store');
        assert.equal(res.body.supported,false);assert.equal(res.body.mode,'single');
        assert.doesNotMatch(JSON.stringify(res.body),/fixture|synthetic|accountKey|channelKeys|sessionId/);
        return res.body;
    };
    assert.equal((await invoke(routes[0],{body:{supported:true,globalExclusivityVerified:true}})).reason,'provider_verification_required');
    const channels=[{sourceId:1,itemId:'1'},{sourceId:1,itemId:'2'}];
    const viewer={user:{id:7},authSession:{sid:'login',authEpoch:3}};
    const check=async(body,request=viewer)=>(await invoke(routes[1],{...request,body})).reason;
    assert.equal(await check({channels},{user:{id:7}}),'viewer_identity_unconfirmed');
    assert.equal(lookups,0);
    assert.equal(await check({channels:[{sourceId:1,itemId:'https://fixture.invalid'},channels[1]]}),'channel_pair_unavailable');
    assert.equal(lookups,0);
    assert.equal(await check({channels,supported:true,globalExclusivityVerified:true,sessionId:'forged'}),'provider_verification_required');
    assert.equal(await check({channels:[channels[0],{sourceId:2,itemId:'2'}]}),'channel_pair_unavailable');
    assert.equal(await check({channels:[channels[0],channels[0]]}),'channel_pair_unavailable');
    hidden=true;assert.equal(await check({channels}),'channel_pair_unavailable');hidden=false;
    enabled=false;assert.equal(await check({channels}),'channel_pair_unavailable');enabled=true;
    revoked=true;assert.equal(await check({channels}),'viewer_identity_unconfirmed');
    const index=fs.readFileSync(path.join(root,'server/index.js'),'utf8');
    assert.ok(index.indexOf("app.use('/api', auth.requireSameOrigin)")<index.indexOf("app.use('/api/burstsync', require('./routes/burstSyncStatus'))"));
    assert.ok(index.indexOf("app.use('/api', auth.requireSameOrigin)")<index.indexOf("app.use('/api/burstsync/local', burstSyncRuntime.router)"));
    assert.ok(index.indexOf('await burstSyncRuntime.initialize()')<index.indexOf('await loadPlugins()'));
    assert.ok(index.indexOf('await burstSyncRuntime.shutdown()')<index.indexOf("await require('./routes/recordings').shutdown()"));
    assert.equal((await invoke(routes[0],{app:{locals:{burstSyncStatus:()=>({state:'recovery_required',sessionId:'never expose'})}}})).reason,'provider_recovery_required');
});

const {BurstSyncAdmission}=require('../server/services/burstSyncAdmission');
const {ConnectionGuard}=require('../server/services/burstSyncCore');
const {BurstSyncJournal}=require('../server/services/burstSyncJournal');
const {RecordingCatalogue}=require('../server/services/recordingCatalogue');
const fsp=require('node:fs/promises'),os=require('node:os');
function runtimeFactory(){
    const module={exports:{}};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../server/services/burstSyncRuntime.js'),'utf8'),{
        module,require:name=>{
            if(name==='node:path')return path;
            if(name==='./burstSyncAdmission')return {BurstSyncAdmission};
            if(name==='./burstSyncApplicationBindings')return {createBurstSyncApplicationBindings};
            if(name==='./burstSyncStore')return {createTsProbe:()=>()=>assert.fail('unsupported provider must not probe')};
            if(name==='../routes/burstSyncLocal')return {createBurstSyncLocalRouter:input=>input};
            assert.fail('Unexpected runtime dependency '+name);
        }
    });
    return module.exports.createBurstSyncRuntime;
}
function runtimeDeps(root,guard,{recording=null,providerFor}={}){
    const source={id:1,type:'xtream',enabled:true,url:'https://fixture.invalid',username:'fixture',password:'synthetic',
        catalogueBaseline:{connectionRevision:1}};
    const database={dataDir:root,sources:{getById:async()=>source},users:{getById:async id=>({id})},
        userSecurity:{isSessionCurrent:(_user,s)=>s.sid==='login'&&s.authEpoch===0},sourceConnectionRevision:()=>1};
    return {database,getContentDb:()=>({prepare:()=>({all:(id,item)=>[{id:id+':'+item,item_id:item}]})}),
        secret:'s'.repeat(32),guard,requireAuth:()=>{},recordings:{
            burstSyncRecordingDependencies:()=>recording,
            prepareBurstSyncHandoff:()=>assert.fail('unsupported provider must not interrupt DVR')
        },...(providerFor?{trustedProviderFor:providerFor}:{})};
}
const request={owner:7,sessionId:'login',authEpoch:0,channels:[{sourceId:1,itemId:'1'},{sourceId:1,itemId:'2'}]};
test('mounted runtime denies ordinary user claims before initialization and with no trusted adapter',async t=>{
    const root=await fsp.mkdtemp(path.join(os.tmpdir(),'burstsync-runtime-'));
    const guard=new ConnectionGuard(),factory=runtimeFactory();
    const recording={catalogue:new RecordingCatalogue(path.join(root,'recordings')),ffmpeg:path.join(root,'ffmpeg'),ffprobe:path.join(root,'ffprobe'),withReservation:()=>assert.fail('unexpected recording')};
    const deps=runtimeDeps(root,guard,{recording});
    const runtime=factory(deps);
    t.after(async()=>{await runtime.shutdown();await fsp.rm(root,{recursive:true,force:true});});
    assert.equal(runtime.router.requireAuth,deps.requireAuth);
    assert.equal(runtime.router.admission.media,runtime.router.media);
    assert.equal((await runtime.router.admission.admit(request)).reason,'admission_unavailable');
    await runtime.initialize();
    assert.equal((await runtime.preflight(request)).canAttempt,undefined);
    const ordinary=guard.beginOrdinary();
    const result=await runtime.router.admission.admit({...request,supported:true,globalExclusivityVerified:true});
    assert.equal(result.reason,'provider_replay_unverified');
    assert.equal(guard.ordinaryStatus().active,1);
    assert.equal(await new BurstSyncJournal(path.join(root,'burstsync')).read(),null);
    assert.equal(runtime.status().state,'unavailable');
    await guard.finishOrdinary(ordinary,()=>true);
});
test('unmanaged binaries deny trusted provider hook and production startup retains crash recovery barrier',async t=>{
    const root=await fsp.mkdtemp(path.join(os.tmpdir(),'burstsync-runtime-crash-'));
    const guard=new ConnectionGuard(),factory=runtimeFactory();
    const journal=new BurstSyncJournal(path.join(root,'burstsync'));
    const runtime=factory(runtimeDeps(root,guard,{providerFor:()=>assert.fail('unmanaged binary provider hook cannot run')}));
    t.after(async()=>{await runtime.shutdown();await fsp.rm(root,{recursive:true,force:true});});
    await journal.create('a'.repeat(64));
    const status=await runtime.initialize();
    assert.equal(status.state,'recovery_required');
    assert.equal(runtime.status().reason,'provider_recovery_required');
    assert.throws(()=>guard.beginOrdinary(),{code:'connection_busy'});
    assert.equal((await runtime.router.admission.admit(request)).reason,'provider_recovery_required');
    assert.equal(await runtime.shutdown(),false);
    assert.ok(await journal.read());
    // A clean unmanaged instance has no capability hook either.
    const clean=await fsp.mkdtemp(path.join(os.tmpdir(),'burstsync-runtime-clean-'));
    const next=factory(runtimeDeps(clean,new ConnectionGuard(),{providerFor:()=>assert.fail('unmanaged hook called')}));
    try{await next.initialize();assert.equal((await next.router.admission.admit(request)).reason,'provider_replay_unverified');}
    finally{await next.shutdown();await fsp.rm(clean,{recursive:true,force:true});}
});
