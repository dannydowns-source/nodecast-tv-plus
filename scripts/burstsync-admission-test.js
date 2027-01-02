'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {ConnectionGuard}=require('../server/services/burstSyncCore');
const {BurstSyncJournal}=require('../server/services/burstSyncJournal');
const {BurstSyncAdmission,createViewerPrincipal}=require('../server/services/burstSyncAdmission');
const A='a'.repeat(64),B='b'.repeat(64),START=1700000000000,SECRET='s'.repeat(32);
const channels=[{sourceId:1,itemId:'1'},{sourceId:1,itemId:'2'}];
const source={id:1,type:'xtream',enabled:1,url:'https://fixture.example',username:'demo',password:'secret'};
const request={owner:7,sessionId:'authorized-viewer-session',channels};
const principal=createViewerPrincipal(SECRET,request.owner,request.sessionId);
const proof=(r,active)=>({accountKey:r.accountKey,operationId:r.operationId,objectId:r.objectId,
    released:active===0,activeConnections:active,checkedAtMs:Date.now()});
async function fixture(t,{unsupported=false,release=true,handoff=false,handoffApproved=true,handoffProof=true,drain=true,timestamped=true,proofOverride={}}={}){
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'burstsync-admission-'));
    const guard=new ConnectionGuard();
    const journal=new BurstSyncJournal(root);
    let elapsed=0,active=0,peak=0,requests=0,releaseAllowed=release,allowed=true,ordinary=null,stops=0,disposals=0,handoffAllowed=handoffProof;
    const manager=new BurstSyncAdmission({root,secret:SECRET,guard,clock:()=>START+elapsed,monotonic:()=>elapsed,
        resolveChannel:async(id,itemId)=>({sourceId:id,source:{...source},key:itemId==='1'?A:B,channel:{item_id:itemId}}),
        authorizePair:()=>allowed,isViewerCurrent:()=>allowed,probe:()=>true,
        ...(handoff?{prepareHandoff:({owner,sessionId,principal:viewer})=>{
            if(owner!==request.owner||sessionId!==request.sessionId||viewer!==principal)return null;
            return {ordinaryTokens:[ordinary],dispose:()=>{disposals++;},release:async()=>{
                stops++;
                assert.ok(await journal.read(),'journal must precede DVR stop');
                assert.throws(()=>guard.beginOrdinary(),{code:'connection_busy'});
                if(drain)await guard.finishOrdinary(ordinary,()=>true);
                return true;
            }};
        }}:{}),
        providerFor:pair=>unsupported?null:{
            stillAuthorized:()=>allowed,
            ...(handoff?{authorizeHandoff:()=>handoffApproved,
                verifyHandoffRelease:({accountKey,journalId})=>({accountKey,journalId,released:handoffAllowed,
                    globalExclusivityVerified:true,allOwnedTransportsClosed:true,
                    activeConnections:handoffAllowed?0:1,checkedAtMs:START+elapsed,...proofOverride})}:{}),
            inspectAccount:()=>({accountKey:pair.accountKey,channelKeys:pair.channelKeys,authorized:true,
                replayAuthorized:true,globalExclusivityVerified:true,accountLimit:1,externalConnections:0,
                existingInputClosed:true,timestamped,exactRange:true,independentRanges:true,
                retentionMs:7200000,availableDelayMs:4000,sampleStartMs:START-60000}),
            resolveReplay:r=>'https://fixture.example/'+r.channelKey+'/'+r.startMs+'/'+r.endMs+'/index.m3u8',
            resolveTarget:url=>({url}),
            requestObject:async({url})=>{
                requests++;active++;peak=Math.max(peak,active);
                assert.throws(()=>guard.beginOrdinary(),{code:'connection_busy'});
                assert.ok(await journal.read(),'crash marker must predate every capture');
                const [channel,start,end,name]=new URL(url).pathname.slice(1).split('/');
                let body;
                if(name==='index.m3u8'){
                    const lines=['#EXTM3U'];
                    for(let at=Number(start);at+4000<=Number(end);at+=4000)
                        lines.push('#EXT-X-PROGRAM-DATE-TIME:'+new Date(at).toISOString(),'#EXTINF:4.000,',at+'.ts');
                    lines.push('#EXT-X-ENDLIST','');body=Buffer.from(lines.join('\n'));elapsed+=100;
                }else{body=Buffer.from(channel+':'+name.slice(0,-3));elapsed+=950;}
                active--;return {body,closed:true,error:null};
            },
            verifyProviderRelease:r=>proof(r,releaseAllowed?active:1),
            verifyAbsoluteTime:({request:r,segment,media,objectId,sha256})=>({
                verified:media.equals(Buffer.from(r.channelKey+':'+segment.startMs)),independent:true,
                channelKey:r.channelKey,operationId:r.operationId,objectId,sha256,startMs:segment.startMs,endMs:segment.endMs})
        }});
    await manager.initialize();
    if(handoff){ordinary=guard.beginOrdinary();}
    t.after(async()=>{await manager.shutdown();await fs.rm(root,{recursive:true,force:true});});
    return {root,manager,guard,journal,requests:()=>requests,peak:()=>peak,release:()=>{releaseAllowed=true;},
        advance:ms=>{elapsed+=ms;},revoke:()=>{allowed=false;},stops:()=>stops,disposals:()=>disposals,
        allowHandoffProof:()=>{handoffAllowed=true;},finishDvr:()=>guard.finishOrdinary(ordinary,()=>true)};
}
test('admission denies unknown provider and active ordinary media without opening provider objects',async t=>{
    const f=await fixture(t,{unsupported:true});
    assert.equal((await f.manager.admit(request)).reason,'provider_replay_unverified');
    assert.equal(f.requests(),0);assert.equal(await f.journal.read(),null);
    const revoked=await fixture(t);
    revoked.revoke();
    assert.equal((await revoked.manager.admit(request)).reason,'viewer_identity_unconfirmed');
    assert.equal(revoked.requests(),0);
    const live=f.guard.beginOrdinary();
    assert.equal(await f.guard.finishOrdinary(live,()=>true),true);
    const g=await fixture(t);
    const ordinary=g.guard.beginOrdinary();
    assert.equal((await g.manager.admit(request)).reason,'connection_busy');
    assert.equal(g.requests(),0);assert.equal(await g.journal.read(),null);
    await g.guard.finishOrdinary(ordinary,()=>true);
});
test('trusted synthetic provider admission holds global barrier across measurement-to-playback handoff',async t=>{
    const f=await fixture(t);
    const admitted=await f.manager.admit(request);
    assert.equal(admitted.supported,true,JSON.stringify(admitted));
    assert.ok(f.requests()>=24);assert.equal(f.peak(),1);
    assert.ok(await f.journal.read());
    assert.equal((await f.manager.admit(request)).reason,'connection_busy');
    assert.throws(()=>f.guard.beginOrdinary(),{code:'connection_busy'});
    assert.equal(f.manager.media.status(principal,admitted.sessionId).tiles.length,2);
    assert.deepEqual(await f.manager.savePreset(7,principal,admitted.sessionId),{layout:'pip',mainTile:0,audioTile:0});
    assert.equal(await f.manager.readPreset(8),null);
    await f.manager.media.control(principal,admitted.sessionId,{action:'layout',layout:'side-by-side'});
    assert.equal((await f.manager.applyPreset(7,principal,admitted.sessionId)).layout,'pip');
    await assert.rejects(f.manager.savePreset(7,createViewerPrincipal(SECRET,7,'another-login'),admitted.sessionId),{statusCode:404});
    assert.throws(()=>f.manager.media.record(principal,admitted.sessionId,'0',30000),{statusCode:400});
    assert.throws(()=>f.manager.media.status(createViewerPrincipal(SECRET,7,request.sessionId,1),admitted.sessionId),{statusCode:404});
    assert.throws(()=>f.manager.media.status(createViewerPrincipal(SECRET,7,'same-user-other-login'),admitted.sessionId),{statusCode:404});
    assert.equal((await f.manager.media.stop(principal,admitted.sessionId)).canResumeSingle,true);
    assert.equal(await f.journal.read(),null);
    assert.equal(f.manager.status().state,'idle');
    assert.ok(f.guard.beginOrdinary());
});
test('uncertain measurement closure retains journal and admission until exact trusted recovery',async t=>{
    const f=await fixture(t,{release:false});
    const denied=await f.manager.admit(request);
    assert.equal(denied.reason,'provider_recovery_required');
    assert.equal(f.requests(),1);assert.ok(await f.journal.read());
    assert.equal(f.manager.status().state,'recovery_required');
    assert.throws(()=>f.guard.beginOrdinary(),{code:'connection_busy'});
    assert.equal(await f.manager.recoverCurrent(),false);
    f.release();assert.equal(await f.manager.recoverCurrent(),true);
    assert.equal(await f.journal.read(),null);assert.ok(f.guard.beginOrdinary());
});
test('viewer lease expiry cleans up abandoned playback; another login cannot renew the lease',async t=>{
    const f=await fixture(t);
    const admitted=await f.manager.admit(request);
    assert.equal(admitted.supported,true);
    assert.throws(()=>f.manager.media.heartbeat(createViewerPrincipal(SECRET,7,'other-login'),admitted.sessionId),{statusCode:404});
    f.advance(40000);f.manager.media.heartbeat(principal,admitted.sessionId);
    f.advance(40000);await f.manager.sweep();
    assert.ok(await f.journal.read(),'owner heartbeat renewed the viewer lease');
    f.advance(61000);
    await f.manager.sweep();
    assert.equal(await f.journal.read(),null);
    assert.throws(()=>f.manager.media.status(principal,admitted.sessionId),{statusCode:404});
    assert.ok(f.guard.beginOrdinary());
});
test('crash marker survives simulated process replacement; stale or mismatched recovery cannot unlock',async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'burstsync-crash-'));
    const journal=new BurstSyncJournal(root),record=await journal.create(A,START);
    const guard=new ConnectionGuard();
    const manager=new BurstSyncAdmission({root,secret:SECRET,guard,clock:()=>START+10000,resolveChannel:()=>null,
        authorizePair:()=>false,isViewerCurrent:()=>false,probe:()=>true});
    t.after(async()=>{await manager.shutdown();await fs.rm(root,{recursive:true,force:true});});
    assert.equal((await manager.initialize()).state,'recovery_required');
    assert.throws(()=>guard.beginOrdinary(),{code:'connection_busy'});
    assert.equal((await manager.admit(request)).reason,'provider_recovery_required');
    const good={accountKey:A,journalId:record.journalId,released:true,globalExclusivityVerified:true,
        allOwnedTransportsClosed:true,activeConnections:0,checkedAtMs:START+10000};
    assert.equal(await manager.recoverCrash(()=>({...good,checkedAtMs:START})),false);
    assert.equal(await manager.recoverCrash(()=>({...good,journalId:'other'})),false);
    assert.equal(await manager.recoverCrash(()=>({...good,activeConnections:1})),false);
    assert.equal(await manager.recoverCrash(()=>good),true);
    assert.equal(await journal.read(),null);assert.ok(guard.beginOrdinary());
});
test('global admission token prevents ordinary or unrelated exclusive capture during handoff',()=>{
    const guard=new ConnectionGuard(),token=guard.beginAdmission(A);
    const first=guard.reserveSession(A,token);
    assert.ok(guard.releaseSession(A,first));
    assert.throws(()=>guard.beginOrdinary(),{code:'connection_busy'});
    assert.throws(()=>guard.reserveSession(A),{code:'connection_busy'});
    assert.throws(()=>guard.reserveSession(B,token),{code:'connection_busy'});
    const next=guard.reserveSession(A,token);
    assert.equal(guard.endAdmission(token),false);
    assert.ok(guard.releaseSession(A,next));
    assert.ok(guard.endAdmission(token));assert.ok(guard.beginOrdinary());
});

