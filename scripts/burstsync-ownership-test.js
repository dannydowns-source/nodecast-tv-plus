'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ConnectionGuard } = require('../server/services/burstSyncCore');
const { createProviderAccountKey, identifyResolvedPair } = require('../server/services/burstSyncAccountIdentity');
const A='a'.repeat(64), B='b'.repeat(64), C='c'.repeat(64), secret='x'.repeat(32);
const source={id:1,type:'xtream',enabled:1,url:'https://provider.example:8443/base',username:'example-user',password:'old-secret'};

test('canonical account groups duplicate source rows and credential revisions without exposing secrets',()=>{
    const account=createProviderAccountKey(source,secret);
    assert.match(account,/^[a-f0-9]{64}$/);
    for(const alternate of [
        {...source,id:27,password:'new-secret',connectionRevision:5},
        {...source,url:'http://PROVIDER.EXAMPLE:9090/other'},
        {...source,url:'https://provider.example./'}
    ]) assert.equal(createProviderAccountKey(alternate,secret),account);
    assert.notEqual(createProviderAccountKey({...source,username:'other'},secret),account);
    assert.notEqual(createProviderAccountKey({...source,url:'https://alias.example'},secret),account);
    assert.notEqual(createProviderAccountKey(source,'y'.repeat(32)),account);
    assert.ok(!account.includes(source.username)&&!account.includes(source.password));
});
test('unknown or malformed identity cannot authorize BurstSync',()=>{
    for(const bad of [{...source,type:'m3u'},{...source,enabled:0},{...source,username:''},
        {...source,password:''},{...source,url:'https://user:pass@provider.example'},
        {...source,url:'https://provider.example/?username=other'},{...source,url:'file:///data'}])
        assert.equal(createProviderAccountKey(bad,secret),null);
    assert.equal(createProviderAccountKey(source,'weak'),null);
    const resolved=[{sourceId:1,source,key:A,channel:{item_id:"1"}},{sourceId:2,source:{...source,id:2},key:B,channel:{item_id:"2"}}];
    assert.deepEqual(identifyResolvedPair(resolved,secret),{supported:true,accountKey:createProviderAccountKey(source,secret),channelKeys:[A,B]});
    assert.equal(identifyResolvedPair([resolved[0],{...resolved[1],key:A}],secret).supported,false);
    assert.equal(identifyResolvedPair([resolved[0],{...resolved[1],channel:{item_id:"001"}}],secret).supported,false);
    assert.equal(identifyResolvedPair([resolved[0],{...resolved[1],source:{...source,id:2,username:'other'}}],secret).supported,false);
    assert.equal(identifyResolvedPair([resolved[0],{...resolved[1],source:{...source,id:2,contentVisibility:{live:false}}}],secret).supported,false);
    assert.equal(identifyResolvedPair([resolved[0],{...resolved[1],source:{...source,id:99}}],secret).supported,false);
});
test('ordinary playback leases block exclusive ownership, including ambiguous aliases',async()=>{
    const g=new ConnectionGuard();
    const live=g.beginOrdinary(), dvr=g.beginOrdinary();
    assert.deepEqual(g.ordinaryStatus(),{active:2,closing:0,quarantined:0});
    assert.throws(()=>g.reserveSession(A),{code:'connection_busy'});
    await assert.rejects(g.run(B,{capture:()=>assert.fail(),confirmClosed:()=>true}),{code:'connection_busy'});
    assert.equal(await g.finishOrdinary(live,()=>true),true);
    assert.throws(()=>g.reserveSession(B),{code:'connection_busy'});
    assert.equal(await g.finishOrdinary(dvr,()=>true),true);
    const token=g.reserveSession(A);
    assert.throws(()=>g.beginOrdinary(),{code:'connection_busy'});
    await g.run(A,{sessionToken:token,capture:()=>42,confirmClosed:()=>true});
    assert.throws(()=>g.beginOrdinary(),{code:'connection_busy'});
    assert.ok(g.releaseSession(A,token));
    assert.ok(g.beginOrdinary());
});
test('uncertain ordinary closure prevents new exclusive capture until exact lease proof',async()=>{
    const g=new ConnectionGuard();
    const lease=g.beginOrdinary();
    let finish;
    const resolving=g.finishOrdinary(lease,()=>new Promise(r=>finish=r));
    assert.deepEqual(g.ordinaryStatus(),{active:0,closing:1,quarantined:0});
    assert.throws(()=>g.reserveSession(A),{code:'connection_busy'});
    assert.equal(await g.finishOrdinary(lease,()=>true),false);
    finish(false);assert.equal(await resolving,false);
    assert.deepEqual(g.ordinaryStatus(),{active:0,closing:0,quarantined:1});
    assert.equal(await g.finishOrdinary('not-the-lease',()=>true),false);
    assert.throws(()=>g.reserveSession(C),{code:'connection_busy'});
    assert.equal(await g.finishOrdinary(lease,()=>true),true);
    const token=g.reserveSession(C);
    assert.ok(g.releaseSession(C,token));
});
test('exclusive capture requires a reservation and aliases cannot reserve concurrently',async()=>{
    const g=new ConnectionGuard();
    let finish;
    await assert.rejects(g.run(A,{capture:()=>assert.fail(),confirmClosed:()=>true}),{code:'connection_busy'});
    const token=g.reserveSession(A);
    assert.throws(()=>g.reserveSession(B),{code:'connection_busy'});
    const pending=g.run(A,{sessionToken:token,capture:()=>new Promise(r=>finish=r),confirmClosed:()=>false});
    assert.throws(()=>g.beginOrdinary(),{code:'connection_busy'});
    finish(1);
    await assert.rejects(pending,{code:'release_unconfirmed'});
    assert.throws(()=>g.beginOrdinary(),{code:'connection_busy'});
    const slot=g.status(A);
    assert.equal(await g.recover(A,slot.operationId,()=>true),true);
    assert.ok(g.releaseSession(A,token));
    assert.ok(g.beginOrdinary());
});
