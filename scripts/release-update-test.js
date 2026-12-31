const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const {
    ReleaseUpdateService,
    compareStableVersions,
    parseStableVersion,
    validateReleaseMetadata,
    constants
} = require('../server/services/releaseUpdates');
const { createRouter } = require('../server/routes/settings');

function releasePayload(version = '2.5.3') {
    return {
        tag_name: `v${version}`,
        html_url: `https://github.com/MikaelKW/nodecast-tv-plus/releases/tag/v${version}`,
        published_at: '2026-08-01T08:00:00Z',
        draft: false,
        prerelease: false
    };
}

function jsonResponse(payload, { status = 200 } = {}) {
    return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => JSON.stringify(payload)
    };
}

async function listen(app) {
    return new Promise((resolve, reject) => {
        const server = http.createServer(app);
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve(server));
    });
}

async function close(server) {
    await new Promise(resolve => server.close(resolve));
}

async function run() {
    assert.deepEqual(parseStableVersion('v2.5.3'), [2, 5, 3]);
    assert.deepEqual(parseStableVersion('2.5.3'), [2, 5, 3]);
    assert.equal(parseStableVersion('v2.5.3-beta.1'), null);
    assert.equal(compareStableVersions('2.5.3', '2.5.2'), 1);
    assert.equal(compareStableVersions('2.5.2', '2.5.2'), 0);
    assert.equal(compareStableVersions('2.4.9', '2.5.2'), -1);

    assert.deepEqual(validateReleaseMetadata(releasePayload()), {
        version: '2.5.3',
        releaseUrl: 'https://github.com/MikaelKW/nodecast-tv-plus/releases/tag/v2.5.3',
        publishedAt: '2026-08-01T08:00:00.000Z'
    });
    assert.throws(
        () => validateReleaseMetadata({ ...releasePayload(), prerelease: true }),
        /unsupported release metadata/
    );
    assert.throws(
        () => validateReleaseMetadata({
            ...releasePayload(),
            html_url: 'https://example.invalid/releases/tag/v2.5.3'
        }),
        /unexpected release link/
    );

    let now = Date.parse('2026-08-01T09:00:00Z');
    let requests = 0;
    let observedRequest;
    const enabledSettings = { get: async () => ({ automaticUpdateChecks: true }) };
    const service = new ReleaseUpdateService({
        currentVersion: '2.5.2',
        settingsStore: enabledSettings,
        now: () => now,
        fetchImpl: async (url, options) => {
            requests += 1;
            observedRequest = { url, options };
            return jsonResponse(releasePayload());
        }
    });

    const initial = await service.getStatus();
    assert.equal(initial.state, 'update-available');
    assert.equal(initial.latestVersion, '2.5.3');
    assert.equal(initial.updateAvailable, true);
    assert.equal(initial.lastCheckedAt, '2026-08-01T09:00:00.000Z');
    assert.equal(requests, 1);
    assert.equal(observedRequest.url, constants.LATEST_RELEASE_API_URL);
    assert.equal(observedRequest.options.redirect, 'error');
    assert.equal(observedRequest.options.headers['User-Agent'], 'NodeCast-TV-Plus/2.5.2');

    await service.getStatus();
    assert.equal(requests, 1, 'a fresh successful result must be cached');
    now += constants.CACHE_TTL_MS + 1;
    await service.getStatus();
    assert.equal(requests, 2, 'an expired result must be refreshed');

    let releaseFetch;
    let concurrentRequests = 0;
    const concurrent = new ReleaseUpdateService({
        currentVersion: '2.5.2',
        settingsStore: enabledSettings,
        fetchImpl: async () => {
            concurrentRequests += 1;
            await new Promise(resolve => { releaseFetch = resolve; });
            return jsonResponse(releasePayload('2.5.2'));
        }
    });
    const firstCheck = concurrent.checkNow();
    const secondCheck = concurrent.checkNow();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(concurrentRequests, 1, 'identical concurrent checks must share one request');
    releaseFetch();
    const [firstStatus, secondStatus] = await Promise.all([firstCheck, secondCheck]);
    assert.equal(firstStatus.state, 'up-to-date');
    assert.equal(secondStatus.state, 'up-to-date');

    let disabledRequests = 0;
    const disabled = new ReleaseUpdateService({
        currentVersion: '2.5.2',
        settingsStore: { get: async () => ({ automaticUpdateChecks: false }) },
        fetchImpl: async () => {
            disabledRequests += 1;
            return jsonResponse(releasePayload());
        }
    });
    assert.equal((await disabled.getStatus()).state, 'disabled');
    assert.equal(disabledRequests, 0, 'disabled automatic checks must not contact GitHub');
    assert.equal((await disabled.checkNow()).state, 'update-available');
    assert.equal(disabledRequests, 1, 'manual checks must remain available');

    const unavailable = new ReleaseUpdateService({
        settingsStore: enabledSettings,
        fetchImpl: async () => jsonResponse({}, { status: 503 })
    });
    const unavailableStatus = await unavailable.checkNow();
    assert.equal(unavailableStatus.state, 'unavailable');
    assert.ok(unavailableStatus.lastErrorAt);

    const fakeAuth = {
        requireAuth: (req, _res, next) => next(),
        requireAdmin: (req, _res, next) => next()
    };
    const fakeReleaseUpdates = {
        getStatus: async () => ({ state: 'up-to-date', currentVersion: '2.5.2' }),
        checkNow: async () => ({ state: 'up-to-date', currentVersion: '2.5.2' })
    };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { id: 42 };
        next();
    });
    app.use('/api/settings', createRouter({
        authService: fakeAuth,
        releaseUpdateService: fakeReleaseUpdates
    }));
    const server = await listen(app);
    try {
        const { port } = server.address();
        const baseUrl = `http://127.0.0.1:${port}`;
        const statusResponse = await fetch(`${baseUrl}/api/settings/about`);
        assert.equal(statusResponse.status, 200);
        assert.equal((await statusResponse.json()).state, 'up-to-date');

        for (let request = 0; request < 6; request += 1) {
            const response = await fetch(`${baseUrl}/api/settings/about/check`, { method: 'POST' });
            assert.equal(response.status, 200);
        }
        const limited = await fetch(`${baseUrl}/api/settings/about/check`, { method: 'POST' });
        assert.equal(limited.status, 429);

        const invalidPreference = await fetch(`${baseUrl}/api/settings`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ automaticUpdateChecks: 'yes' })
        });
        assert.equal(invalidPreference.status, 400);
        for (const invalidBuffer of [0, 12, 120, '15', null]) {
            const invalid = await fetch(`${baseUrl}/api/settings`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ liveBufferSeconds: invalidBuffer })
            });
            assert.equal(invalid.status, 400, 'Invalid live buffer values must be rejected before writing settings.');
        }
    } finally {
        await close(server);
    }

    console.log('Release update checks passed.');
}