test('exclusive DVR handoff drains the existing input under journal, then admits two local tiles',async t=>{
    const f=await fixture(t,{handoff:true});
    const second=f.guard.beginOrdinary();
    await f.guard.finishOrdinary(second,()=>true);
    const admitted=await f.manager.admit(request);
    assert.equal(admitted.supported,true,JSON.stringify(admitted));
    assert.equal(f.stops(),1);assert.equal(f.disposals(),1);assert.equal(f.peak(),1);
    assert.ok(f.requests()>=24);
    assert.deepEqual(f.guard.ordinaryStatus(),{active:0,closing:0,quarantined:0});
    assert.equal(f.manager.media.status(principal,admitted.sessionId).tiles.length,2);
    assert.throws(()=>f.guard.beginOrdinary(),{code:'connection_busy'});
    assert.equal((await f.manager.media.stop(principal,admitted.sessionId)).canResumeSingle,true);
    assert.equal(await f.journal.read(),null);assert.ok(f.guard.beginOrdinary());
});
test('unapproved provider or foreign viewer cannot interrupt ordinary DVR',async t=>{
    for(const options of [{unsupported:true},{handoffApproved:false},{}]){
        const f=await fixture(t,{handoff:true,...options});
        const result=await f.manager.admit({...request,...(!Object.keys(options).length?{sessionId:'other-login'}:{})});
        assert.equal(result.supported,false);assert.equal(f.stops(),0);assert.equal(f.requests(),0);
        assert.equal(await f.journal.read(),null);assert.equal(f.guard.ordinaryStatus().active,1);
        assert.ok(f.guard.beginOrdinary());
    }
});
test('handoff does not open replay before all local leases drain AND exact provider release is proven',async t=>{
    const f=await fixture(t,{handoff:true,drain:false,handoffProof:false});
    assert.equal((await f.manager.admit(request)).reason,'provider_recovery_required');
    assert.equal(f.stops(),1);assert.equal(f.disposals(),1);assert.equal(f.requests(),0);assert.ok(await f.journal.read());
    assert.equal(f.manager.status().state,'recovery_required');
    assert.throws(()=>f.guard.beginOrdinary(),{code:'connection_busy'});
    assert.equal(await f.manager.recoverCurrent(),false);
    f.allowHandoffProof();
    assert.equal(await f.manager.recoverCurrent(),false,'provider proof cannot bypass local outstanding lease');
    await f.finishDvr();
    assert.equal(await f.manager.recoverCurrent(),true);
    assert.equal(await f.journal.read(),null);assert.equal(f.requests(),0);assert.ok(f.guard.beginOrdinary());
});
test('handoff local closure alone cannot permit replay or ordinary resume',async t=>{
    const f=await fixture(t,{handoff:true,handoffProof:false});
    assert.equal((await f.manager.admit(request)).reason,'provider_recovery_required');
    assert.equal(f.requests(),0);assert.equal(f.guard.ordinaryStatus().active,0);
    assert.equal(await f.manager.recoverCurrent(),false);
    assert.throws(()=>f.guard.beginOrdinary(),{code:'connection_busy'});
    f.allowHandoffProof();assert.equal(await f.manager.recoverCurrent(),true);
    assert.equal(await f.journal.read(),null);assert.ok(f.guard.beginOrdinary());
});
test('guard blocks capture and ordinary admission while handoff leases are draining',async()=>{
    const guard=new ConnectionGuard(),ordinary=guard.beginOrdinary();
    const token=guard.beginHandoff(A,[ordinary]);
    assert.equal(guard.handoffDrained(token),false);
    assert.throws(()=>guard.beginOrdinary(),{code:'connection_busy'});
    assert.throws(()=>guard.reserveSession(A,token),{code:'connection_busy'});
    assert.equal(guard.endAdmission(token),false);
    await guard.finishOrdinary(ordinary,()=>false);
    assert.equal(guard.handoffDrained(token),false);
    assert.throws(()=>guard.reserveSession(A,token),{code:'connection_busy'});
    await guard.finishOrdinary(ordinary,()=>true);
    assert.equal(guard.handoffDrained(token),true);
    const reservation=guard.reserveSession(A,token);
    assert.ok(guard.releaseSession(A,reservation));assert.ok(guard.endAdmission(token));
});

