'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {generateKeyPairSync,sign,randomUUID,createHash}=require('node:crypto');
const {createVerifiedProvider,signedBytes}=require('../server/services/burstSyncVerifiedProvider');
const {createReplayAdapter}=require('../server/services/burstSyncReplay');
const {ConnectionGuard}=require('../server/services/burstSyncCore');
const A='a'.repeat(64),B='b'.repeat(64),C='c'.repeat(64),NOW=Date.now();
const pair={accountKey:A,channelKeys:[B,C],resolved:[B,C].map(key=>({key,source:{url:'https://provider.example'}}))};
function fixture(options={}){
    const provider=generateKeyPairSync('ed25519'),witness=generateKeyPairSync('ed25519');
    const request={accountKey:A,channelKey:B,operationId:randomUUID(),startMs:NOW-60000,endMs:NOW-52000};
    const closed=new Map(),events=[],observed=new Map();
    const mk=(kind,challenge,claims,key)=>({claims,signature:sign(null,signedBytes(kind,challenge,claims),key).toString('base64url')});
    let previous;
    const exchange=async(kind,{challenge,fields})=>{
        events.push(kind);
        let answer;
        switch(kind){
            case 'handoff-authorized':answer=[true,true,1];break;
            case 'authorized':answer=[true];break;
            case 'account-contract': answer=[1,0,true,true,true,true,true,true,true,7200000,4000,NOW-60000];break;
            case 'handoff-released':answer=[true,true,true,0];break;
            case 'replay-locator':answer=[options.locator||'https://provider.example/replay/index.m3u8',...(options.format?[options.format]:[])];break;
            case 'object-released':answer=[closed.get(fields[3])===fields[4],0];break;
            default:throw Error(kind);
        }
        let claims=[Date.now(),...fields,...answer];
        if(options.stale)claims[0]-=10000;
        if(options.mutate)claims=options.mutate(kind,claims);
        let result=mk(kind,challenge,claims,provider.privateKey);
        if(options.replay){if(previous)return previous;previous=result;}
        if(options.badSignature)result.signature='A'.repeat(86);
        return result;
    };
    const exchangeTime=async(kind,{challenge,fields})=>{
        events.push(kind);
        const delivered=observed.get(fields[3]);
        const exact=delivered&&fields[4]===delivered.digest&&fields[5]===delivered.start&&fields[6]===delivered.end;
        return mk(kind,challenge,[Date.now(),...fields,!!exact],options.sameSigner?provider.privateKey:witness.privateKey);
    };
    const adapter=createVerifiedProvider({pair,providerKey:provider.publicKey,timeKey:witness.publicKey,exchange,exchangeTime});
    return {adapter,request,closed,observed,events,provider,witness};
}
test('signed provider contract requires account binding, fresh challenge and all exclusivity claims',async()=>{
    const f=fixture(),r={accountKey:A,channelKeys:[B,C]};
    assert.equal(await f.adapter.authorizeHandoff(r),true);
    const contract=await f.adapter.inspectAccount(r);
    assert.equal(contract.accountLimit,1);assert.equal(contract.globalExclusivityVerified,true);
    assert.equal(await f.adapter.inspectAccount({...r,accountKey:C}),null);
    assert.equal(await fixture({stale:true}).adapter.inspectAccount(r),null);
    assert.equal(await fixture({badSignature:true}).adapter.inspectAccount(r),null);
    assert.equal(await fixture({mutate:(kind,claims)=>{claims[5]=1;return claims;}}).adapter.inspectAccount(r),null);
    const replay=fixture({replay:true});
    assert.ok(await replay.adapter.inspectAccount(r));
    assert.equal(await replay.adapter.inspectAccount(r),null);
    assert.throws(()=>createVerifiedProvider({pair,providerKey:f.provider.publicKey,timeKey:f.provider.publicKey,
        exchange:()=>{},exchangeTime:()=>{}}),/Independent/);
});
test('signed replay locator cannot redirect outside reviewed source origin',async()=>{
    const f=fixture();assert.equal(await f.adapter.resolveReplay(f.request),'https://provider.example/replay/index.m3u8');
    for(const locator of ['https://other.example/index.m3u8','http://provider.example/index.m3u8','https://user:pass@provider.example/index.m3u8']){
        const g=fixture({locator});await assert.rejects(g.adapter.resolveReplay(g.request),/origin rejected/);
    }
});
test('signed fixture exercises sequential media binding, exact digest witness and release-gated playback receipts',async()=>{
    const f=fixture(),guard=new ConnectionGuard(),request=f.request;
    let active=0,peak=0,committed=0;
    const manifest=['#EXTM3U',...Array.from({length:2},(_,i)=>[
        '#EXT-X-PROGRAM-DATE-TIME:'+new Date(request.startMs+i*4000).toISOString(),
        '#EXTINF:4.000,',i+'.ts']).flat(),'#EXT-X-ENDLIST'].join('\n');
    const replay=createReplayAdapter({store:{commitSegment:async s=>{committed++;return s;},validateStoredRange:()=>true},
        ...f.adapter,resolveTarget:url=>({url}),requestObject:async(target,{correlation})=>{
            assert.ok(correlation.objectId);assert.ok(correlation.operationId);active++;peak=Math.max(peak,active);
            const manifestObject=correlation.objectKind==='manifest';
            const i=target.url.endsWith('0.ts')?0:1;
            const body=Buffer.from(manifestObject?manifest:'actual-fixture-media-'+i);
            if(!manifestObject)f.observed.set(correlation.objectId,{digest:createHash('sha256').update(body).digest('hex'),
                start:request.startMs+i*4000,end:request.startMs+(i+1)*4000});
            active--;f.closed.set(correlation.objectId,correlation.objectKind);
            return {closed:true,body,error:null};
        }});
    const token=guard.reserveSession(A);
    const result=await guard.run(A,{sessionToken:token,capture:operationId=>replay.capture({...request,operationId}),
        confirmClosed:operationId=>replay.confirmClosed({accountKey:A,operationId})});
    assert.equal(result.length,2);assert.equal(committed,2);assert.equal(peak,1);
    assert.equal(guard.releaseSession(A,token),true);
    assert.equal(f.events.filter(e=>e==='object-released').length,3);
    assert.equal(f.events.filter(e=>e==='programme-time').length,2);
});
test('foreign object and provider-only time signature cannot authorize release or playback',async()=>{
    const f=fixture({sameSigner:true}),objectId=randomUUID(),r=f.request;
    assert.equal(await f.adapter.verifyProviderRelease({...r,objectId,objectKind:'segment'}),null);
    f.closed.set(objectId,'segment');
    assert.equal((await f.adapter.verifyProviderRelease({...r,objectId,objectKind:'segment'})).released,true);
    const sha256='d'.repeat(64);
    f.observed.set(objectId,{digest:sha256,start:r.startMs,end:r.endMs});
    assert.equal(await f.adapter.verifyAbsoluteTime({request:r,segment:r,objectId,sha256}),null);
    assert.equal(await f.adapter.verifyHandoffRelease({accountKey:C,journalId:randomUUID()}),null);
});

