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

test('managed DVR admission requires a release receipt and refuses a malformed positive',async()=>{
    const calls=[];
    const {client,ends}=fixture(async(url,opts)=>{
        calls.push([url,JSON.parse(opts.body)]);
        return response(url.endsWith('/admit')?{supported:true,sessionId}:{state:'stopped',canResumeSingle:true});
    });
    await assert.rejects(client.admit(channels,{requireDvrHandoff:true}),/receipt missing/);
    assert.equal(calls[0][1].requireDvrHandoff,true);
    assert.equal(calls.length,2);assert.ok(calls[1][0].endsWith('/stop'));
    assert.equal(ends[0].dvrState,undefined);
});
test('denied handoff communicates unchanged DVR or verified return, but never infers release',async()=>{
    for(const body of [
        {supported:false,dvrState:'unchanged'},
        {supported:false,dvrState:'released',canResumeSingle:true},
        {supported:false,dvrState:'released',canResumeSingle:false}
    ]){
        const {client,ends}=fixture(async()=>response(body));
        await client.admit(channels,{requireDvrHandoff:true});
        const end=await client.stop();
        assert.equal(end.dvrState,body.dvrState);
        assert.equal(end.canResumeSingle,body.canResumeSingle===true);
        assert.equal(ends.length,1);
    }
});
test('actual player transition blocks ordinary play until unchanged or exact release receipt',async()=>{
    const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
    const context={window:{},console};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../public/js/components/VideoPlayer.js'),'utf8'),context);
    const Player=context.window.VideoPlayer;
    const p=Object.create(Player.prototype),client={};
    p.app={currentPage:'live'};p.currentChannel={id:1};p.sourceUrl='https://fixture.invalid/live';
    let adopts=0,stops=0,plays=0;
    p.timeshiftControls={client,ready:true,render(){},acceptServerRelease(c){assert.equal(c,client);adopts++;return true;}};
    p.updateTranscodeStatus=()=>{};
    p.stop=()=>{stops++;};
    const first=p.beginBurstSyncTransition();assert.ok(first);
    await assert.rejects(Player.prototype.play.call(p,p.currentChannel,p.sourceUrl,{throwOnError:true}),/unconfirmed/);
    assert.equal(await p.finishBurstSyncTransition(first,{dvrState:'unchanged',canResumeSingle:false}),true);
    assert.equal(adopts,0);assert.equal(stops,0);
    const second=p.beginBurstSyncTransition();p.play=async()=>{plays++;};
    assert.equal(await p.finishBurstSyncTransition(second,{dvrState:'released',canResumeSingle:false},{resume:true}),false);
    assert.equal(p.burstSyncTransition,second);assert.equal(plays,0);assert.equal(adopts,1);assert.equal(stops,1);
    assert.equal(await p.finishBurstSyncTransition(second,{dvrState:'released',canResumeSingle:true},{resume:true}),true);
    assert.equal(p.burstSyncTransition,null);assert.equal(plays,1);assert.equal(adopts,1);
});
test('timeshift client forgets an explicitly released capture without sending another detach',()=>{
    const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
    const context={window:{},clearInterval};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../public/js/components/TimeshiftClient.js'),'utf8'),context);
    const c=new context.window.TimeshiftClient({fetch:()=>assert.fail('no second detach'),resolveUrl:u=>u});
    c.capture={captureId:'capture'};
    assert.equal(c.forgetReleasedCapture(),true);assert.equal(c.capture,null);
    assert.equal(c.closed,true);assert.equal(c.forgetReleasedCapture(),false);
});

test('managed DVR recovery retries only its exact stopped session and requires positive release',async()=>{
    const calls=[];let attempts=0;
    const {client,ends}=fixture(async url=>{
        calls.push(url);
        if(url.endsWith('/admit'))return response({supported:true,sessionId,dvrState:'released'});
        if(url.endsWith('/stop')){
            attempts++;
            if(attempts===1)return response({state:'closing',canResumeSingle:false});
            if(attempts===2)return response({state:'closing',canResumeSingle:true});
            return response({state:'stopped',canResumeSingle:true});
        }
        throw Error('Unexpected route');
    });
    const opening=client.admit(channels,{requireDvrHandoff:true});
    const rejected=assert.rejects(opening,/stopped/);
    const stop=client.stop();
    await rejected;
    assert.equal((await stop).canRetryRelease,true);
    assert.equal(ends.at(-1).canResumeSingle,false);
    assert.equal((await client.retryRelease()).canResumeSingle,false);
    assert.equal((await client.retryRelease()).canResumeSingle,true);
    assert.equal(ends.at(-1).dvrState,'released');
    assert.equal(ends.at(-1).canRetryRelease,false);
    assert.ok(calls.slice(1).every(url=>url.endsWith('/'+sessionId+'/stop')));
    assert.equal(attempts,3);
});

