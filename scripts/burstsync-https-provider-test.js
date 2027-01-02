'use strict';
// Controlled HTTPS fixture only. Never contacts a real IPTV provider.
// The parent creates an ephemeral CA/cert and launches an isolated child so
// production TLS verification stays enabled (no NODE_TLS_REJECT_UNAUTHORIZED).
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),https=require('node:https');
const {execFile}=require('node:child_process'),{promisify}=require('node:util');
const exec=promisify(execFile);
const {generateKeyPairSync,sign,createHash}=require('node:crypto');
const {createVerifiedProvider,signedBytes}=require('../server/services/burstSyncVerifiedProvider');
const {BurstSyncAdmission,createViewerPrincipal}=require('../server/services/burstSyncAdmission');
const {BurstSyncJournal}=require('../server/services/burstSyncJournal');
const {createTsProbe}=require('../server/services/burstSyncStore');
const {ConnectionGuard}=require('../server/services/burstSyncCore');
const {RecordingCatalogue}=require('../server/services/recordingCatalogue');
const A='a'.repeat(64),B='b'.repeat(64),secret='s'.repeat(32);
const ffmpeg=process.env.BURSTSYNC_FFMPEG||'/usr/bin/ffmpeg',ffprobe=process.env.BURSTSYNC_FFPROBE||'/usr/bin/ffprobe';
const fixtureRoot=process.env.NODECAST_HTTPS_FIXTURE_ROOT;
const mp4=process.env.NODECAST_HTTPS_FIXTURE_FORMAT==='mp4';
const mixed=mp4||process.env.NODECAST_HTTPS_FIXTURE_FORMAT==='mixed';

