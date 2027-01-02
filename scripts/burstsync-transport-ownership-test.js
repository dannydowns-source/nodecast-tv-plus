'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const { guard, ownUntilClose, ownHttpRequest } = require('../server/services/burstSyncOwnership');
const { fetchWithPolicy } = require('../server/services/outboundSecurity');
const { setTimeout: delay } = require('node:timers/promises');
const key = 'a'.repeat(64);
const busy = { code: 'connection_busy' };
async function idle() {
    for (let n = 0; n < 150; n++) {
        const s = guard.ordinaryStatus();
        if (!(s.active + s.closing + s.quarantined)) return;
        await delay(10);
    }
    assert.fail('ordinary transport did not close');
}

test('request lease survives EOF/request close until its assigned socket closes', async () => {
    const request = new EventEmitter();
    const socket = new EventEmitter();
    assert.equal(ownHttpRequest(() => request), request);
    request.emit('socket', socket);
    request.emit('close');
    assert.throws(() => guard.reserveSession(key), busy);
    socket.emit('close');
    await idle();
    const token = guard.reserveSession(key);
    assert.throws(() => ownHttpRequest(() => assert.fail('must not create socket')), busy);
    assert.equal(guard.releaseSession(key, token), true);
});

test('real child owns ordinary lease until process closes, not kill request', async () => {
    const child = ownUntilClose(() => spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)']));
    assert.throws(() => guard.reserveSession(key), busy);
    const closed = once(child, 'close');
    child.kill();
    assert.throws(() => guard.reserveSession(key), busy);
    await closed;
    await idle();
    assert.throws(() => ownUntilClose(() => { throw Error('invalid spawn'); }), /invalid spawn/);
    await idle();
});