test('denied pre-session DVR handoff polls only its own recovery receipt, requiring explicit stopped state',async()=>{
    const calls=[];let attempts=0;
    const {client,ends}=fixture(async(url,opts)=>{
        calls.push([url,opts.method]);
        if(url.endsWith('/admit'))return response({supported:false,dvrState:'released',canResumeSingle:false,recoveryId:sessionId});
        if(url.endsWith('/'+sessionId+'/admission-release')){
            attempts++;
            return response(attempts===1?{state:'closing',canResumeSingle:true}:{state:'stopped',canResumeSingle:true});
        }
        throw Error('Unexpected route');
    });
    await client.admit(channels,{requireDvrHandoff:true});
    assert.equal((await client.stop()).canRetryRelease,true);
    assert.equal((await client.retryRelease()).canResumeSingle,false);
    assert.equal((await client.retryRelease()).canResumeSingle,true);
    assert.equal(ends.at(-1).dvrState,'released');
    assert.equal(ends.at(-1).canRetryRelease,false);
    assert.ok(calls.slice(1).every(([url,method])=>url.endsWith('/'+sessionId+'/admission-release')&&method==='GET'));
});

const {BurstSyncBrowser}=require('../public/js/components/BurstSyncBrowser');
function startupFixture({bufferStart=0.04}={}){
    const instances=[],failures=[],anchor=1700000000000;
    let now=1000;
    class Hls {
        static isSupported(){return true;}
        static Events={MANIFEST_PARSED:'manifest',FRAG_CHANGED:'changed',FRAG_BUFFERED:'buffered',ERROR:'error'};
        constructor(){this.events={};instances.push(this);}
        on(event,fn){this.events[event]=fn;}
        emit(event,data){this.events[event]?.(event,data);}
        attachMedia(){} loadSource(){} destroy(){}
    }
    function video(){
        const listeners=new Map();let position=0;
        return {readyState:4,paused:true,seeking:false,muted:true,playbackRate:1,
            buffered:{length:1,start:()=>bufferStart,end:()=>24},
            get currentTime(){return position;},
            set currentTime(v){position=v;this.seeking=true;this.emit('seeking');},
            emit(event){listeners.get(event)?.();},
            settle(){this.seeking=false;this.emit('seeked');},
            addEventListener(k,f){listeners.set(k,f);},removeEventListener(k){listeners.delete(k);},
            play(){this.paused=false;return Promise.resolve();},pause(){this.paused=true;},removeAttribute(){},load(){}};
    }
    const videos=[video(),video()],player=new BurstSyncBrowser({videos,Hls,origin:'https://local.invalid',clock:()=>now,onFailure:r=>failures.push(r)});
    player.open([0,1].map(i=>'https://local.invalid/api/burstsync/local/'+sessionId+'/'+i+'/index.m3u8'),[anchor,anchor]);
    for(const h of instances){
        h.emit('manifest');
        h.emit('buffered',{frag:{programDateTime:anchor,start:0,startPTS:0,duration:4}});
    }
    return {player,videos,failures,anchor,advance:ms=>{now+=ms;}};
}
test('browser aligns only the verified first local buffer boundary while paused and waits for both seeks to settle',async()=>{
    const f=startupFixture();
    assert.equal(f.player.ready(),false);
    assert.equal(f.videos[0].currentTime,0.04);assert.equal(f.videos[0].paused,true);
    assert.equal(f.player.ready(),false,'pending native seek must not admit playback');
    f.videos[0].settle();
    assert.equal(f.player.ready(),false);assert.equal(f.videos[1].currentTime,0.04);
    f.videos[1].settle();assert.equal(f.player.ready(),true);
    await f.player.start();
    f.advance(25);f.videos[0].emit('seeking'); // delayed harmless startup event
    assert.equal(f.failures.length,0);
    const obs=f.player.observations();
    assert.equal(obs[0].positionMs,f.anchor+40);
    // After first feedback even a small unexpected seek is forbidden.
    f.videos[0].currentTime=0.05;
    assert.deepEqual(f.failures,['unexpected_seek']);
});
test('browser rejects a missing initial buffer and large seek even before first feedback',async()=>{
    const g=startupFixture({bufferStart:0.5});
    assert.equal(g.player.ready(),false);
    assert.equal(g.videos[0].currentTime,0,'must not skip an unverified opening gap');
    g.player.dispose();
    const f=startupFixture({bufferStart:0});
    assert.equal(f.player.ready(),true);
    await f.player.start();
    f.videos[0].currentTime=2;
    assert.deepEqual(f.failures,['unexpected_seek']);
});
test('browser refuses an initial programme position beyond elapsed playback',async()=>{
    const f=startupFixture({bufferStart:0});
    assert.equal(f.player.ready(),true);await f.player.start();
    // Emulate a decoder/currentTime jump without a seeking event.
    Object.defineProperty(f.videos[0],'currentTime',{value:2,writable:true});
    assert.equal(f.player.observations(),null);
    assert.deepEqual(f.failures,['startup_timestamp_jump']);
});
