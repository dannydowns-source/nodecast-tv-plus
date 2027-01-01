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
