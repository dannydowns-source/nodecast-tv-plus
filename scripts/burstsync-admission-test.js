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
async function fixture(t,{unsupported=false,release=true}={}){
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'burstsync-admission-'));
    const guard=new ConnectionGuard();
    const journal=new BurstSyncJournal(root);
    let elapsed=0,active=0,peak=0,requests=0,releaseAllowed=release,allowed=true;
    const manager=new BurstSyncAdmission({root,secret:SECRET,guard,clock:()=>START+elapsed,monotonic:()=>elapsed,
        resolveChannel:async(id,itemId)=>({sourceId:id,source:{...source},key:itemId==='1'?A:B,channel:{item_id:itemId}}),
        authorizePair:()=>allowed,isViewerCurrent:()=>allowed,probe:()=>true,
        providerFor:pair=>unsupported?null:{
            stillAuthorized:()=>allowed,
            inspectAccount:()=>({accountKey:pair.accountKey,channelKeys:pair.channelKeys,authorized:true,
                replayAuthorized:true,globalExclusivityVerified:true,accountLimit:1,externalConnections:0,
                existingInputClosed:true,timestamped:true,exactRange:true,independentRanges:true,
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
    t.after(async()=>{await manager.shutdown();await fs.rm(root,{recursive:true,force:true});});
    return {root,manager,guard,journal,requests:()=>requests,peak:()=>peak,release:()=>{releaseAllowed=true;},
        advance:ms=>{elapsed+=ms;},revoke:()=>{allowed=false;}};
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