test('unrelated ordinary lease prevents starting the handoff or interrupting DVR',async t=>{
    const f=await fixture(t,{handoff:true});
    const other=f.guard.beginOrdinary();
    assert.equal((await f.manager.admit(request)).reason,'connection_busy');
    assert.equal(f.stops(),0);assert.equal(f.disposals(),1);assert.equal(f.requests(),0);
    assert.equal(await f.journal.read(),null);
    assert.deepEqual(f.guard.ordinaryStatus(),{active:2,closing:0,quarantined:0});
    await f.guard.finishOrdinary(other,()=>true);
    assert.ok(f.guard.beginOrdinary());
});

test('handoff rejects stale and mismatched provider receipts even with drained local input',async t=>{
    for(const proofOverride of [{journalId:'foreign'},{accountKey:A},{checkedAtMs:START-5001},
        {checkedAtMs:START+1},{globalExclusivityVerified:false},{allOwnedTransportsClosed:false}]){
        const f=await fixture(t,{handoff:true,proofOverride});
        assert.equal((await f.manager.admit(request)).reason,'provider_recovery_required');
        assert.equal(f.requests(),0);assert.equal(f.stops(),1);
        assert.equal(await f.manager.recoverCurrent(),false);
        assert.ok(await f.journal.read());
    }
});

