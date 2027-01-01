/* Shared BurstSync media-element controls. Loaded only by the staged player. */
(function(root,factory){
    if(typeof module==='object'&&module.exports)module.exports=factory();
    else root.BurstSyncMediaControls=factory();
})(typeof globalThis!=='undefined'?globalThis:this,function(){
'use strict';
const MAX_RATE=1.20;
// A future UI adapter passes actual media elements. Mute both before changing
// focus, set pitch preservation before acceleration, and fail closed if an
// element cannot apply the requested properties. Never changes currentTime.
function applyPresentationPlan(plan,players){
    const list=plan?.tiles;
    if(!Array.isArray(list)||list.length!==2||new Set(list.map(t=>t.channelKey)).size!==2||
        list.filter(t=>t.muted===false).length!==1||
        list.some(t=>typeof t.muted!=='boolean'||!Number.isFinite(t.rate)||t.rate<1||t.rate>MAX_RATE||
            !players?.[t.channelKey])||players[list[0].channelKey]===players[list[1].channelKey])
        throw new Error('Invalid playback plan');
    const elements=list.map(t=>players[t.channelKey]);
    try{
        for(const el of elements){el.muted=true;if(el.muted!==true)throw new Error('Mute rejected');}
        for(const t of list){
            const el=players[t.channelKey];
            const pitch=['preservesPitch','webkitPreservesPitch','mozPreservesPitch'].find(p=>p in el);
            if(pitch)el[pitch]=true;
            const rate=t.rate>1&&(!pitch||el[pitch]!==true)?1:t.rate;
            el.playbackRate=rate;
            if(!Number.isFinite(el.playbackRate)||Math.abs(el.playbackRate-rate)>0.001)
                throw new Error('Playback rate rejected');
        }
        const focused=players[list.find(t=>!t.muted).channelKey];
        focused.muted=false;
        if(focused.muted!==false)throw new Error('Audio focus rejected');
        return true;
    }catch{
        for(const el of elements){try{el.muted=true;}catch{}try{el.playbackRate=1;}catch{}}
        return false;
    }
}

return {applyPresentationPlan};
});
