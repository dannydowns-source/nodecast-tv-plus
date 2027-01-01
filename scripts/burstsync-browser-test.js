'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const http=require('node:http');
const {once}=require('node:events');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {createHash}=require('node:crypto');
const exec=promisify(execFile);
const {BurstSyncStore,createTsProbe}=require('../server/services/burstSyncStore');
const {BurstSyncSession}=require('../server/services/burstSyncSession');
const {ConnectionGuard}=require('../server/services/burstSyncCore');
const {BurstSyncPlayback}=require('../server/services/burstSyncPlayback');
const {BurstSyncLocalMedia}=require('../server/services/burstSyncLocalMedia');
const {BurstSyncRunner}=require('../server/services/burstSyncRunner');
const {absoluteObservation,localPair}=require('../public/js/components/BurstSyncBrowser');
const {createBurstSyncLocalRouter}=require('../server/routes/burstSyncLocal');
const express=require('express');
const NOW=1700000000000,START=NOW-60000,A='a'.repeat(64),B='b'.repeat(64),ACCOUNT='c'.repeat(64);
const id='00000000-0000-0000-0000-000000000001';
const prefix='/api/burstsync/local/'+id;
test('browser player rejects upstream or mixed-session manifests and maps only active fragment positions',()=>{
    assert.equal(localPair([prefix+'/0/index.m3u8',prefix+'/1/index.m3u8'],'http://localhost').length,2);
    for(const urls of [['https://provider.example/stream.m3u8',prefix+'/1/index.m3u8'],
        [prefix+'/0/index.m3u8',prefix+'/0/index.m3u8'],[prefix+'/0/index.m3u8',prefix.replace(id,id.replace(/1$/,'2'))+'/1/index.m3u8']])
        assert.throws(()=>localPair(urls,'http://localhost'));
    const v={currentTime:1.25,buffered:{length:1,start:()=>0,end:()=>8},readyState:4,paused:false,preservesPitch:true};
    const f={programDateTime:START,start:0,startPTS:0,duration:4};
    assert.equal(absoluteObservation(v,f,NOW).positionMs,START+1250);
    v.currentTime=5;assert.equal(absoluteObservation(v,f,NOW),null);
});
test('actual Chromium + pinned HLS.js decodes two owner-local live TS playlists and switches audio/pause', {timeout:120000},async t=>{
    const {chromium}=require(process.env.BURSTSYNC_PLAYWRIGHT_MODULE||'playwright');
    const hlsPath=process.env.BURSTSYNC_HLS_JS;
    assert.ok(hlsPath,'BURSTSYNC_HLS_JS must point to pinned HLS.js 1.5.7');
    const hlsJs=await fs.readFile(hlsPath);
    assert.equal(createHash('sha256').update(hlsJs).digest('hex'),'a78b3603d762428caba2ef21674e4d47fbc4e7496292b28f845ba7372849360b');
    const ffmpeg=process.env.BURSTSYNC_FFMPEG||'/usr/bin/ffmpeg',ffprobe=process.env.BURSTSYNC_FFPROBE||'/usr/bin/ffprobe';
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'burstsync-real-browser-'));
    const store=await BurstSyncStore.create({root,channelKeys:[A,B],probe:createTsProbe(ffprobe)});
    const fixtures=new Map();
    let p,server,browser,runner;
    t.after(async()=>{
        if(browser)await browser.close().catch(()=>{});
        if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
        if(runner)await runner.stop().catch(()=>{});
        else if(p)await p.stop().catch(()=>{});
        await store.close();await fs.rm(root,{recursive:true,force:true});
    });
    for(const [key,color,freq] of [[A,'red',440],[B,'blue',550]]){
        const file=path.join(root,color+'.ts');
        await exec(ffmpeg,['-v','error','-f','lavfi','-i','color=c='+color+':size=160x90:rate=25',
            '-f','lavfi','-i','sine=frequency='+freq+':sample_rate=48000','-t','4','-c:v','libx264',
            '-pix_fmt','yuv420p','-preset','ultrafast','-g','25','-c:a','aac','-f','mpegts',file],
            {timeout:15000});
        fixtures.set(key,await fs.readFile(file));
    }
    const guard=new ConnectionGuard();let peak=0,active=0;
    const evidence={authorized:true,replayAuthorized:true,accountKey:ACCOUNT,accountLimit:1,
        externalConnections:0,existingInputClosed:true,globalExclusivityVerified:true,timestamped:true,exactRange:true,
        independentRanges:true,retentionMs:7200000,availableDelayMs:4000,switchMs:250,
        observations:[A,B].flatMap(channelKey=>Array.from({length:3},(_,i)=>({
            channelKey,at:NOW-i,startMs:NOW-60000+i*12000,endMs:NOW-48000+i*12000,mediaMs:12000,elapsedMs:3000,exactRangeConfirmed:true,releaseConfirmed:true
        })))};
    // Synthetic deterministic capture clock; actual browser media decode is real.
    let clock=0;
    const session=new BurstSyncSession({guard,evidence,channelKeys:[A,B],initialPlayheadMs:START,now:NOW,monotonic:()=>clock,
        adapter:{stillAuthorized:()=>true,async capture(r){
            active++;peak=Math.max(peak,active);
            const receipts=[];for(let at=r.startMs;at+4000<=r.endMs;at+=4000){
                receipts.push(await store.commitSegment({channelKey:r.channelKey,startMs:at,endMs:at+4000,
                    absoluteTimeVerified:true,media:fixtures.get(r.channelKey)}));
            }clock+=receipts.length*1000;return receipts;
        },confirmClosed:()=>{active--;return active===0;},validateStoredRange:(r,q)=>store.validateStoredRange(r,q)}});
    p=await BurstSyncPlayback.create({session,store,targetDurationSeconds:4});
    let r;for(let i=0;i<8;i++){r=await p.tick(NOW+i*1000);if(r.state==='ready')break;}
    assert.equal(r.state,'ready');
    const wallStart=Date.now();
    runner=new BurstSyncRunner({playback:p,clock:()=>NOW+10000+Date.now()-wallStart,intervalMs:250});
    const media=new BurstSyncLocalMedia(),sid=media.register(7,p,{runner});
    const initialIds=[A,B].map(k=>new Set(p.manifest(k).match(/[a-f0-9-]{36}\.ts/g)));
    const laterRequests=[new Set(),new Set()];
    const app=express();
    app.use(express.json({limit:'8kb'}));
    app.get('/',(_req,res)=>{
        res.setHeader('Set-Cookie','fixture=owner7; HttpOnly; SameSite=Strict');
        res.type('html').send('<video id="v0" playsinline></video><video id="v1" playsinline></video><script src="/hls.js"></script><script src="/controls.js"></script><script src="/browser.js"></script>');
    });
    app.get('/hls.js',(_req,res)=>res.type('js').send(hlsJs));
    app.get(['/controls.js','/browser.js'],async(req,res)=>res.type('js').send(await fs.readFile(
        path.join(__dirname,'../public/js/components',req.path==='/controls.js'?'BurstSyncMediaControls.js':'BurstSyncBrowser.js'))));
    app.use('/api/burstsync/local',(req,_res,next)=>{
        const m=/^\/([^/]+)\/([01])\/([^/]+)$/.exec(req.path);
        if(m&&m[3].endsWith('.ts')&&!initialIds[Number(m[2])].has(m[3]))laterRequests[Number(m[2])].add(m[3]);
        next();
    },createBurstSyncLocalRouter({media,requireAuth:(req,res,next)=>{
        // Synthetic auth harness only: the staging route is never mounted
        // using this credential in the real application.
        if(req.headers.cookie?.includes('fixture=owner7'))req.user={id:7};
        else if(req.headers.cookie?.includes('fixture=other'))req.user={id:8};
        else return res.status(401).end();
        next();
    }}));
    server=http.createServer(app);
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const localBase='http://127.0.0.1:'+server.address().port+'/api/burstsync/local/'+sid;
    assert.equal((await fetch(localBase+'/status')).status,401);
    assert.equal((await fetch(localBase+'/status',{headers:{Cookie:'fixture=other'}})).status,404);
    assert.equal((await fetch(localBase+'/start',{method:'POST',headers:{Cookie:'fixture=other','Content-Type':'application/json'},body:JSON.stringify({readyTiles:['0','1']})})).status,404);
    const executablePath=process.env.BURSTSYNC_CHROMIUM_PATH;
    browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{}),
        args:['--no-sandbox','--disable-dev-shm-usage','--autoplay-policy=no-user-gesture-required']});
    const page=await browser.newPage();
    const failures=[];page.on('pageerror',e=>failures.push(e.message));
    await page.goto('http://127.0.0.1:'+server.address().port);
    const supported=await page.evaluate(()=>Hls.isSupported()&&MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E"'));
    assert.ok(supported,'Chromium does not support the required MSE codec');
    await page.evaluate(sid=>{
        window.failures=[];window.videos=[document.querySelector('#v0'),document.querySelector('#v1')];
        window.player=new BurstSyncBrowser({videos,Hls,onFailure:reason=>window.failures.push(reason)});
        player.open([0,1].map(i=>'/api/burstsync/local/'+sid+'/'+i+'/index.m3u8'));
    },sid);
    await page.waitForFunction(()=>player.ready()||failures.length>0,{},{timeout:20000});
    assert.deepEqual(await page.evaluate(()=>window.failures),[]);
    const send=async(command,body)=>page.evaluate(async({sid,command,body})=>{
        const response=await fetch('/api/burstsync/local/'+sid+'/'+command,{method:'POST',
            headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
        return {status:response.status,data:await response.json()};
    },{sid,command,body});
    assert.equal((await send('start',{readyTiles:['0','1']})).data.state,'playing');
    assert.equal((await send('position',{tile:'0',positionMs:START+999999})).status,400);
    await page.evaluate(()=>player.start());
    await page.waitForFunction(()=>videos.every(v=>v.currentTime>5)||failures.length>0,{},{timeout:15000});
    const observed=await page.evaluate(()=>({failures,observations:player.observations(),
        frames:videos.map(v=>v.getVideoPlaybackQuality().totalVideoFrames),times:videos.map(v=>v.currentTime)}));
    assert.deepEqual(observed.failures,[]);
    assert.ok(observed.frames.every(n=>n>=100),JSON.stringify(observed));
    assert.ok(observed.observations?.every(o=>o.positionMs>=START+4000),JSON.stringify(observed));
    assert.ok(Math.abs(observed.observations[0].positionMs-observed.observations[1].positionMs)<=2000,JSON.stringify(observed));
    for(let i=0;i<2;i++)assert.equal((await send('position',{tile:String(i),positionMs:observed.observations[i].positionMs})).status,200);
    // Feed actual local fragment positions into the coordinator, progressively
    // refill and slide the disk windows, and let HLS.js poll fresh manifests.
    // Both must cross the original 24-second prefill, not merely play cached media.
    const deadline=Date.now()+35000;
    let last=observed.observations;
    while(last.some(o=>o.positionMs<START+26000)&&Date.now()<deadline){
        const state=p.report();
        assert.equal(state.state,'playing',JSON.stringify(state));
        await page.waitForTimeout(750);
        const current=await page.evaluate(()=>({failures,obs:player.observations()}));
        assert.deepEqual(current.failures,[]);
        if(current.obs){
            for(let i=0;i<2;i++)assert.equal((await send('position',{tile:String(i),positionMs:current.obs[i].positionMs})).status,200);
            last=current.obs;
        }
    }
    assert.ok(last.every(o=>o.positionMs>=START+26000),JSON.stringify(last));
    assert.ok(laterRequests.every(x=>x.size>0),'Both players must request newly published local media');
    assert.ok(Math.abs(last[0].positionMs-last[1].positionMs)<=2000,JSON.stringify(last));
    assert.equal(await page.evaluate(()=>player.apply({tiles:[{tile:'0',rate:1,muted:true},{tile:'1',rate:1.15,muted:false}]})),true);
    const audio=await page.evaluate(()=>videos.map(v=>({muted:v.muted,rate:v.playbackRate,pitch:v.preservesPitch})));
    assert.equal(audio[0].muted,true);assert.equal(audio[1].muted,false);
    assert.ok(audio[1].rate<=1.2);
    assert.equal((await send('control',{action:'audio',tile:'1'})).data.tiles[1].muted,false);
    await page.evaluate(()=>player.pauseTile('1',true));
    assert.equal((await send('control',{action:'pause',tile:'1',paused:true})).data.tiles[1].paused,true);
    assert.equal(await page.evaluate(()=>videos[1].paused),true);
    await page.evaluate(()=>player.pauseTile('1',false));
    assert.equal((await send('control',{action:'pause',tile:'1',paused:false})).data.tiles[1].paused,false);
    assert.equal(await page.evaluate(()=>videos[1].paused),false);
    await page.evaluate(()=>player.dispose());
    assert.equal((await send('stop',{})).data.canResumeSingle,true);
    assert.deepEqual(failures,[]);
    assert.equal(peak,1);
});
