'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const {parseReplayManifest,requestClosedObject}=require('../server/services/burstSyncReplay');
const NOW=1700000000000, BASE='https://provider.example/replay/index.m3u8';
const manifest=(segments)=>['#EXTM3U','#EXT-X-VERSION:3','#EXT-X-PLAYLIST-TYPE:VOD','#EXT-X-TARGETDURATION:4',
    ...segments.flatMap(s=>['#EXT-X-PROGRAM-DATE-TIME:'+new Date(s.start).toISOString(),'#EXTINF:4.000,',s.url]),
    '#EXT-X-ENDLIST',''].join('\n');
const good=manifest([{start:NOW,url:'one.ts'},{start:NOW+4000,url:'two.ts'}]);
const range={startMs:NOW,endMs:NOW+8000};

test('finite replay manifest selects exact explicit programme timestamps and only contiguous prefixes',()=>{
    const entries=parseReplayManifest(good,BASE,range);
    assert.deepEqual(entries,[{url:'https://provider.example/replay/one.ts',startMs:NOW,endMs:NOW+4000},
        {url:'https://provider.example/replay/two.ts',startMs:NOW+4000,endMs:NOW+8000}]);
    assert.equal(parseReplayManifest(manifest([{start:NOW,url:'one.ts'},{start:NOW+5000,url:'two.ts'}]),BASE,range).length,1);
    assert.throws(()=>parseReplayManifest(good,BASE,{startMs:NOW+1,endMs:NOW+8000}),{code:'replay_boundary_unavailable'});
});