test('actual pinned HTTP media blocks exclusivity and abort releases only after socket closes', async () => {
    process.env.ALLOW_LOCAL_MEDIA_URLS = 'true';
    let hits = 0;
    const server = http.createServer((_req, res) => {
        hits++;
        res.writeHead(200, { 'content-type': 'video/mp2t' });
        res.write('fixture');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    const policy = { allowPrivateHosts: [url], ordinaryMedia: true };
    const controller = new AbortController();
    try {
        const response = await fetchWithPolicy(url, { signal: controller.signal }, policy);
        assert.ok(response.ok);
        response.body.on('error', () => {});
        assert.throws(() => guard.reserveSession(key), busy);
        controller.abort();
        await idle();
        const token = guard.reserveSession(key);
        try {
            await assert.rejects(fetchWithPolicy(url, {}, policy), busy);
            assert.equal(hits, 1);
        } finally { assert.equal(guard.releaseSession(key, token), true); }
    } finally {
        controller.abort();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});

test('actual TCP socket remains owned through an exclusive admission attempt', async () => {
    const server = net.createServer(socket => socket.on('error', () => {}));
    server.listen(0,'127.0.0.1');
    await once(server, 'listening');
    const socket = ownUntilClose(() => net.connect(server.address().port, '127.0.0.1'));
    try {
        await once(socket, 'connect');
        assert.throws(() => guard.reserveSession(key), busy);
        const closed = once(socket, 'close');
        socket.destroy();
        await closed;
        await idle();
    } finally {
        socket.destroy();
        await new Promise(resolve => server.close(resolve));
    }
});

test('authenticated media-tool checkpoint rejects HTTP and CONNECT during exclusive reservation', async () => {
    process.env.ALLOW_LOCAL_MEDIA_URLS = 'true';
    let hits = 0;
    const server = http.createServer((_req, res) => { hits++; res.end('fixture'); });
    let connections = 0;
    server.on('connection', () => connections++);
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const mediaAccessPath = require.resolve('../server/services/mediaAccess');
    require.cache[mediaAccessPath] = { id: mediaAccessPath, filename: mediaAccessPath,
        loaded: true, exports:{ configuredSourceUrls:async () => [origin] } };
    const checkpoint = require('../server/services/mediaToolNetwork');
    const proxy = new URL(await checkpoint.start());
    const auth = 'Basic ' + Buffer.from(proxy.username + ':' + proxy.password).toString('base64');
    function get() {
        return new Promise((resolve,reject) => {
            const req = http.request({ hostname:proxy.hostname, port:proxy.port, path:origin,
                agent:false, headers:{'Proxy-Authorization':auth} }, res => {
                res.resume();
                res.once('end',()=>resolve(res.statusCode));
            });
            req.once('error',reject);
            req.end();
        });
    }
    function connect() {
        return new Promise((resolve,reject) => {
            const req = http.request({ hostname:proxy.hostname,port:proxy.port,
                method:'CONNECT',path:new URL(origin).host,agent:false,
                headers:{'Proxy-Authorization':auth} });
            req.once('connect',(res,socket)=>{socket.destroy();resolve(res.statusCode);});
            req.once('error',reject);
            req.end();
        });
    }
    const token = guard.reserveSession(key);
    try {
        assert.equal(await get(),503);
        assert.equal(await connect(),503);
        assert.equal(connections,0);
        assert.equal(hits,0);
    } finally {
        guard.releaseSession(key,token);
    }
    try {
        assert.equal(await get(),200);
        assert.equal(hits,1);
        await idle();
        assert.equal(await connect(),200);
        await idle();
    } finally {
        await checkpoint.stop();
        server.closeAllConnections();
        await new Promise(resolve=>server.close(resolve));
    }
});

test('provider metadata, M3U, and archive conversion cannot open a socket during BurstSync admission',async t=>{
    const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
    const {XtreamApi}=require('../server/services/xtreamApi');
    const m3u=require('../server/services/m3uParser');
    const {createArchiveHls}=require('../server/services/archiveHls');
    process.env.ALLOW_LOCAL_MEDIA_URLS='true';
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'burstsync-archive-guard-'));
    let hits=0,connections=0;
    const server=http.createServer((req,res)=>{
        hits++;
        if(req.url.startsWith('/player_api.php')){
            res.writeHead(401,{'content-type':'text/plain'});res.write('denied');
        }else res.end('#EXTM3U\n#EXTINF:-1,Fixture\nhttps://fixture.example/live\n');
    });
    server.on('connection',()=>connections++);
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const origin='http://127.0.0.1:'+server.address().port;
    const mediaAccessPath=require.resolve('../server/services/mediaAccess');
    require.cache[mediaAccessPath]={id:mediaAccessPath,filename:mediaAccessPath,loaded:true,exports:{configuredSourceUrls:async()=>[origin]}};
    const service=createArchiveHls({rootDirectory:root,resolveBinary:()=>process.execPath,
        spawnProcess:()=>assert.fail('blocked provider input must never start FFmpeg')});
    const api=new XtreamApi(origin,'fixture','synthetic');
    const token=guard.beginAdmission(key);
    try{
        await assert.rejects(api.getLiveCategories(),busy);
        await assert.rejects(m3u.countEntries(origin+'/playlist'),busy);
        const job=service.start({owner:7,url:origin+'/archive',durationSeconds:10});
        for(let i=0;i<100 && service.status(job.id,7).state!=='failed';i++)await delay(10);
        assert.equal(service.status(job.id,7).state,'failed');
        assert.equal(hits,0);assert.equal(connections,0);
    }finally{assert.ok(guard.endAdmission(token));await service.shutdown();}
    try{
        await assert.rejects(api.getLiveCategories(),/401/);
        await idle(); // Non-success provider bodies must be cancelled, not leak a lease.
        assert.equal(await m3u.countEntries(origin+'/playlist'),1);
        await idle();assert.equal(hits,2);
        const next=guard.beginAdmission(key);assert.ok(guard.endAdmission(next));
    }finally{
        server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
        await fs.rm(root,{recursive:true,force:true});
    }
});

test('ordinary URL and URL-bearing catalogue responses are withheld during exclusive admission, including late and cached responses',async()=>{
    const vm=require('node:vm'),fs=require('node:fs');
    const routes=new Map();
    const router={use(){},get(paths,...handlers){for(const path of [paths].flat())routes.set(path,handlers.at(-1));},post(){},delete(){}};
    const source={id:1,type:'xtream',enabled:true,url:'https://fixture.invalid',username:'fixture',password:'synthetic'};
    const item={item_id:'1',name:'fixture',data:JSON.stringify({stream_url:'https://fixture.invalid/direct'})};
    let lookup=async()=>source;
    const cacheData={direct_source:'https://fixture.invalid/direct',user_info:{password:'synthetic'}};
    const dependencies={
        express:{Router:()=>router},
        'express-rate-limit':{rateLimit:()=>()=>{}},
        '../db':{sources:{getById:()=>lookup()}},
        '../db/sqlite':{getDb:()=>({prepare:()=>({all:()=>[item]})})},
        '../services/cache':{get:()=>cacheData},
        '../services/catalogueService':{getLiveChannelPage:()=>({items:[item]}),getLiveChannel:()=>item,getLiveSummary:()=>({count:1})},
        '../services/requestControls':{SingleFlight:class{}},
        '../services/burstSyncOwnership':require('../server/services/burstSyncOwnership'),
        '../services/urlSecurity':{redactText:String}
    };
    vm.runInNewContext(fs.readFileSync(require.resolve('../server/routes/proxy'),'utf8'),{module:{exports:{}},console,
        require:name=>dependencies[name]??(name.startsWith('.')?{}:require(name))});
    const req={params:{sourceId:'1',streamId:'1',itemId:'1',type:'live'},query:{series_id:'1',vod_id:'1'},user:{id:7}};
    function response(){
        return {statusCode:200,headers:{},set(k,v){this.headers[k]=v;return this;},
            status(code){this.statusCode=code;return this;},json(body){this.body=body;return this;}};
    }
    const endpoints=['/xtream/:sourceId/stream/:streamId/:type?','/m3u/:sourceId','/catalogue/:sourceId/live/channels',
        '/catalogue/:sourceId/live/channels/:itemId','/xtream/:sourceId/auth','/xtream/:sourceId/live_streams',
        '/xtream/:sourceId/vod_streams','/xtream/:sourceId/series','/xtream/:sourceId/series_info','/xtream/:sourceId/vod_info'];
    async function dispatch(path){const res=response();await routes.get(path)(req,res);return res;}
    for(const path of endpoints){
        const res=await dispatch(path);assert.equal(res.statusCode,200,path);assert.equal(res.headers['Cache-Control'],'no-store',path);
    }
    let resolveLookup;
    lookup=()=>new Promise(resolve=>{resolveLookup=resolve;});
    const late=dispatch(endpoints[0]);
    const token=guard.beginAdmission(key);
    try{
        resolveLookup(source);
        const lateRes=await late;
        assert.equal(lateRes.statusCode,503);
        assert.equal(lateRes.body.code,'connection_busy');
        lookup=async()=>source;
        for(const path of endpoints){
            const res=await dispatch(path);assert.equal(res.statusCode,503,path);
            assert.equal(res.body.code,'connection_busy',path);assert.equal(res.headers['Cache-Control'],'no-store',path);
            assert.doesNotMatch(JSON.stringify(res.body),/fixture|synthetic/,path);
        }
        assert.equal((await dispatch('/catalogue/:sourceId/live/summary')).statusCode,200,'Non-playback summary stays available');
    }finally{lookup=async()=>source;assert.ok(guard.endAdmission(token));}
    const reservation=guard.reserveSession(key);
    try{assert.equal((await dispatch(endpoints[0])).statusCode,503);}
    finally{assert.ok(guard.releaseSession(key,reservation));}
    const restored=await dispatch(endpoints[0]);
    assert.equal(restored.statusCode,200);assert.match(restored.body.url,/fixture\/synthetic/);
});

test('per-tool checkpoint credentials attribute HTTP and CONNECT leases to only that child',async()=>{
    process.env.ALLOW_LOCAL_MEDIA_URLS='true';
    const upstream=http.createServer((_req,res)=>{res.writeHead(200);res.write('fixture');});
    // CONNECT is a raw socket to the same allowed host; keep it open.
    const peers=new Set();
    upstream.on('connection',socket=>{peers.add(socket);socket.on('close',()=>peers.delete(socket));});
    upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
    const origin='http://127.0.0.1:'+upstream.address().port;
    const mediaAccessPath=require.resolve('../server/services/mediaAccess');
    require.cache[mediaAccessPath]={id:mediaAccessPath,filename:mediaAccessPath,loaded:true,exports:{configuredSourceUrls:async()=>[origin]}};
    const checkpoint=require('../server/services/mediaToolNetwork');
    await checkpoint.start();
    const code=`
        const http=require('node:http');
        const args=process.argv.slice(1);
        const proxy=new URL(args[args.indexOf('-http_proxy')+1]);
        const origin=args.at(-1);
        const authorization='Basic '+Buffer.from(proxy.username+':'+proxy.password).toString('base64');
        const options={hostname:proxy.hostname,port:proxy.port,agent:false,headers:{'Proxy-Authorization':authorization}};
        const request=http.get({...options,path:origin},res=>{
            res.on('data',()=>process.send({http:res.statusCode}));
        });
        request.on('error',()=>{});
        const tunnel=http.request({...options,method:'CONNECT',path:new URL(origin).host});
        tunnel.on('connect',(res,socket)=>{socket.on('error',()=>{});process.send({connect:res.statusCode});});
        tunnel.on('error',()=>{});tunnel.end();
        setInterval(()=>{},1000);
    `;
    const children=[];
    const launch=async()=>{
        const child=checkpoint.spawnMediaTool(process.execPath,['-e',code,'--','-protocol_whitelist','http,https,tcp',origin],
            {stdio:['ignore','ignore','ignore','ipc']});
        children.push(child);
        const results={};
        await new Promise((resolve,reject)=>{
            const timer=setTimeout(()=>reject(Error('checkpoint fixture timed out')),5000);
            child.on('message',message=>{Object.assign(results,message);if(results.http&&results.connect){clearTimeout(timer);resolve();}});
            child.once('error',error=>{clearTimeout(timer);reject(error);});
        });
        assert.deepEqual(results,{http:200,connect:200});
        return child;
    };
    try{
        const first=await launch(),second=await launch();
        const firstTokens=checkpoint.mediaToolLeaseTokens(first),secondTokens=checkpoint.mediaToolLeaseTokens(second);
        assert.equal(firstTokens.length,3);assert.equal(secondTokens.length,3);
        assert.equal(new Set([...firstTokens,...secondTokens]).size,6);
        assert.equal(guard.ordinaryStatus().active,6);
        assert.throws(()=>guard.beginHandoff(key,firstTokens),busy);
        const closed=once(second,'close');second.kill();await closed;
        for(let n=0;n<100&&checkpoint.mediaToolLeaseTokens(second).length;n++)await delay(10);
        assert.deepEqual(checkpoint.mediaToolLeaseTokens(second),[]);
        const token=guard.beginHandoff(key,checkpoint.mediaToolLeaseTokens(first));
        assert.equal(guard.handoffDrained(token),false);
        assert.throws(()=>checkpoint.spawnMediaTool(process.execPath,['-e','0','--','-protocol_whitelist','http']),busy);
        const firstClosed=once(first,'close');first.kill();await firstClosed;
        await idle();
        assert.ok(guard.handoffDrained(token));assert.ok(guard.endAdmission(token));
        assert.deepEqual(checkpoint.mediaToolLeaseTokens(first),[]);
        // A credential issued to the closed process cannot open fresh media.
        const proxy=new URL(first.spawnargs[first.spawnargs.indexOf('-http_proxy')+1]);
        const status=await new Promise((resolve,reject)=>{
            const req=http.get({hostname:proxy.hostname,port:proxy.port,path:origin,agent:false,
                headers:{'Proxy-Authorization':'Basic '+Buffer.from(proxy.username+':'+proxy.password).toString('base64')}},
                res=>{res.resume();res.once('end',()=>resolve(res.statusCode));});
            req.once('error',reject);
        });
        assert.equal(status,407);
        assert.equal(guard.ordinaryStatus().active,0);
        assert.equal(checkpoint.mediaToolLeaseTokens({}),null);
    }finally{
        for(const child of children)if(child.exitCode===null&&child.signalCode===null)child.kill();
        await checkpoint.stop();
        for(const socket of peers)socket.destroy();
        await new Promise(resolve=>upstream.close(resolve));
        await idle();
    }
});

test('a scoped proxy request awaiting destination policy cannot open upstream after its tool closes',async()=>{
    process.env.ALLOW_LOCAL_MEDIA_URLS='true';
    let hits=0,releasePolicy,enteredPolicy;
    const entered=new Promise(resolve=>{enteredPolicy=resolve;});
    const held=new Promise(resolve=>{releasePolicy=resolve;});
    const upstream=http.createServer((_req,res)=>{hits++;res.end('fixture');});
    upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
    const origin='http://127.0.0.1:'+upstream.address().port;
    const mediaAccessPath=require.resolve('../server/services/mediaAccess');
    require.cache[mediaAccessPath]={id:mediaAccessPath,filename:mediaAccessPath,loaded:true,exports:{
        configuredSourceUrls:async()=>{enteredPolicy();await held;return [origin];}
    }};
    const checkpoint=require('../server/services/mediaToolNetwork');
    await checkpoint.start();
    let child;
    try{
        child=checkpoint.spawnMediaTool(process.execPath,['-e','setInterval(()=>{},1000)','--','-protocol_whitelist','http']);
        const proxy=new URL(child.spawnargs[child.spawnargs.indexOf('-http_proxy')+1]);
        const result=new Promise((resolve,reject)=>{
            const req=http.get({hostname:proxy.hostname,port:proxy.port,path:origin,agent:false,
                headers:{'Proxy-Authorization':'Basic '+Buffer.from(proxy.username+':'+proxy.password).toString('base64')}},
                res=>{res.resume();res.once('end',()=>resolve(res.statusCode));});
            req.once('error',reject);
        });
        await entered;
        const closed=once(child,'close');child.kill();await closed;
        releasePolicy();
        assert.equal(await result,503);assert.equal(hits,0);
        await idle();
        assert.deepEqual(checkpoint.mediaToolLeaseTokens(child),[]);
    }finally{
        releasePolicy();
        if(child&&child.exitCode===null&&child.signalCode===null)child.kill();
        await checkpoint.stop();upstream.closeAllConnections();
        await new Promise(resolve=>upstream.close(resolve));await idle();
    }
});
