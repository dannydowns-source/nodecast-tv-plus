'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
test('production status is authenticated, read-only and never admits a provider',()=>{
    const routes=[],middleware=[],auth={requireAuth(){}};
    const router={use:fn=>middleware.push(fn),get:(path,...handlers)=>routes.push({path,handlers})};
    const module={exports:{}},root=path.join(__dirname,'..');
    vm.runInNewContext(fs.readFileSync(path.join(root,'server/routes/burstSyncStatus.js'),'utf8'),{
        module,require:name=>{
            if(name==='express')return {Router:()=>router};
            if(name==='../auth')return auth;
            if(name==='express-rate-limit')return {rateLimit:()=>()=>{}};
            assert.fail('Unexpected production dependency: '+name);
        }
    });
    assert.equal(middleware[0],auth.requireAuth);assert.equal(routes.length,1);
    assert.equal(routes[0].path,'/status');
    let body,cache;
    routes[0].handlers.at(-1)({body:{supported:true,globalExclusivityVerified:true}},
        {set:(key,value)=>{assert.equal(key,'Cache-Control');cache=value;return {json:value=>{body=value;}};}});
    assert.equal(cache,'no-store');assert.equal(body.supported,false);assert.equal(body.mode,'single');
    assert.equal(body.reason,'provider_verification_required');
    const index=fs.readFileSync(path.join(root,'server/index.js'),'utf8');
    assert.ok(index.indexOf("app.use('/api', auth.requireSameOrigin)")<index.indexOf("app.use('/api/burstsync', require('./routes/burstSyncStatus'))"));
    assert.doesNotMatch(index,/burstSyncLocal|BurstSyncAdmission/);
});
