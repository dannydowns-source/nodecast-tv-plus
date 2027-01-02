'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createBurstSyncApplicationBindings}=require('../server/services/burstSyncApplicationBindings');
test('application bindings reject revoked logins, stale imports, hidden/ambiguous channels and credential revisions',async()=>{
    let revoked=false,revision=1,baseline=1,visible=true,duplicate=false;
    const database={
        sources:{getById:async id=>({id,type:'xtream',enabled:true,contentVisibility:{live:true},
            connectionRevision:revision,catalogueBaseline:{connectionRevision:baseline}})},
        users:{getById:async id=>id===7?{id}:null},
        userSecurity:{isSessionCurrent:(_user,s)=>!revoked&&s.sid==='login'&&s.authEpoch===3},
        sourceConnectionRevision:s=>s.connectionRevision};
    const getContentDb=()=>({prepare(sql){
        assert.match(sql,/p\.is_hidden=0/);assert.match(sql,/c\.is_hidden=1/);
        return {all:(sourceId,itemId)=>visible?(duplicate?[{id:'one',item_id:itemId},{id:'two',item_id:itemId}]:
            [{id:sourceId+':live:'+itemId,item_id:itemId}]):[]};
    }});
    const bindings=createBurstSyncApplicationBindings({database,getContentDb,secret:'x'.repeat(32)});
    const identity={owner:7,sessionId:'login',authEpoch:3};
    assert.equal(await bindings.isViewerCurrent(identity),true);
    assert.equal(await bindings.isViewerCurrent({...identity,authEpoch:4}),false);
    revoked=true;assert.equal(await bindings.isViewerCurrent(identity),false);
    const a=await bindings.resolveChannel(1,'1'),b=await bindings.resolveChannel(1,'2');
    assert.notEqual(a.key,b.key);
    assert.equal(await bindings.authorizePair({owner:7,resolved:[a,b]}),true);
    assert.equal(await bindings.authorizePair({owner:8,resolved:[a,b]}),false);
    visible=false;assert.equal(await bindings.resolveChannel(1,'1'),null);
    visible=true;duplicate=true;assert.equal(await bindings.resolveChannel(1,'1'),null);
    duplicate=false;revision=2;assert.equal(await bindings.resolveChannel(1,'1'),null);
    baseline=2;const c=await bindings.resolveChannel(1,'1');assert.notEqual(a.key,c.key);
    assert.equal(await bindings.resolveChannel(1,'https://example.org'),null);
});

test('CapabilityIQ passively discovers archive flags and isolated measured local replay without granting admission',async()=>{
    const {createDiscovery}=require('../server/services/burstSyncDiscovery');
    let now=Date.now(),revision=1,revoked=false;
    const discovery=createDiscovery({clock:()=>now});
    const database={sources:{getById:async id=>({id,type:'xtream',enabled:true,url:'https://fixture.invalid',
        username:'private-user',password:'private-password',catalogueBaseline:{connectionRevision:revision}})},
        users:{getById:async id=>({id})},userSecurity:{isSessionCurrent:(_user,s)=>!revoked&&s.authEpoch===3},
        sourceConnectionRevision:()=>revision};
    const bindings=createBurstSyncApplicationBindings({database,secret:'s'.repeat(32),discovery,
        getContentDb:()=>({prepare:()=>({all:(id,item)=>[{id:id+':'+item,item_id:item,name:'Fixture channel',
            data:JSON.stringify({tv_archive:item==='1'?1:0,tv_archive_duration:3,url:'private-url'})}]})})});
    const request={owner:7,sessionId:'login',authEpoch:3,channels:[{sourceId:1,itemId:'1'},{sourceId:1,itemId:'2'}]};
    const initial=await bindings.preflight(request);
    assert.equal(initial.supported,false);assert.equal(initial.discovery.channels[0].archive,'advertised');
    assert.equal(initial.discovery.channels[1].archive,'disabled');assert.equal(initial.discovery.providerRelease,'unverified');
    assert.equal(initial.discovery.absoluteTime,'unverified');
    const callback=await bindings.archiveObservation({...request,sourceId:1,itemId:'1',expectedRevision:1});
    assert.equal(typeof callback,'function');
    assert.equal(callback({mediaMs:11000,elapsedMs:1000}),false);
    assert.equal(callback({mediaMs:12000,elapsedMs:3000}),true);
    assert.equal(callback({mediaMs:12000,elapsedMs:6000}),true);
    const report=await bindings.preflight(request);
    assert.equal(report.supported,false);assert.equal(report.canAttempt,undefined);
    assert.deepEqual(report.discovery.channels[0].localReplay,{state:'observed',samples:2,minimumConversionRate:2});
    assert.equal(report.discovery.channels[1].localReplay.state,'not_observed');
    assert.doesNotMatch(JSON.stringify(report),/private|channelKey|accountKey|sessionId|fixture/i);
    assert.equal((await bindings.preflight({...request,sessionId:'other'})).discovery.channels[0].localReplay.state,'not_observed');
    revision=2;
    assert.equal(await bindings.archiveObservation({...request,sourceId:1,itemId:'1',expectedRevision:1}),null);
    assert.equal((await bindings.preflight(request)).discovery.channels[0].localReplay.state,'not_observed');
    revision=1;now+=16*60*1000;
    assert.equal((await bindings.preflight(request)).discovery.channels[0].localReplay.state,'not_observed');
    revoked=true;assert.equal(await bindings.archiveObservation({...request,sourceId:1,itemId:'1',expectedRevision:1}),null);
});
