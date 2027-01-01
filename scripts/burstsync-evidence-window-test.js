'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {BurstSyncEvidenceWindow}=require('../server/services/burstSyncEvidenceWindow');
const A='a'.repeat(64),B='b'.repeat(64),base=1700000000000;
test('fresh evidence requires three distinct full 12-second samples per tile and charges all verified subcapture durations',()=>{
    const window=new BurstSyncEvidenceWindow([A,B]);
    for(const channelKey of [A,B])for(let i=0;i<9;i++){
        const startMs=base+i*4000;
        window.observe({channelKey,startMs,endMs:startMs+4000,at:startMs+12000,elapsedMs:1000});
    }
    const all=window.observations(base+60000);assert.equal(all.length,6);
    assert.ok(all.every(s=>s.mediaMs===12000&&s.elapsedMs===3000&&s.releaseConfirmed));
    assert.equal(window.observations(base+1000000),null);
});
test('gaps and overlaps never count as a complete new sample',()=>{
    const w=new BurstSyncEvidenceWindow([A,B]);
    for(const channelKey of [A,B])for(let i=0;i<9;i++){
        const startMs=base+i*8000;
        assert.equal(w.observe({channelKey,startMs,endMs:startMs+4000,at:startMs+12000,elapsedMs:1000}),false);
    }
    assert.equal(w.observations(base+90000),null);
});