if(!fixtureRoot){
    for(const mode of ['hls','mixed','mp4'])test('isolated TLS runner verifies '+mode+' replay with real sockets and FFprobe',{timeout:120000},async t=>{
        const root=await fs.mkdtemp(path.join(os.tmpdir(),'nc-https-fixture-'));
        t.after(()=>fs.rm(root,{recursive:true,force:true}));
        await exec('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1',
            '-addext','subjectAltName=IP:127.0.0.1','-keyout',path.join(root,'key.pem'),'-out',path.join(root,'cert.pem')],{timeout:15000});
        const env={...process.env};delete env.NODE_TEST_CONTEXT;
        const child=await exec(process.execPath,['--test',__filename],{timeout:105000,maxBuffer:1024*1024,
            env:{...env,NODECAST_HTTPS_FIXTURE_ROOT:root,NODECAST_HTTPS_FIXTURE_FORMAT:mode,NODE_EXTRA_CA_CERTS:path.join(root,'cert.pem'),NODE_TLS_REJECT_UNAUTHORIZED:'1'}});
        assert.match(child.stdout,/real HTTPS signed admission and DVR return/);
    });
}else{
    test('real HTTPS signed admission and DVR return',{timeout:100000},async t=>{
        const root=fixtureRoot,fixtures=new Map();
        for(const [channel,color] of [[A,'red'],[B,'blue']]){
            const directMp4=mp4&&channel===B;
            const filename=path.join(root,color+(directMp4?'.mp4':'.ts'));
            await exec(ffmpeg,['-v','error','-f','lavfi','-i','color=c='+color+':size=160x90:rate=25',
                '-t',mixed&&channel===B?'12':'4','-an','-c:v',directMp4?'libx264':'mpeg2video','-g','25',
                ...(directMp4?['-preset','ultrafast','-bf','0','-movflags','+faststart']:[]),'-f',directMp4?'mp4':'mpegts',filename],{timeout:15000});
            fixtures.set(channel,await fs.readFile(filename));
        }
        const guard=new ConnectionGuard(),journal=new BurstSyncJournal(root);
        const ordinary=guard.beginOrdinary();
        const provider=generateKeyPairSync('ed25519'),witness=generateKeyPairSync('ed25519');
        const sampleStart=Date.now()-90000;
        const served=new Map(),closed=new Set(),sockets=new Set();
        let peak=0,requests=0,stops=0,manager,server;
        t.after(async()=>{
            await manager?.shutdown();
            if(server){for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));}
        });
        const envelope=(key,kind,challenge,fields,answer)=>{
            const claims=[Date.now(),...fields,...answer];
            return {claims,signature:sign(null,signedBytes(kind,challenge,claims),key).toString('base64url')};
        };
        server=https.createServer({key:await fs.readFile(path.join(root,'key.pem')),cert:await fs.readFile(path.join(root,'cert.pem'))},(req,res)=>{
            const [channel,start,end,name]=new URL(req.url,'https://fixture.invalid').pathname.slice(1).split('/');
            const objectId=req.headers['x-nodecast-object'],operationId=req.headers['x-nodecast-operation'];
            if(!fixtures.has(channel)||typeof objectId!=='string'||typeof operationId!=='string'||
                served.has(objectId)||!guard.blocksOrdinaryMedia()){
                res.writeHead(400,{Connection:'close'});res.end();return;
            }
            const direct=mixed&&channel===B&&name===(mp4?'exact.mp4':'exact.ts');
            const manifest=name==='index.m3u8';
            const duration=direct?12000:4000;
            const at=manifest?null:direct?Number(start):Number(name?.slice(0,-3));
            if((mixed&&channel===B&&!direct)||(!manifest&&(!Number.isSafeInteger(at)||at<Number(start)||
                at+duration>Number(end)||direct&&at+duration!==Number(end)))){
                res.writeHead(400,{Connection:'close'});res.end();return;
            }
            let body;
            if(manifest){
                const lines=['#EXTM3U'];
                for(let position=Number(start);position+4000<=Number(end);position+=4000)
                    lines.push('#EXT-X-PROGRAM-DATE-TIME:'+new Date(position).toISOString(),'#EXTINF:4.000,',position+'.ts');
                lines.push('#EXT-X-ENDLIST');body=Buffer.from(lines.join('\n'));
            }else body=fixtures.get(channel);
            requests++;
            served.set(objectId,{channel,operationId,kind:manifest?'manifest':'segment',
                start:at,end:at===null?null:at+duration,hash:createHash('sha256').update(body).digest('hex')});
            req.socket.once('close',()=>closed.add(objectId));
            res.writeHead(200,{'Content-Length':body.length,Connection:'close'});res.end(body);
        });
        server.on('connection',socket=>{
            sockets.add(socket);peak=Math.max(peak,sockets.size);
            socket.once('close',()=>sockets.delete(socket));
        });
        await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
        const origin='https://127.0.0.1:'+server.address().port;
        const source={id:1,type:'xtream',enabled:1,url:origin,username:'fixture',password:'fixture'};
        manager=new BurstSyncAdmission({root,secret,guard,probe:createTsProbe(ffprobe),
            ...(mp4?{recording:{catalogue:new RecordingCatalogue(path.join(root,'recordings')),ffmpeg,ffprobe,
                withReservation:work=>work()}}:{}),
            resolveChannel:async(id,itemId)=>({sourceId:id,source,key:itemId==='1'?A:B,channel:{item_id:itemId}}),
            authorizePair:()=>true,isViewerCurrent:()=>true,
            prepareHandoff:()=>({ordinaryTokens:[ordinary],release:async()=>{
                stops++;assert.ok(await journal.read());return guard.finishOrdinary(ordinary,()=>true);
            }}),
            providerFor:pair=>{
                const adapter=createVerifiedProvider({pair,providerKey:provider.publicKey,timeKey:witness.publicKey,
                    exchange:async(kind,{challenge,fields})=>{
                        let answer;
                        if(kind==='handoff-authorized')answer=[true,true,1];
                        else if(kind==='authorized')answer=[true];
                        else if(kind==='handoff-released')answer=[stops===1,true,true,sockets.size];
                        else if(kind==='account-contract')answer=[1,sockets.size,true,true,true,true,true,true,true,7200000,4000,sampleStart];
                        else if(kind==='replay-locator'){
                            const base=origin+'/'+fields[1]+'/'+fields[3]+'/'+fields[4];
                            answer=mixed&&fields[1]===B?[base+(mp4?'/exact.mp4':'/exact.ts'),mp4?'mp4':'mpegts']:[base+'/index.m3u8'];
                        }
                        else if(kind==='object-released'){
                            // Real server-side socket close notification, not
                            // inferred from the client's response EOF.
                            for(let i=0;i<100&&!closed.has(fields[3]);i++)await new Promise(r=>setTimeout(r,10));
                            const s=served.get(fields[3]);
                            answer=[!!s&&s.channel===fields[1]&&s.operationId===fields[2]&&s.kind===fields[4]&&closed.has(fields[3]),sockets.size];
                        }else throw Error(kind);
                        return envelope(provider.privateKey,kind,challenge,fields,answer);
                    },
                    exchangeTime:async(kind,{challenge,fields})=>{
                        // Independent synthetic programme inventory for known
                        // generated bytes. Not a real-world time authority.
                        const s=served.get(fields[3]);
                        const expected=fixtures.get(fields[1]);
                        const hash=expected&&createHash('sha256').update(expected).digest('hex');
                        return envelope(witness.privateKey,kind,challenge,fields,[!!s&&s.channel===fields[1]&&s.operationId===fields[2]&&
                            hash===fields[4]&&s.hash===fields[4]&&s.start===fields[5]&&s.end===fields[6]]);
                    }});
                // Explicit loopback pin for this test only. Real production
                // uses authorizeMediaUrl plus its outbound DNS policy.
                return {...adapter,resolveTarget:url=>{
                    const parsed=new URL(url);assert.equal(parsed.origin,origin);
                    return {parsed,address:'127.0.0.1',family:4};
                }};
            }});
        await manager.initialize();
        const req={owner:7,sessionId:'https-fixture-login',channels:[{sourceId:1,itemId:'1'},{sourceId:1,itemId:'2'}]};
        assert.equal((await manager.preflight(req)).canAttempt,true);assert.equal(requests,0);
        const result=await manager.admit({...req,requireDvrHandoff:true});
        assert.equal(result.supported,true,JSON.stringify(result));
        assert.equal(result.dvrState,'released');assert.equal(stops,1);assert.ok(requests>=(mixed?15:24));assert.equal(peak,1);
        const principal=createViewerPrincipal(secret,req.owner,req.sessionId);
        assert.equal(manager.media.status(principal,result.sessionId).tiles.length,2);
        // The real runner must produce both local manifests from the real
        // HTTPS transport, not just pass eligibility measurement.
        let status;
        const until=Date.now()+30000;
        do{
            status=manager.media.heartbeat(principal,result.sessionId);
            if(status.state==='ready')break;
            assert.equal(status.state,'prefill',JSON.stringify(status));
            await new Promise(r=>setTimeout(r,150));
        }while(Date.now()<until);
        assert.equal(status.state,'ready',JSON.stringify(status));
        for(const [tile,channel] of [['0',A],['1',B]]){
            const manifest=manager.media.manifest(principal,result.sessionId,tile);
            assert.match(manifest,/#EXT-X-PROGRAM-DATE-TIME:/);
            const name=manifest.match(/[a-f0-9-]{36}\.ts/)[0];
            const playable=await manager.media.segment(principal,result.sessionId,tile,name);
            if(mp4&&channel===B){
                assert.notDeepEqual(playable,fixtures.get(channel));
                const file=path.join(root,'published.ts');await fs.writeFile(file,playable);
                assert.equal(await createTsProbe(ffprobe)(file,12000),true);
            }else assert.deepEqual(playable,fixtures.get(channel));
        }
        assert.equal((await manager.media.start(principal,result.sessionId,['0','1'])).state,'playing');
        assert.throws(()=>guard.beginOrdinary(),{code:'connection_busy'});
        assert.equal((await manager.media.stop(principal,result.sessionId)).canResumeSingle,true);
        assert.equal(sockets.size,0);assert.equal(peak,1);assert.equal(await journal.read(),null);assert.ok(guard.beginOrdinary());
    });
}
