'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {BurstSyncClient}=require('../public/js/components/BurstSyncClient');
const sessionId='12345678-1234-1234-1234-123456789abc';
const channels=[{sourceId:1,itemId:'1'},{sourceId:1,itemId:'2'}];
const deferred=()=>{let resolve,reject;const promise=new Promise((r,j)=>{resolve=r;reject=j;});return {promise,resolve,reject};};
const response=body=>({ok:true,json:async()=>body});
const next=()=>new Promise(r=>setImmediate(r));
function fixture(fetcher){
    const ends=[],statuses=[],videos=[0,1].map(()=>({play(){throw Error('Unexpected playback');},pause(){},removeAttribute(){},load(){}}));
    const client=new BurstSyncClient({videos,Hls:{isSupported:()=>true},origin:'https://local.invalid',fetcher,
        onEnd:s=>ends.push(s),onStatus:s=>statuses.push(s)});
    return {client,ends,statuses};
}
test('cancellation waits for late admission and an exact release receipt; no player starts',async()=>{
    const admit=deferred(),release=deferred(),calls=[];
    const {client,ends,statuses}=fixture((url,opts)=>{
        calls.push([new URL(url).pathname,JSON.parse(opts.body)]);
        return url.endsWith('/admit')?admit.promise:release.promise;
    });
    const opening=client.admit(channels);const rejected=assert.rejects(opening,/stopped/);
    const stopping=client.stop('picker_closed');
    assert.equal(client.stop('again'),stopping);
    await next();assert.equal(ends.length,0);assert.equal(statuses.at(-1).state,'closing');
    assert.equal(calls.length,1);
    admit.resolve(response({supported:true,sessionId}));await rejected;await next();
    assert.deepEqual(calls.map(x=>x[0]),['/api/burstsync/local/admit','/api/burstsync/local/'+sessionId+'/stop']);
    assert.equal(ends.length,0);
    release.resolve(response({state:'stopped',canResumeSingle:true}));
    assert.equal((await stopping).canResumeSingle,true);
    assert.equal(ends.length,1);assert.equal(client.started,false);
});
test('cancelled admission denial, lost response, invalid session or failed release never grants DVR restart',async()=>{
    for(const type of ['denied','lost','invalid','release-lost']){
        const gate=deferred(),calls=[];
        const {client,ends,statuses}=fixture(url=>{
            calls.push(url);
            if(url.endsWith('/admit'))return gate.promise;
            return Promise.reject(new Error('Network error'));
        });
        const opening=client.admit(channels);const rejected=assert.rejects(opening);
        const stopping=client.stop();
        if(type==='lost')gate.reject(new Error('Network error'));
        else gate.resolve(response(type==='denied'?{supported:false}:type==='invalid'?{supported:true,sessionId:'bad'}:{supported:true,sessionId}));
        await rejected;
        assert.equal((await stopping).canResumeSingle,false,type);
        assert.equal(ends.length,1);assert.equal(statuses.length,1);
        assert.equal(calls.length,type==='release-lost'?2:1,type);
    }
});
test('stop during start request never starts disposed local media',async()=>{
    const start=deferred(),calls=[];
    const {client,ends}=fixture(async url=>{
        const action=url.split('/').at(-1);calls.push(action);
        if(action==='heartbeat')return response({state:'ready'});
        if(action==='start')return start.promise;
        if(action==='stop')return response({state:'stopped',canResumeSingle:true});
        throw Error('Unexpected route');
    });
    let plays=0;
    client.player.open=()=>{};
    client.player.ready=()=>true;
    client.player.start=async()=>{plays++;};
    const opening=client.attachExisting(sessionId);const rejected=assert.rejects(opening,/stopped/);
    await next();assert.deepEqual(calls,['heartbeat','start']);
    assert.equal((await client.stop()).canResumeSingle,true);
    start.resolve(response({state:'playing'}));await rejected;
    assert.equal(plays,0);assert.equal(client.started,false);assert.equal(ends.length,1);
});
