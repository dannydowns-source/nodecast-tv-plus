'use strict';
const { randomUUID } = require('node:crypto');
class RecordingScheduler {
    constructor(catalogue, launch, now = Date.now) {
        this.catalogue = catalogue;
        this.launch = launch;
        this.now = now;
        this.running = false;
        this.closed = false;
    }
    schedule(ownerId, input) {
        const {sourceId,itemId,title,startAt,endAt} = input;
        if (ownerId == null || !Number.isSafeInteger(Number(sourceId)) || Number(sourceId)<1 ||
            typeof itemId !== 'string' || !itemId || itemId.length>512 ||
            typeof title !== 'string' || !title.trim() || title.length>512 ||
            !Number.isSafeInteger(startAt) || !Number.isSafeInteger(endAt) ||
            startAt <= this.now() || endAt <= startAt || endAt-startAt>14400000)
            throw new Error('Invalid schedule');
        return this.catalogue.transaction(rows => {
            if (rows.some(r=>['scheduled','dispatching','dispatched'].includes(r.state) && r.startAt<endAt && r.endAt>startAt))
                throw new Error('Recording schedule conflict');
            const row={id:randomUUID(),ownerId,sourceId:Number(sourceId),itemId,title:title.trim(),
                startAt,endAt,createdAt:this.now(),state:'scheduled',sourceMode:'shared-dvr-schedule',protected:false,sizeBytes:0};
            rows.push(row);
            return {...row};
        });
    }
    cancel(ownerId,id) {
        return this.catalogue.transaction(rows=>{
            const row=rows.find(r=>r.id===id && r.ownerId===ownerId && r.state==='scheduled');
            if (!row) throw new Error('Schedule unavailable');
            row.state='cancelled';
            return {...row};
        });
    }
    async tick() {
        if (this.running || this.closed) return;
        this.running=true;
        try {
            const due=await this.catalogue.transaction(rows=>{
                const now=this.now();
                for(const r of rows) {
                    if(r.state==='dispatching') {r.state='interrupted';r.statusReason='restart';}
                    if(r.state==='scheduled' && r.endAt<=now) {r.state='missed';r.statusReason=r.statusReason||'window-ended';}
                }
                const row=rows.filter(r=>r.state==='scheduled' && r.startAt<=now).sort((a,b)=>a.startAt-b.startAt)[0];
                if(!row) return null;
                row.state='dispatching';
                return {...row};
            });
            if(!due) return;
            let result;
            try {
                if(this.closed) throw new Error('Shutdown');
                const remaining=Math.floor((due.endAt-this.now())/1000);
                if(remaining<1)result={retry:'window-ended'};
                else result=await this.launch(due,Math.min(14400,remaining));
            } catch {}
            await this.catalogue.transaction(rows=>{
                const row=rows.find(r=>r.id===due.id);
                if(row?.state==='dispatching') {
                    if(result?.id){
                        row.state='dispatched';row.recordingId=result.id;
                        row.startedAt=this.now();delete row.statusReason;
                    }else if(['waiting-for-channel','recorder-busy','window-ended'].includes(result?.retry)){
                        row.state=row.endAt<=this.now()?'missed':'scheduled';
                        row.statusReason=result.retry;
                    }else{
                        row.state='failed';row.statusReason='recording-unavailable';
                    }
                }
            });
        } finally { this.running=false; }
    }
    start() {
        if(this.timer) return;
        this.closed=false;
        const tick=()=>this.tick().catch(()=>{});
        this.timer=setInterval(tick,5000);
        this.timer.unref?.();
        tick();
    }
    stop() { this.closed=true; clearInterval(this.timer); this.timer=null; }
}
module.exports={RecordingScheduler};

