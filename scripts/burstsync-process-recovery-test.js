'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {spawn}=require('node:child_process'),{once}=require('node:events');
const {BurstSyncJournal}=require('../server/services/burstSyncJournal');
const {BurstSyncAdmission}=require('../server/services/burstSyncAdmission');
const {ConnectionGuard}=require('../server/services/burstSyncCore');
const A='a'.repeat(64),now=1700000000000;
function manager(root,guard){
    return new BurstSyncAdmission({root,guard,secret:'s'.repeat(32),clock:()=>now,
        resolveChannel:()=>null,authorizePair:()=>false,isViewerCurrent:()=>false,probe:()=>true});
}
test('real child process termination preserves exclusive journal and requires fresh exact recovery', {timeout:15000},async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'burstsync-process-'));
    const journal=new BurstSyncJournal(root);
    let child,m;
    t.after(async()=>{
        if(child&&child.exitCode===null&&child.signalCode===null){child.kill();await once(child,'close').catch(()=>{});}
        if(m)await m.shutdown();
        await fs.rm(root,{recursive:true,force:true});
    });
    const script="const {BurstSyncJournal}=require(process.argv[1]);(async()=>{await new BurstSyncJournal(process.argv[2]).create(process.argv[3],Number(process.argv[4]));process.stdout.write('READY\\n');setInterval(()=>{},1000);})().catch(e=>{console.error(e);process.exit(1)});";
    child=spawn(process.execPath,['-e',script,require.resolve('../server/services/burstSyncJournal'),root,A,String(now-1000)],
        {stdio:['ignore','pipe','pipe'],windowsHide:true});
    const output=await Promise.race([once(child.stdout,'data').then(([b])=>String(b)),once(child,'close').then(()=>null)]);
    assert.match(output,/READY/);
    const record=await journal.read();assert.equal(record.accountKey,A);
    await assert.rejects(journal.create(A,now),{code:'EEXIST'});
    const exited=once(child,'close');assert.equal(child.kill('SIGKILL'),true);await exited;
    assert.deepEqual(await journal.read(),record);
    const guard=new ConnectionGuard();m=manager(root,guard);
    assert.equal((await m.initialize()).state,'recovery_required');
    assert.throws(()=>guard.beginOrdinary(),{code:'connection_busy'});
    const proof={accountKey:A,journalId:record.journalId,released:true,globalExclusivityVerified:true,
        allOwnedTransportsClosed:true,activeConnections:0,checkedAtMs:now};
    assert.equal(await m.recoverCrash(()=>({...proof,activeConnections:1})),false);
    assert.equal(await m.recoverCrash(()=>({...proof,journalId:'wrong'})),false);
    assert.equal(await m.recoverCrash(()=>proof),true);
    assert.equal(await journal.read(),null);const token=guard.beginOrdinary();
    assert.equal(await guard.finishOrdinary(token,()=>true),true);
});
test('corrupt crash marker blocks recovery and ordinary operations without deleting evidence',async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'burstsync-corrupt-'));
    const file=path.join(root,'burstsync-active.json');await fs.writeFile(file,'incomplete');
    const guard=new ConnectionGuard(),m=manager(root,guard);
    t.after(async()=>{await m.shutdown();await fs.rm(root,{recursive:true,force:true});});
    assert.equal((await m.initialize()).state,'recovery_required');
    assert.throws(()=>guard.beginOrdinary(),{code:'connection_busy'});
    assert.equal(await m.recoverCrash(()=>assert.fail('must not inspect unknown account')),false);
    assert.equal(await fs.readFile(file,'utf8'),'incomplete');
});