test('manifest refuses missing PDT, ambiguous timestamp, overlaps, redirects via segment hosts and unsupported HLS',()=>{
    const variants=[
        good.replace(/#EXT-X-PROGRAM-DATE-TIME:[^\n]+\n/,''),
        good.replace(new Date(NOW).toISOString(),'2027-02-30T10:00:00Z'),
        good.replace(new Date(NOW).toISOString(),'2027-01-01T10:00:00'),
        good.replace('one.ts','https://other.example/one.ts'),
        good.replace('one.ts','//other.example/one.ts'),
        good.replace('one.ts','https://user:pass@provider.example/one.ts'),
        good.replace('one.ts','one.ts#foo'),
        good.replace('one.ts','one.m3u8'),
        good.replace('#EXTINF:4.000,','#EXT-X-KEY:METHOD=AES-128,URI="other"\n#EXTINF:4.000,'),
        good.replace('#EXTINF:4.000,','#EXT-X-BYTERANGE:200\n#EXTINF:4.000,'),
        good.replace('#EXT-X-ENDLIST',''),
        manifest([{start:NOW,url:'one.ts'},{start:NOW+3000,url:'two.ts'}]),
        good.replace(/#EXTINF:4.000,\n/,'')
    ];
    for(const value of variants)assert.throws(()=>parseReplayManifest(value,BASE,range));
});

test('local HTTP fixture: each bounded transport object closes its non-pooled socket before next object',async t=>{
    let active=0,peak=0,requests=0;
    const server=http.createServer((req,res)=>{
        requests++;
        if(req.url==='/redirect'){res.writeHead(302,{Location:'/ok'});res.end();return;}
        if(req.url==='/oversize'){res.writeHead(200,{'Content-Length':100});res.end(Buffer.alloc(100));return;}
        if(req.url==='/broken'){res.writeHead(200,{'Content-Length':20});res.write('partial');res.destroy();return;}
        res.writeHead(200,{'Content-Type':'application/octet-stream'});res.end('synthetic');
    });
    server.on('connection',socket=>{active++;peak=Math.max(peak,active);socket.once('close',()=>active--);});
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    t.after(()=>new Promise(r=>server.close(r)));
    const url=route=>new URL('http://127.0.0.1:'+server.address().port+route);
    const target=route=>({parsed:url(route),address:'127.0.0.1',family:4});
    // The test injects an explicitly local pinned destination. Production
    // callers MUST obtain their pins from the existing outbound policy.
    for(let i=0;i<3;i++){
        const r=await requestClosedObject(target('/ok'),{maxBytes:32,timeoutMs:2000});
        assert.equal(r.closed,true);assert.equal(r.error,null);assert.equal(r.body.toString(),'synthetic');
    }
    const redirect=await requestClosedObject(target('/redirect'),{maxBytes:32,timeoutMs:2000});
    assert.equal(redirect.closed,true);assert.equal(redirect.body,null);
    const big=await requestClosedObject(target('/oversize'),{maxBytes:32,timeoutMs:2000});
    assert.equal(big.closed,true);assert.equal(big.body,null);
    const broken=await requestClosedObject(target('/broken'),{maxBytes:32,timeoutMs:2000});
    assert.equal(broken.closed,true);assert.equal(broken.body,null);
    assert.equal(requests,6);assert.equal(peak,1);
});

const {createReplayAdapter}=require('../server/services/burstSyncReplay');
const releaseProof=({accountKey,operationId,objectId})=>({released:true,activeConnections:0,
    accountKey,operationId,objectId,checkedAtMs:Date.now()});
const timeProof=({request,segment,objectId,sha256})=>({verified:true,independent:true,
    channelKey:request.channelKey,operationId:request.operationId,objectId,sha256,
    startMs:segment.startMs,endMs:segment.endMs});
function sampleAdapter(overrides={}){
    const events=[];
    const adapter=createReplayAdapter({
        store:{commitSegment:async s=>{events.push('store');return {id:s.startMs};},validateStoredRange:()=>true},
        resolveReplay:()=>BASE,stillAuthorized:()=>true,
        verifyProviderRelease:args=>{events.push('provider-closed');return releaseProof(args);},
        verifyAbsoluteTime:timeProof,
        resolveTarget:url=>({url}),
        requestObject:async target=>{
            events.push(target.url===BASE?'manifest':'segment');
            return {closed:true,body:target.url===BASE?Buffer.from(good):Buffer.from('synthetic'),error:null};
        },...overrides});
    return {adapter,events};
}
test('replay adapter performs each bounded object only after provider release confirmation',async()=>{
    const {adapter,events}=sampleAdapter();
    const request={...range,accountKey:'account',channelKey:'channel',operationId:'one'};
    const r=await adapter.capture(request);
    assert.equal(r.length,2);
    assert.deepEqual(events,['manifest','provider-closed','segment','provider-closed','store',
        'segment','provider-closed','store']);
    assert.equal(await adapter.confirmClosed(request),true);
});
test('adapter refuses second request when provider release or independent programme time cannot be proven',async()=>{
    let fetches=0;
    const {adapter}=sampleAdapter({verifyProviderRelease:()=>false,requestObject:async()=>{
        fetches++;return {closed:true,body:Buffer.from(good),error:null};
    }});
    const request={...range,accountKey:'account',channelKey:'channel',operationId:'one'};
    await assert.rejects(adapter.capture(request),{code:'release_unconfirmed'});
    assert.equal(fetches,1);assert.equal(await adapter.confirmClosed(request),false);
    const second=sampleAdapter({verifyAbsoluteTime:()=>false});
    await assert.rejects(second.adapter.capture(request),{code:'absolute_time_unconfirmed'});
    assert.equal(second.events.includes('store'),false);
    assert.equal(await second.adapter.confirmClosed(request),true);
});
test('uncertain socket closure cannot be overridden by provider release callback',async()=>{
    const {adapter}=sampleAdapter({requestObject:()=>({closed:false,body:null,error:'socket_release_unconfirmed'}),
        verifyProviderRelease:()=>true});
    const request={...range,accountKey:'account',channelKey:'channel',operationId:'one'};
    await assert.rejects(adapter.capture(request),{code:'release_unconfirmed'});
    assert.equal(await adapter.confirmClosed(request),false);
});

test('replayed or stale release proof and mismatched byte-bound programme proof fail closed',async()=>{
    const request={...range,accountKey:'account',channelKey:'channel',operationId:'one'};
    let prior;
    const stale=sampleAdapter({verifyProviderRelease:args=>prior||(prior=releaseProof(args))});
    await assert.rejects(stale.adapter.capture(request),{code:'release_unconfirmed'});
    assert.equal(await stale.adapter.confirmClosed(request),false);
    const expired=sampleAdapter({verifyProviderRelease:args=>({...releaseProof(args),checkedAtMs:Date.now()-6000})});
    await assert.rejects(expired.adapter.capture(request),{code:'release_unconfirmed'});
    const wrong=sampleAdapter({verifyAbsoluteTime:args=>({...timeProof(args),sha256:'a'.repeat(64)})});
    await assert.rejects(wrong.adapter.capture(request),{code:'absolute_time_unconfirmed'});
    assert.equal(wrong.events.includes('store'),false);
    const mutated=sampleAdapter({verifyAbsoluteTime:args=>{const proof=timeProof(args);args.media[0]^=1;return proof;}});
    await assert.rejects(mutated.adapter.capture(request),{code:'absolute_time_unconfirmed'});
});

test('reviewed transport sends the exact correlation IDs and rejects malformed IDs before any socket opens',async t=>{
    const {randomUUID}=require('node:crypto');
    const operationId=randomUUID(),objectId=randomUUID();
    let requests=0;
    const server=http.createServer((req,res)=>{
        requests++;
        assert.equal(req.headers['x-nodecast-operation'],operationId);
        assert.equal(req.headers['x-nodecast-object'],objectId);
        res.end('fixture');
    });
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    t.after(()=>new Promise(r=>server.close(r)));
    const target={parsed:new URL('http://127.0.0.1:'+server.address().port+'/ok'),address:'127.0.0.1',family:4};
    await assert.rejects(requestClosedObject(target,{correlation:{operationId,objectId:'bad'}}),{code:'invalid_replay_correlation'});
    assert.equal(requests,0);
    const result=await requestClosedObject(target,{correlation:{operationId,objectId},maxBytes:32,timeoutMs:2000});
    assert.equal(result.closed,true);assert.equal(result.body.toString(),'fixture');assert.equal(requests,1);
});

test('explicit direct TS locator performs one exact bounded capture with independent proof and confirmed closure',async()=>{
    const direct='https://provider.example/replay/exact';
    const {adapter,events}=sampleAdapter({resolveReplay:()=>({url:direct,format:'mpegts'}),
        requestObject:async(target,{correlation,maxBytes})=>{
            assert.equal(target.url,direct);assert.equal(correlation.objectKind,'segment');
            assert.equal(maxBytes,32*1024*1024);
            return {closed:true,body:Buffer.from('fixture'),error:null};
        }});
    const request={...range,accountKey:'account',channelKey:'channel',operationId:'direct'};
    assert.equal((await adapter.capture(request)).length,1);
    assert.deepEqual(events,['provider-closed','store']);
    assert.equal(await adapter.confirmClosed(request),true);
});
test('direct TS never commits on missing closure or incomplete independent proof; no implicit format fallback',async()=>{
    const request={...range,accountKey:'account',channelKey:'channel',operationId:'direct'};
    for(const overrides of [
        {verifyProviderRelease:()=>false},
        {verifyAbsoluteTime:args=>({...timeProof(args),endMs:args.segment.endMs-1})},
        {resolveReplay:()=>({url:BASE,format:'unknown'})},
        {requestObject:()=>({closed:false,body:null,error:'socket_release_unconfirmed'})}
    ]){
        const {adapter,events}=sampleAdapter({resolveReplay:()=>({url:BASE,format:'mpegts'}),...overrides});
        await assert.rejects(adapter.capture(request));
        assert.equal(events.includes('store'),false);
    }
});

test('MP4 replay fails before any fetch without local remux and never remuxes unverified media',async()=>{
    const request={...range,accountKey:'account',channelKey:'channel',operationId:'mp4'};
    const locator=()=>({url:BASE,format:'mp4'});
    const a=sampleAdapter({resolveReplay:locator,requestObject:()=>assert.fail('No remux, no media request')});
    await assert.rejects(a.adapter.capture(request),{code:'remux_unavailable'});
    assert.equal(await a.adapter.confirmClosed(request),true);
    const b=sampleAdapter({resolveReplay:locator,remux:()=>assert.fail('No proof, no remux'),verifyAbsoluteTime:()=>false});
    await assert.rejects(b.adapter.capture(request),{code:'absolute_time_unconfirmed'});
    assert.equal(await b.adapter.confirmClosed(request),true);
});
