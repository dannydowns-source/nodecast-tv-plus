'use strict';
const MAX_AGE=15*60*1000,MAX_ENTRIES=2048;
const key=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const number=value=>typeof value==='number'&&Number.isFinite(value);

// Passive evidence from already-authorized ordinary archive playback. No
// probes or extra provider sockets. Conversion throughput is a local pipeline
// observation, not proof of provider throughput, absolute time or release.
function createDiscovery({clock=Date.now}={}){
    const samples=new Map();
    const index=(principal,channelKey)=>key(principal)&&key(channelKey)?principal+':'+channelKey:null;
    function prune(now){
        for(const [k,s] of samples)if(now<s.at||now-s.at>MAX_AGE)samples.delete(k);
    }
    return Object.freeze({
        observe(principal,channelKey,{mediaMs,elapsedMs}={}){
            const id=index(principal,channelKey),now=clock();
            if(!id||!Number.isSafeInteger(now)||now<0||!number(mediaMs)||mediaMs<12000||mediaMs>86400000||
                !number(elapsedMs)||elapsedMs<1||elapsedMs>86400000)return false;
            prune(now);
            const previous=samples.get(id);
            // Report a conservative minimum, never a best-case burst speed.
            const rate=Math.min(100,Math.floor(mediaMs/elapsedMs*100)/100);
            const count=Math.min(30,(previous?.count||0)+1);
            samples.delete(id);
            samples.set(id,{at:now,count,rate:Math.min(rate,previous?.rate??rate)});
            while(samples.size>MAX_ENTRIES)samples.delete(samples.keys().next().value);
            return true;
        },
        summarize(principal,channels){
            const now=clock();prune(now);
            return {mode:'passive',channels:channels.map(c=>{
                const s=samples.get(index(principal,c.key));
                return {archive:c.archive.kind,advertisedDays:c.archive.days,
                    localReplay:s?{state:'observed',samples:s.count,minimumConversionRate:s.rate}:{state:'not_observed'}};
            }),providerRelease:'unverified',absoluteTime:'unverified',sequentialMeasurement:'requires_verified_adapter'};
        }
    });
}
const discovery=createDiscovery();
module.exports={createDiscovery,discovery};
