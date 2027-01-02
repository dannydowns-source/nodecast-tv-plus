'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {createBurstSyncApplicationBindings}=require('../server/services/burstSyncApplicationBindings');

test('production discovery and local pair preflight are authenticated and never admit or open a provider',async()=>{
    const routes=[],middleware=[],auth={requireAuth(){}};
    let enabled=true,hidden=false,revoked=false,lookups=0;
    const database={
        sources:{getById:async id=>{lookups++;return {id,type:'xtream',enabled,url:'https://fixture.invalid',
            username:id===2?'other':'fixture',password:'synthetic',catalogueBaseline:{connectionRevision:1}};}},
        users:{getById:async id=>id===7?{id}:null},
        userSecurity:{isSessionCurrent:(_user,s)=>!revoked&&s.sid==='login'&&s.authEpoch===3},
        sourceConnectionRevision:()=>1
    };
    const router={use:fn=>middleware.push(fn),get:(path,...handlers)=>routes.push({method:'GET',path,handlers}),
        post:(path,...handlers)=>routes.push({method:'POST',path,handlers})};
    const module={exports:{}},root=path.join(__dirname,'..');
    vm.runInNewContext(fs.readFileSync(path.join(root,'server/routes/burstSyncStatus.js'),'utf8'),{
        module,require:name=>{
            if(name==='express')return {Router:()=>router};
            if(name==='../auth')return auth;
            if(name==='express-rate-limit')return {rateLimit:()=>()=>{}};
            if(name==='../services/burstSyncApplicationBindings')return {createBurstSyncApplicationBindings};
            if(name==='../db')return database;
            if(name==='../db/sqlite')return {getDb:()=>({prepare:()=>({all:(sourceId,itemId)=>hidden?[]:[{id:sourceId+':'+itemId,item_id:itemId}]})})};
            if(name==='../config/security')return {jwtSecret:'s'.repeat(32)};
            assert.fail('Unexpected production dependency: '+name);
        }
    });
    assert.equal(middleware[0],auth.requireAuth);assert.equal(routes.length,2);
    assert.deepEqual(routes.map(r=>[r.method,r.path]),[['GET','/status'],['POST','/preflight']]);
    const invoke=async(route,req)=>{
        const res={statusCode:200,headers:{},set(key,value){this.headers[key]=value;return this;},
            status(code){this.statusCode=code;return this;},json(value){this.body=value;return this;}};
        await route.handlers.at(-1)(req,res);
        assert.equal(res.headers['Cache-Control'],'no-store');
        assert.equal(res.body.supported,false);assert.equal(res.body.mode,'single');
        assert.doesNotMatch(JSON.stringify(res.body),/fixture|synthetic|accountKey|channelKeys|sessionId/);
        return res.body;
    };
    assert.equal((await invoke(routes[0],{body:{supported:true,globalExclusivityVerified:true}})).reason,'provider_verification_required');
    const channels=[{sourceId:1,itemId:'1'},{sourceId:1,itemId:'2'}];
    const viewer={user:{id:7},authSession:{sid:'login',authEpoch:3}};
    const check=async(body,request=viewer)=>(await invoke(routes[1],{...request,body})).reason;
    assert.equal(await check({channels},{user:{id:7}}),'viewer_identity_unconfirmed');
    assert.equal(lookups,0);
    assert.equal(await check({channels:[{sourceId:1,itemId:'https://fixture.invalid'},channels[1]]}),'channel_pair_unavailable');
    assert.equal(lookups,0);
    assert.equal(await check({channels,supported:true,globalExclusivityVerified:true,sessionId:'forged'}),'provider_verification_required');
    assert.equal(await check({channels:[channels[0],{sourceId:2,itemId:'2'}]}),'channel_pair_unavailable');
    assert.equal(await check({channels:[channels[0],channels[0]]}),'channel_pair_unavailable');
    hidden=true;assert.equal(await check({channels}),'channel_pair_unavailable');hidden=false;
    enabled=false;assert.equal(await check({channels}),'channel_pair_unavailable');enabled=true;
    revoked=true;assert.equal(await check({channels}),'viewer_identity_unconfirmed');
    const index=fs.readFileSync(path.join(root,'server/index.js'),'utf8');
    assert.ok(index.indexOf("app.use('/api', auth.requireSameOrigin)")<index.indexOf("app.use('/api/burstsync', require('./routes/burstSyncStatus'))"));
    assert.doesNotMatch(index,/burstSyncLocal|BurstSyncAdmission/);
});