run().catch(error => {
    console.error(error);
    process.exit(1);
});

(async()=>{
 const assert=require('node:assert/strict');const {selectPreview,createDiscovery,REPO}=require('../server/services/enhancedPreviewUpdates');
 const release=(build,date)=>({tag_name:'enhanced-preview-'+build,html_url:'https://github.com/'+REPO+'/releases/tag/enhanced-preview-'+build,published_at:date,prerelease:true,draft:false});
 const a=release('aaaaaaaaaaaa','2026-01-01'),b=release('bbbbbbbbbbbb','2026-01-02');
 assert.equal(selectPreview([a,b],'aaaaaaaaaaaa').updateAvailable,true);assert.equal(selectPreview([a,b],'bbbbbbbbbbbb').updateAvailable,false);assert.equal(selectPreview([a,b],'cccccccccccc').updateAvailable,null);
 assert.equal(selectPreview([{...b,html_url:'https://example.com'}],null),null);
 let calls=0;const d=createDiscovery({readBuild:()=> 'aaaaaaaaaaaa',fetchImpl:async()=>{calls++;return new Response(JSON.stringify([a,b]));}});
 assert.equal((await d.check({enabled:false})).state,'disabled');assert.equal(calls,0);
 const results=await Promise.all([d.check(),d.check()]);assert.equal(results[0].updateAvailable,true);assert.equal(calls,1);await d.check();assert.equal(calls,1);
 console.log('Enhanced preview discovery tests passed');
})().catch(e=>{console.error(e);process.exitCode=1;});

(async()=>{
 const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
 const {checksum,download}=require('../server/services/enhancedUpdateDownload');
 const bytes=Buffer.from('MZ synthetic fixture, not executable');const digest=crypto.createHash('sha256').update(bytes).digest('hex');
 const manifest=digest+'  assets/windows/NodeCastEnhanced-Setup.exe';
 assert.equal(checksum(manifest),digest);assert.throws(()=>checksum(manifest+'\n'+manifest));assert.throws(()=>checksum('invalid'));
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'nodecast-update-test-'));
 try{
 const fetchImpl=async url=>new Response(url.endsWith('SHA256SUMS.txt')?manifest:bytes);
 const result=await download('aaaaaaaaaaaa',dir,{fetchImpl});assert.equal(result.sha256,digest);assert.deepEqual(await fs.readFile(result.path),bytes);
 await assert.rejects(download('aaaaaaaaaaaa',dir,{fetchImpl:async url=>new Response(url.endsWith('SHA256SUMS.txt')?manifest:'tampered')}),/integrity/);
 await assert.rejects(download('aaaaaaaaaaaa',dir,{fetchImpl:async()=>new Response(null,{status:302,headers:{location:'https://example.com/file'}})}),/redirect/);
 await assert.rejects(download('../bad',dir,{fetchImpl}),/Invalid build/);
 assert.equal((await fs.readdir(dir)).length,1);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
 console.log('Enhanced download integrity tests passed');
})().catch(e=>{console.error(e);process.exitCode=1;});