const {dvrViewerBinding,prepareDvrHandoff}=require('../server/services/burstSyncDvrHandoff');
function dvrFixture(){
    const guard=new ConnectionGuard(),ordinary=guard.beginOrdinary(),child={};
    const lease={viewerId:'7',sessionBinding:dvrViewerBinding(request.sessionId,0),lastSeenAt:START};
    const capture={key:'capture',sourceId:1,sourceType:'xtream',itemId:'1',connectionRevision:2,
        state:'live',viewers:new Map([['lease',lease]]),child};
    const captures=new Map([[capture.key,capture]]),pending=new Map();
    let held=false,stops=0,tokens=[ordinary],writerBusy=false,closing=false;
    const args={owner:7,sessionId:request.sessionId,authEpoch:0,
        pair:{accountKey:A,resolved:[{sourceId:1,source:{type:'xtream',revision:2},channel:{item_id:'1'}}]},
        captures,pending,getTokens:c=>c===child?tokens:null,sourceRevision:s=>s.revision,
        acquireWriter:()=>{if(held||writerBusy)throw Error('writer busy');held=true;return ()=>{held=false;};},
        stopCapture:async(c,reason)=>{assert.equal(c,capture);assert.equal(reason,'handoff');assert.ok(held);
            stops++;capture.stopping=true;await guard.finishOrdinary(ordinary,()=>true);captures.delete(capture.key);tokens=[];},
        guard,now:()=>START,viewerLeaseMs:180000,isClosing:()=>closing};
    return {args,guard,capture,lease,captures,pending,held:()=>held,stops:()=>stops,
        changeTokens:()=>{tokens=[ordinary,guard.beginOrdinary()];},busy:()=>{writerBusy=true;},close:()=>{closing=true;}};
}
test('managed DVR plan binds the exact authenticated session and reserves writer before handoff',async()=>{
    const f=dvrFixture();
    assert.equal(prepareDvrHandoff({...f.args,sessionId:'other-login'}),null);
    assert.equal(prepareDvrHandoff({...f.args,authEpoch:1}),null);
    assert.equal(prepareDvrHandoff({...f.args,owner:8}),null);
    assert.equal(prepareDvrHandoff({...f.args,pair:{accountKey:A,resolved:[{sourceId:1,source:{type:'xtream',revision:3},channel:{item_id:'1'}}]}}),null);
    assert.equal(f.held(),false);
    const plan=prepareDvrHandoff(f.args);
    assert.ok(plan);assert.equal(f.held(),true);assert.equal(plan.validate(),true);
    assert.equal(await plan.release('forged'),false);assert.equal(f.stops(),0);
    assert.equal(prepareDvrHandoff(f.args),null,'other recording writer cannot reserve');
    const barrier=f.guard.beginHandoff(A,plan.ordinaryTokens);
    assert.equal(await plan.release(barrier),true);
    assert.equal(f.stops(),1);assert.equal(f.guard.handoffDrained(barrier),true);
    assert.equal(await plan.release(barrier),false);
    plan.dispose();plan.dispose();assert.equal(f.held(),false);
    assert.ok(f.guard.endAdmission(barrier));
});
test('managed DVR plan refuses shared viewers, active writer, pending capture, stale and legacy leases',()=>{
    for(const mutate of [
        f=>f.capture.viewers.set('second',{...f.lease}),
        f=>f.pending.set('pending',{}),
        f=>f.busy(),
        f=>{f.lease.lastSeenAt=START-180000;},
        f=>{f.lease.sessionBinding=null;},
        f=>f.close(),
        f=>{f.capture.state='reconnecting';}
    ]){
        const f=dvrFixture();mutate(f);
        assert.equal(prepareDvrHandoff(f.args),null);
        assert.equal(f.held(),false);assert.equal(f.stops(),0);
        assert.ok(f.guard.beginOrdinary(),'denied plan cannot block ordinary media');
    }
});
test('managed DVR plan detects ownership changes and releases writer without interrupting playback',async()=>{
    const f=dvrFixture(),plan=prepareDvrHandoff(f.args);
    assert.ok(plan);
    f.changeTokens();
    assert.equal(plan.validate(),false);
    assert.throws(()=>f.guard.beginHandoff(A,plan.ordinaryTokens),{code:'connection_busy'});
    plan.dispose();assert.equal(f.held(),false);assert.equal(f.stops(),0);
    assert.ok(f.guard.beginOrdinary());
});

