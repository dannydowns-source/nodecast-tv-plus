'use strict';
const {BurstSyncPlayback}=require('./burstSyncPlayback');

/** Monotonic single-flight server-owned scheduling loop. No HTTP caller may
 * choose its clock or request an upstream operation. Production still needs
 * integration with trusted admission, authenticated viewer leases and shutdown. */
class BurstSyncRunner {
    #playback;
    #clock;
    #interval;
    #running=false;
    #timer=null;
    #started=false;
    #inflight=null;
    constructor({playback,clock=Date.now,intervalMs=500}={}){
        if(!(playback instanceof BurstSyncPlayback)||typeof clock!=='function'||
            !Number.isSafeInteger(intervalMs)||intervalMs<100||intervalMs>5000)
            throw new Error('Invalid local playback runner');
        this.#playback=playback;this.#clock=clock;this.#interval=intervalMs;
    }
    get playback(){return this.#playback;}
    start(){
        if(this.#started)throw new Error('Playback runner already used');
        this.#started=true;this.#running=true;this.#schedule(0);
    }
    #schedule(delay){
        if(!this.#running)return;
        this.#timer=setTimeout(()=>{
            this.#timer=null;
            if(!this.#running)return;
            this.#inflight=this.#step();
        },delay);
        this.#timer.unref?.();
    }
    async #step(){
        try{
            const status=await this.#playback.tick(this.#clock());
            if(['stopped','closing'].includes(status.state))this.#running=false;
        }catch{
            this.#running=false;
            await this.#playback.stop().catch(()=>{});
        }finally{
            this.#inflight=null;
            this.#schedule(this.#interval);
        }
    }
    async stop(){
        this.#running=false;clearTimeout(this.#timer);this.#timer=null;
        // Signals cancellation directly before waiting for a possibly active
        // capture. The ownership guard retains uncertain release.
        const result=await this.#playback.stop();
        if(this.#inflight)await this.#inflight;
        return result;
    }
}
module.exports={BurstSyncRunner};