test('signed provider fixture admits managed DVR into dual playback and returns safely to single capture',async t=>{
    const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
    const {BurstSyncAdmission,createViewerPrincipal}=require('../server/services/burstSyncAdmission');
    const {BurstSyncJournal}=require('../server/services/burstSyncJournal');
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'nc-signed-admission-'));
    const guard=new ConnectionGuard(),journal=new BurstSyncJournal(root),secret='s'.repeat(32);
    const ordinary=guard.beginOrdinary(),source={id:1,type:'xtream',enabled:1,url:'https://provider.example',username:'fixture',password:'fixture'};
    const provider=generateKeyPairSync('ed25519'),witness=generateKeyPairSync('ed25519');
    const sampleStart=Date.now()-60000,closed=new Map(),observed=new Map();
    let active=0,peak=0,elapsed=0,stops=0,requests=0;
    const envelope=(key,kind,challenge,fields,answer)=>{
        const claims=[Date.now(),...fields,...answer];
        return {claims,signature:sign(null,signedBytes(kind,challenge,claims),key).toString('base64url')};
    };
    const manager=new BurstSyncAdmission({root,secret,guard,monotonic:()=>elapsed,
        resolveChannel:async(id,itemId)=>({sourceId:id,source,key:itemId==='1'?B:C,channel:{item_id:itemId}}),
        authorizePair:()=>true,isViewerCurrent:()=>true,probe:()=>true,
        prepareHandoff:()=>({ordinaryTokens:[ordinary],release:async()=>{
            stops++;assert.ok(await journal.read());return guard.finishOrdinary(ordinary,()=>true);
        }}),
        providerFor:pair=>{
            const adapter=createVerifiedProvider({pair,providerKey:provider.publicKey,timeKey:witness.publicKey,
                exchange:async(kind,{challenge,fields})=>{
                    let answer;
                    if(kind==='handoff-authorized')answer=[true,true,1];
                    else if(kind==='authorized')answer=[true];
                    else if(kind==='handoff-released')answer=[stops===1,true,true,active];
                    else if(kind==='account-contract')answer=[1,active,true,true,true,true,true,true,true,7200000,4000,sampleStart];
                    else if(kind==='replay-locator')answer=['https://provider.example/'+fields[1]+'/'+fields[3]+'/'+fields[4]+'/index.m3u8'];
                    else if(kind==='object-released')answer=[closed.get(fields[3])===fields[4],active];
                    else throw Error(kind);
                    return envelope(provider.privateKey,kind,challenge,fields,answer);
                },
                exchangeTime:async(kind,{challenge,fields})=>{
                    const o=observed.get(fields[3]);
                    return envelope(witness.privateKey,kind,challenge,fields,[!!o&&o.hash===fields[4]&&o.start===fields[5]&&o.end===fields[6]]);
                }});
            // A fixture-only transport substitutes synthetic media bytes. The
            // signed control and independent evidence adapter are unmodified.
            return {...adapter,resolveTarget:url=>({url}),requestObject:async({url},{correlation})=>{
                assert.throws(()=>guard.beginOrdinary(),{code:'connection_busy'});
                assert.ok(await journal.read());requests++;active++;peak=Math.max(peak,active);
                const [channel,start,end,name]=new URL(url).pathname.slice(1).split('/');
                let body;
                if(name==='index.m3u8'){
                    const lines=['#EXTM3U'];
                    for(let at=Number(start);at+4000<=Number(end);at+=4000)
                        lines.push('#EXT-X-PROGRAM-DATE-TIME:'+new Date(at).toISOString(),'#EXTINF:4.000,',at+'.ts');
                    lines.push('#EXT-X-ENDLIST');body=Buffer.from(lines.join('\n'));elapsed+=100;
                }else{
                    const at=Number(name.slice(0,-3));body=Buffer.from(channel+':'+at);elapsed+=950;
                    observed.set(correlation.objectId,{hash:createHash('sha256').update(body).digest('hex'),start:at,end:at+4000});
                }
                active--;closed.set(correlation.objectId,correlation.objectKind);
                return {closed:true,body,error:null};
            }};
        }
    });
    t.after(async()=>{await manager.shutdown();await fs.rm(root,{recursive:true,force:true});});
    await manager.initialize();
    const req={owner:7,sessionId:'signed-fixture-login',channels:[{sourceId:1,itemId:'1'},{sourceId:1,itemId:'2'}]};
    assert.equal((await manager.preflight(req)).canAttempt,true);assert.equal(requests,0);
    const result=await manager.admit({...req,requireDvrHandoff:true});
    assert.equal(result.supported,true,JSON.stringify(result));assert.equal(result.dvrState,'released');
    assert.equal(stops,1);assert.ok(requests>=24);assert.equal(peak,1);
    const principal=createViewerPrincipal(secret,req.owner,req.sessionId);
    assert.equal(manager.media.status(principal,result.sessionId).tiles.length,2);
    assert.equal((await manager.media.stop(principal,result.sessionId)).canResumeSingle,true);
    assert.equal(await journal.read(),null);assert.ok(guard.beginOrdinary());
});

test('signed direct replay format is explicit, origin-scoped and rejects unknown formats',async()=>{
    const f=fixture({format:'mpegts',locator:'https://provider.example/replay/exact'});
    assert.deepEqual(await f.adapter.resolveReplay(f.request),{url:'https://provider.example/replay/exact',format:'mpegts'});
    for(const options of [{format:'auto'},{format:'mpegts',locator:'https://foreign.example/exact'}]){
        const g=fixture(options);
        await assert.rejects(g.adapter.resolveReplay(g.request));
    }
});

test('signed MP4 locator is explicit and same-origin',async()=>{
    const f=fixture({format:'mp4',locator:'https://provider.example/replay/exact'});
    assert.deepEqual(await f.adapter.resolveReplay(f.request),{url:'https://provider.example/replay/exact',format:'mp4'});
    const g=fixture({format:'mp4',locator:'https://foreign.example/replay/exact'});
    await assert.rejects(g.adapter.resolveReplay(g.request));
});