test('browser handoff preflight offers an attempt without provider requests or DVR interruption',async t=>{
    const f=await fixture(t,{handoff:true});
    assert.equal((await f.manager.preflight(request)).canAttempt,true);
    assert.equal((await f.manager.preflight(request)).supported,false);
    assert.equal(f.stops(),0);assert.equal(f.requests(),0);assert.equal(await f.journal.read(),null);
    assert.equal((await f.manager.preflight({...request,sessionId:''})).canAttempt,undefined);
    const unavailable=await fixture(t,{unsupported:true});
    assert.equal((await unavailable.manager.preflight(request)).canAttempt,undefined);
});
test('explicit browser handoff never silently starts without an ordinary DVR lease',async t=>{
    const f=await fixture(t);
    const denied=await f.manager.admit({...request,requireDvrHandoff:true});
    assert.equal(denied.supported,false);assert.equal(denied.dvrState,'unchanged');
    assert.equal(f.requests(),0);assert.equal(await f.journal.read(),null);
});
test('explicit DVR handoff returns release receipt only after verified transfer',async t=>{
    const f=await fixture(t,{handoff:true});
    const result=await f.manager.admit({...request,requireDvrHandoff:true});
    assert.equal(result.supported,true);assert.equal(result.dvrState,'released');assert.equal(f.peak(),1);
    assert.equal((await f.manager.media.stop(principal,result.sessionId)).canResumeSingle,true);
});
test('denied after safe DVR release allows single resume; uncertain closure does not',async t=>{
    const f=await fixture(t,{handoff:true,timestamped:false});
    const denied=await f.manager.admit({...request,requireDvrHandoff:true});
    assert.equal(denied.supported,false);assert.equal(denied.dvrState,'released');
    assert.equal(denied.canResumeSingle,true);assert.equal(await f.journal.read(),null);
    const g=await fixture(t,{handoff:true,handoffProof:false});
    const uncertain=await g.manager.admit({...request,requireDvrHandoff:true});
    assert.equal(uncertain.canResumeSingle,false);
    assert.throws(()=>g.guard.beginOrdinary(),{code:'connection_busy'});
});

