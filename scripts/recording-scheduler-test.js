'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {RecordingCatalogue}=require('../server/services/recordingCatalogue');
const {RecordingScheduler}=require('../server/services/recordingScheduler');

async function main(){
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'recording-scheduler-'));
    try{
        const catalogue=new RecordingCatalogue(root);
        let now=100000,mode='waiting-for-channel',calls=[];
        const scheduler=new RecordingScheduler(catalogue,async(row,seconds)=>{
            calls.push({row,seconds});
            return mode==='start'?{id:'saved-recording'}:{retry:mode};
        },()=>now);
        const request=(startAt,endAt)=>({sourceId:44,itemId:'channel-a',title:'Programme',startAt,endAt});
        const row=await scheduler.schedule('owner',request(now+10000,now+70000));
        await assert.rejects(scheduler.schedule('other',request(now+20000,now+80000)),/conflict/);
        assert.throws(()=>scheduler.schedule('owner',request(now+10000,now+15000000)),/Invalid/);
        await assert.rejects(scheduler.cancel('other',row.id),/unavailable/);
        await scheduler.tick();assert.equal(calls.length,0);
        now+=10000;await scheduler.tick();
        let state=(await catalogue.read()).find(r=>r.id===row.id);
        assert.equal(state.state,'scheduled');assert.equal(state.statusReason,'waiting-for-channel');
        mode='recorder-busy';now+=5000;await scheduler.tick();
        state=(await catalogue.read()).find(r=>r.id===row.id);
        assert.equal(state.statusReason,'recorder-busy');
        mode='start';now+=10000;await Promise.all([scheduler.tick(),scheduler.tick()]);
        state=(await catalogue.read()).find(r=>r.id===row.id);
        assert.equal(state.state,'dispatched');assert.equal(state.recordingId,'saved-recording');
        assert.equal(calls.at(-1).seconds,45);assert.equal(state.startedAt,now);
        const count=calls.length;await scheduler.tick();assert.equal(calls.length,count);
        await assert.rejects(scheduler.schedule('owner',request(now+1000,now+10000)),/conflict/);
        now=180000;
        const missed=await scheduler.schedule('owner',request(now+1000,now+5000));
        now+=1000;mode='waiting-for-channel';await scheduler.tick();
        now+=5000;await scheduler.tick();
        state=(await catalogue.read()).find(r=>r.id===missed.id);
        assert.equal(state.state,'missed');assert.equal(state.statusReason,'waiting-for-channel');
        const cancelled=await scheduler.schedule('owner',request(now+1000,now+5000));
        await scheduler.cancel('owner',cancelled.id);
        assert.equal((await catalogue.read()).find(r=>r.id===cancelled.id).state,'cancelled');
        const restart=await scheduler.schedule('owner',request(now+6000,now+9000));
        await catalogue.transaction(rows=>{rows.find(r=>r.id===restart.id).state='dispatching';});
        await scheduler.tick();
        assert.equal((await catalogue.read()).find(r=>r.id===restart.id).state,'interrupted');
        console.log('Recording scheduler: future-only, overlap, ownership, wait, retry, late start, expiry, cancel and restart passed');
    }finally{await fs.rm(root,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