(async()=>{
 const assert=require('node:assert/strict');const {createStaging}=require('../server/services/enhancedUpdateStaging');
 const build='aaaaaaaaaaaa';let resolveDiscovery,resolveStage,progress;
 const staging=createStaging({platform:'win32',discover:()=>new Promise(r=>resolveDiscovery=r),stage:(_b,_d,o)=>{progress=o.onProgress;return new Promise(r=>resolveStage=r);}});
 await assert.rejects(staging.start({build}),/confirmation/);
 const first=staging.start({build,confirm:true});
 await assert.rejects(staging.start({build,confirm:true}),/already/);
 resolveDiscovery({build,state:'update-available',updateAvailable:true});await first;
 await new Promise(r=>setImmediate(r));progress(123);assert.equal(staging.status().bytes,123);
 await assert.rejects(staging.start({build,confirm:true}),/already/);
 resolveStage({size:456,sha256:'a'.repeat(64),path:'private'});await new Promise(r=>setImmediate(r));
 assert.equal(staging.status().state,'verified');assert.equal(staging.status().path,undefined);
 assert.throws(()=>staging.confirmUpgrade({id:staging.status().id,confirm:true}),/authenticity/);
 assert.equal(staging.status().executionEnabled,false);
 const stale=createStaging({platform:'win32',discover:async()=>({build,state:'update-available',updateAvailable:true,stale:true})});
 await assert.rejects(stale.start({build,confirm:true}),/eligible/);
 console.log('Update staging concurrency and confirmation tests passed');
})().catch(e=>{console.error(e);process.exitCode=1;});

{
 const assert=require('node:assert/strict'),crypto=require('node:crypto');
 const {verifyAuthenticity}=require('../server/services/enhancedUpdateAuthenticity');
 const {publicKey,privateKey}=crypto.generateKeyPairSync('ed25519');
 const build='aaaaaaaaaaaa',sha256='b'.repeat(64);
 const signature=crypto.sign(null,Buffer.from('NodeCastEnhanced-Setup.exe\n'+build+'\n'+sha256+'\n'),privateKey).toString('base64');
 const args={build,sha256,signature,publicKey:publicKey.export({type:'spki',format:'pem'})};
 assert.equal(verifyAuthenticity(args),true);
 assert.equal(verifyAuthenticity({...args,build:'cccccccccccc'}),false);
 assert.equal(verifyAuthenticity({...args,sha256:'d'.repeat(64)}),false);
 assert.equal(verifyAuthenticity({...args,publicKey:null}),false);
 console.log('Installer authenticity signature tests passed');
}

(async()=>{
 const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
 const {createStaging}=require('../server/services/enhancedUpdateStaging');
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'stage-recovery-')),build='aaaaaaaaaaaa';
 try{
 const folder=fs.mkdtempSync(path.join(directory,'update-')),file=path.join(folder,'NodeCastEnhanced-Setup.exe'),bytes=Buffer.from('fixture');
 fs.writeFileSync(file,bytes);
 const sha256=crypto.createHash('sha256').update(bytes).digest('hex');
 const manifest=path.join(directory,'staging.json');
 fs.writeFileSync(manifest,JSON.stringify({id:'fixture',build,state:'verified',file,sha256,bytes:bytes.length}));
 const orphan=fs.mkdtempSync(path.join(directory,'update-'));fs.utimesSync(orphan,new Date(0),new Date(0));
 const recovered=createStaging({directory,platform:'win32'});
 assert.equal(recovered.status().state,'verified');assert.equal(fs.existsSync(orphan),false);
 assert.equal(recovered.cancel({id:'fixture'}).state,'cancelled');assert.equal(fs.existsSync(file),false);
 let aborted=false;
 const active=createStaging({directory,platform:'win32',discover:async()=>({build,state:'update-available',updateAvailable:true}),stage:(_b,_d,{signal})=>new Promise((_,reject)=>{signal.addEventListener('abort',()=>{aborted=true;reject(Error('cancelled'));},{once:true});})});
 const s=await active.start({build,confirm:true});await new Promise(r=>setImmediate(r));active.cancel({id:s.id});await new Promise(r=>setImmediate(r));assert.equal(aborted,true);assert.equal(active.status().state,'cancelled');
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
 console.log('Staging restart recovery and cancellation tests passed');
})().catch(e=>{console.error(e);process.exitCode=1;});
