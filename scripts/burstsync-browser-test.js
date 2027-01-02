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
const {createTsProbe}=require('../server/services/burstSyncStore');
const {BurstSyncAdmission}=require('../server/services/burstSyncAdmission');
const {BurstSyncJournal}=require('../server/services/burstSyncJournal');
const {RecordingCatalogue}=require('../server/services/recordingCatalogue');
const {ConnectionGuard}=require('../server/services/burstSyncCore');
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
for(const mode of ['hls','mixed-mp4'])test('actual Chromium '+mode+' admits two channels, plays owner-local live TS and operates the staged control panel', {timeout:120000},async t=>{
    const mixed=mode==='mixed-mp4';
    const {chromium}=require(process.env.BURSTSYNC_PLAYWRIGHT_MODULE||'playwright');
    const hlsPath=process.env.BURSTSYNC_HLS_JS;
    assert.ok(hlsPath,'BURSTSYNC_HLS_JS must point to pinned HLS.js 1.5.7');
    const hlsJs=await fs.readFile(hlsPath);
    assert.equal(createHash('sha256').update(hlsJs).digest('hex'),'a78b3603d762428caba2ef21674e4d47fbc4e7496292b28f845ba7372849360b');
    const ffmpeg=process.env.BURSTSYNC_FFMPEG||'/usr/bin/ffmpeg',ffprobe=process.env.BURSTSYNC_FFPROBE||'/usr/bin/ffprobe';
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'burstsync-real-browser-'));
    const fixtures=new Map();
    let manager,server,browser;
    t.after(async()=>{
        if(browser)await browser.close().catch(()=>{});
        if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
        if(manager)await manager.shutdown();
        await fs.rm(root,{recursive:true,force:true});
    });
    for(const [key,color,freq] of [[A,'red',440],[B,'blue',550]]){
        const direct=mixed&&key===B;
        const file=path.join(root,color+(direct?'.mp4':'.ts'));
        if(direct)await exec(ffmpeg,['-v','error','-f','lavfi','-i','color=c='+color+':size=160x90:rate=25',
            '-t','12','-an','-c:v','libx264','-pix_fmt','yuv420p','-preset','ultrafast','-g','25','-bf','0',
            '-movflags','+faststart','-f','mp4',file],{timeout:15000});
        else await exec(ffmpeg,['-v','error','-f','lavfi','-i','color=c='+color+':size=160x90:rate=25',
            '-f','lavfi','-i','sine=frequency='+freq+':sample_rate=48000','-t','4','-c:v','libx264',
            '-pix_fmt','yuv420p','-preset','ultrafast','-g','25','-c:a','aac','-f','mpegts',file],
            {timeout:15000});
        fixtures.set(key,await fs.readFile(file));
    }
    const guard=new ConnectionGuard(),secret='s'.repeat(32);
    const source={id:1,type:'xtream',enabled:1,url:'https://fixture.example',username:'fixture',password:'synthetic'};
    let elapsed=0,active=0,peak=0,requests=0;
    const wholeRequests=[];
    const wallStart=Date.now(),journal=new BurstSyncJournal(root);
    const catalogue=new RecordingCatalogue(path.join(root,'recordings'));
    let reservations=0;
    manager=new BurstSyncAdmission({root,secret,guard,recording:{catalogue,ffmpeg,ffprobe,
        readStorage:async()=>({recordingHeadroomBytes:1024**3}),
        // Fixture owns the whole recording catalogue; real app must supply its shared reservation.
        withReservation:async work=>{reservations++;return work();}},clock:()=>NOW+elapsed+Date.now()-wallStart,monotonic:()=>elapsed,
        resolveChannel:async(sourceId,itemId)=>({sourceId,source,channel:{item_id:itemId},key:itemId==='1'?A:B}),
        authorizePair:({owner})=>owner===7,isViewerCurrent:({owner,sessionId,authEpoch})=>owner===7&&sessionId==='login-7'&&authEpoch===0,probe:createTsProbe(ffprobe),
        providerFor:pair=>({
            stillAuthorized:()=>true,
            inspectAccount:()=>({accountKey:pair.accountKey,channelKeys:pair.channelKeys,authorized:true,replayAuthorized:true,
                globalExclusivityVerified:true,accountLimit:1,externalConnections:0,existingInputClosed:true,
                timestamped:true,exactRange:true,independentRanges:true,retentionMs:7200000,availableDelayMs:4000,sampleStartMs:START}),
            resolveReplay:r=>{
                const base='https://fixture.example/'+r.channelKey+'/'+r.startMs+'/'+r.endMs;
                if(mixed&&r.channelKey===B){
                    wholeRequests.push([r.startMs,r.endMs]);
                    assert.equal(r.endMs-r.startMs,12000);
                    assert.equal((r.startMs-START)%12000,0);
                    return {url:base+'/exact.mp4',format:'mp4'};
                }
                return base+'/index.m3u8';
            },
            resolveTarget:url=>({url}),
            requestObject:async({url})=>{
                active++;peak=Math.max(peak,active);requests++;
                assert.throws(()=>guard.beginOrdinary(),{code:'connection_busy'});
                const [channel,start,end,name]=new URL(url).pathname.slice(1).split('/');
                let body;
                if(name==='index.m3u8'){
                    const lines=['#EXTM3U'];
                    for(let at=Number(start);at+4000<=Number(end);at+=4000)
                        lines.push('#EXT-X-PROGRAM-DATE-TIME:'+new Date(at).toISOString(),'#EXTINF:4.000,',at+'.ts');
                    lines.push('#EXT-X-ENDLIST','');body=Buffer.from(lines.join('\n'));elapsed+=100;
                }else{body=fixtures.get(channel);elapsed+=name==='exact.mp4'?2850:950;}
                active--;return {body,closed:true,error:null};
            },
            verifyProviderRelease:r=>({accountKey:r.accountKey,operationId:r.operationId,objectId:r.objectId,
                released:active===0,activeConnections:active,checkedAtMs:Date.now()}),
            // Fixture-only attestation of synthetic colour bars, not real provider evidence.
            verifyAbsoluteTime:({request,segment,media,objectId,sha256})=>({
                verified:media.equals(fixtures.get(request.channelKey)),independent:true,channelKey:request.channelKey,
                operationId:request.operationId,objectId,sha256,startMs:segment.startMs,endMs:segment.endMs})
        })});
    await manager.initialize();
    const principal=manager.viewerPrincipal(7,'login-7');
    const initialIds=[null,null],laterRequests=[new Set(),new Set()];
    const app=express();
    app.use(express.json({limit:'8kb'}));
    app.get('/',(_req,res)=>{
        res.setHeader('Set-Cookie','fixture=owner7; HttpOnly; SameSite=Strict');
        res.type('html').send('<div id="panel"></div><script src="/hls.js"></script><script src="/controls.js"></script><script src="/browser.js"></script><script src="/client.js"></script><script src="/panel.js"></script>');
    });
    app.get('/hls.js',(_req,res)=>res.type('js').send(hlsJs));
    const scripts={'/controls.js':'BurstSyncMediaControls.js','/browser.js':'BurstSyncBrowser.js',
        '/client.js':'BurstSyncClient.js','/panel.js':'BurstSyncPanel.js'};
    app.get(Object.keys(scripts),async(req,res)=>res.type('js').send(await fs.readFile(path.join(__dirname,'../public/js/components',scripts[req.path]))));
    app.use('/api/burstsync/local',(req,_res,next)=>{
        const m=/^\/([^/]+)\/([01])\/([^/]+)$/.exec(req.path);
        if(m&&req.headers.cookie?.includes('fixture=owner7')){
            const tile=Number(m[2]);
            if(m[3]==='index.m3u8'&&!initialIds[tile]){
                try{const manifest=manager.media.manifest(principal,m[1],m[2]);if(manifest)initialIds[tile]=new Set(manifest.match(/[a-f0-9-]{36}\.ts/g));}catch{}
            }
            if(m[3].endsWith('.ts')&&initialIds[tile]&&!initialIds[tile].has(m[3]))laterRequests[tile].add(m[3]);
        }
        next();
    },createBurstSyncLocalRouter({media:manager.media,admission:manager,requireAuth:(req,res,next)=>{
        if(req.headers.cookie?.includes('fixture=owner7')){req.user={id:7};req.authSession={sid:'login-7',authEpoch:0};}
        else if(req.headers.cookie?.includes('fixture=otherEpoch')){req.user={id:7};req.authSession={sid:'login-7',authEpoch:1};}
        else if(req.headers.cookie?.includes('fixture=otherLogin')){req.user={id:7};req.authSession={sid:'another-login',authEpoch:0};}
        else if(req.headers.cookie?.includes('fixture=other')){req.user={id:8};req.authSession={sid:'login-8',authEpoch:0};}
        else return res.status(401).end();
        next();
    }}));
    server=http.createServer(app);server.listen(0,'127.0.0.1');await once(server,'listening');
    const base='http://127.0.0.1:'+server.address().port;
    const executablePath=process.env.BURSTSYNC_CHROMIUM_PATH;
    browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{}),
        args:['--no-sandbox','--disable-dev-shm-usage','--autoplay-policy=no-user-gesture-required']});
    const page=await browser.newPage();
    const failures=[];page.on('pageerror',e=>failures.push(e.message));
    await page.goto(base);
    assert.ok(await page.evaluate(()=>Hls.isSupported()&&MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E"')));
    const result=await page.evaluate(async()=>{
        window.panel=new BurstSyncPanel({root:document.querySelector('#panel'),Hls,onEnd:s=>window.end=s});
        window.videos=panel.tiles.map(t=>t.video);
        return panel.open([{sourceId:1,itemId:'1',name:'Red'},{sourceId:1,itemId:'2',name:'Blue'}]);
    });
    assert.equal(result.supported,true,JSON.stringify(result));
    const localBase=base+'/api/burstsync/local/'+result.sessionId;
    assert.equal((await fetch(localBase+'/status')).status,401);
    for(const cookie of ['fixture=other','fixture=otherLogin','fixture=otherEpoch']){
        assert.equal((await fetch(localBase+'/status',{headers:{Cookie:cookie}})).status,404);
        assert.equal((await fetch(localBase+'/stop',{method:'POST',headers:{Cookie:cookie,'Content-Type':'application/json'},body:'{}'})).status,404);
    }
    await page.waitForFunction(start=>window.end||(panel.latest?.state==='playing'&&panel.latest.tiles.every(t=>t.positionMs>=start+26000)),START,{timeout:45000});
    const observed=await page.evaluate(()=>({end:window.end,obs:panel.client.player.observations(),status:panel.latest,
        frames:videos.map(v=>v.getVideoPlaybackQuality().totalVideoFrames)}));
    assert.equal(observed.end,undefined,JSON.stringify(observed));
    assert.ok(observed.frames.every(n=>n>=100),JSON.stringify(observed));
    assert.ok(observed.obs?.every(o=>o.positionMs>=START+26000),JSON.stringify(observed));
    assert.ok(Math.abs(observed.obs[0].positionMs-observed.obs[1].positionMs)<=2000,JSON.stringify(observed));
    assert.ok(laterRequests.every(x=>x.size>0),'Both players must request newly published local media');
    await page.getByRole('button',{name:'Save clip 1',exact:true}).click();
    await page.waitForFunction(()=>panel.notice.textContent.startsWith('Saved ')||panel.notice.textContent.includes('unavailable'),{},{timeout:15000});
    assert.match(await page.evaluate(()=>panel.notice.textContent),/^Saved /);
    const recorded=await catalogue.listFor({id:7});assert.equal(recorded.length,1);assert.equal(recorded[0].state,'completed');
    assert.equal((await catalogue.listFor({id:8})).length,0);assert.equal(reservations,1);
    await page.getByRole('button',{name:'Audio 2'}).click();
    await page.waitForFunction(()=>videos[0].muted&& !videos[1].muted);
    await page.getByRole('button',{name:'Pause 2'}).click();
    await page.waitForFunction(()=>window.end||(videos[1].paused&&panel.latest.tiles[1].paused));
    assert.equal(await page.evaluate(()=>window.end),undefined);
    await page.waitForTimeout(900);
    await page.getByRole('button',{name:'Resume 2'}).click();
    await page.waitForFunction(()=>window.end||(!videos[1].paused&&!panel.latest.tiles[1].paused));
    assert.equal(await page.evaluate(()=>window.end),undefined);
    await page.getByRole('button',{name:'Side by side'}).click();
    await page.waitForFunction(()=>panel.grid.dataset.layout==='side-by-side');
    await page.getByRole('button',{name:'Save layout',exact:true}).click();
    await page.waitForFunction(()=>panel.notice.textContent==='Layout saved');
    await page.getByRole('button',{name:'Picture in picture',exact:true}).click();
    await page.waitForFunction(()=>panel.grid.dataset.layout==='pip');
    await page.getByRole('button',{name:'Restore layout',exact:true}).click();
    await page.waitForFunction(()=>panel.grid.dataset.layout==='side-by-side'&&panel.notice.textContent==='Layout restored');
    await page.getByRole('button',{name:'Stop',exact:true}).click();
    await page.waitForFunction(()=>window.end);
    assert.equal(await page.evaluate(()=>window.end.canResumeSingle),true);
    assert.equal(manager.status().state,'idle');assert.equal(await journal.read(),null);
    assert.deepEqual(failures,[]);assert.equal(peak,1);assert.ok(requests>=(mixed?15:24));
    if(mixed)assert.ok(wholeRequests.length>=6,'measured whole-range MP4 must continue beyond initial prefill');
});