test('pre-session handoff release receipt is isolated and automatic sweep recovers only after exact closure',async t=>{
    const f=await fixture(t,{handoff:true,drain:false,handoffProof:false});
    const result=await f.manager.admit({...request,requireDvrHandoff:true});
    assert.equal(result.supported,false);assert.equal(result.dvrState,'released');
    assert.equal(result.canResumeSingle,false);assert.match(result.recoveryId,/^[a-f0-9-]{36}$/);
    assert.deepEqual(f.manager.admissionRelease(principal,result.recoveryId),{state:'closing',canResumeSingle:false});
    for(const viewer of [createViewerPrincipal(SECRET,7,'other-login'),createViewerPrincipal(SECRET,7,request.sessionId,1),createViewerPrincipal(SECRET,8,request.sessionId)])
        assert.throws(()=>f.manager.admissionRelease(viewer,result.recoveryId),{statusCode:404});
    assert.throws(()=>f.manager.admissionRelease(principal,'foreign-id'),{statusCode:404});
    await f.manager.sweep();
    assert.equal(await f.manager.recoverCurrent(),false);
    f.allowHandoffProof();f.advance(5000);
    await f.manager.sweep();
    assert.equal(await f.manager.recoverCurrent(),false,'still-held ordinary lease prevents recovery');
    assert.ok(await f.journal.read());assert.equal(f.requests(),0);
    await f.finishDvr();f.advance(5000);
    await f.manager.sweep();
    // Sweep starts the actual serialized recovery, not a new media admission.
    await new Promise(resolve=>setImmediate(resolve));
    for(let i=0;i<100&&f.manager.status().state!=='idle';i++)await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(f.manager.status().state,'idle');
    assert.deepEqual(f.manager.admissionRelease(principal,result.recoveryId),{state:'stopped',canResumeSingle:true});
    assert.equal(await f.journal.read(),null);assert.equal(f.requests(),0);assert.ok(f.guard.beginOrdinary());
    f.advance(900000);
    assert.throws(()=>f.manager.admissionRelease(principal,result.recoveryId),{statusCode:404});
});
test('automatic admission sweep never stops a successful session',async t=>{
    const f=await fixture(t,{handoff:true});
    const result=await f.manager.admit({...request,requireDvrHandoff:true});
    assert.equal(result.supported,true);
    assert.equal(result.recoveryId,undefined);
    await f.manager.sweep();
    assert.equal(f.manager.status().state,'active');
    assert.throws(()=>f.guard.beginOrdinary(),{code:'connection_busy'});
    assert.equal((await f.manager.media.stop(principal,result.sessionId)).canResumeSingle,true);
});
