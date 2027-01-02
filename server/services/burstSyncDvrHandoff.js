'use strict';
const {createHash}=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');

// The verified JWT session identity is supplied by the authenticated route,
// not a body field. Legacy callers can continue ordinary DVR without it.
function dvrViewerBinding(sessionId,authEpoch){
    if(typeof sessionId!=='string'||!sessionId||sessionId.length>512||
        !Number.isSafeInteger(authEpoch)||authEpoch<0)return null;
    return createHash('sha256').update(JSON.stringify(['dvr-viewer-v1',sessionId,authEpoch])).digest('hex');
}

// Internal composition seam. Never accept leases, child handles, or proof
// from the browser. Only the exact primary DVR viewer can offer this plan.
function prepareDvrHandoff({owner,sessionId,authEpoch,pair,captures,pending,
    getTokens,sourceRevision,acquireWriter,stopCapture,guard,now=Date.now,
    viewerLeaseMs,isClosing=()=>false}={}){
    const binding=dvrViewerBinding(sessionId,authEpoch),primary=pair?.resolved?.[0];
    if(!binding||owner==null||!primary?.source||!primary?.channel||
        typeof acquireWriter!=='function'||!Number.isSafeInteger(viewerLeaseMs)||viewerLeaseMs<1||
        isClosing()||captures.size!==1||pending.size!==0)return null;
    const capture=[...captures.values()][0],child=capture?.child;
    if(!child||capture.sourceId!==primary.sourceId||capture.sourceType!==primary.source.type||
        capture.itemId!==String(primary.channel.item_id)||
        capture.connectionRevision!==sourceRevision(primary.source))return null;
    const [entry]=capture.viewers;
    if(!entry)return null;
    const [leaseId,lease]=entry;
    const current=()=>!isClosing()&&captures.size===1&&pending.size===0&&
        captures.get(capture.key)===capture&&capture.child===child&&!capture.stopping&&
        !capture.processEnded&&capture.state==='live'&&capture.viewers.size===1&&
        capture.viewers.get(leaseId)===lease&&lease.viewerId===String(owner)&&
        lease.sessionBinding===binding&&lease.lastSeenAt>now()-viewerLeaseMs;
    if(!current())return null;
    const tokens=getTokens(child);
    if(!Array.isArray(tokens)||!tokens.length)return null;
    const exact=()=>{const currentTokens=getTokens(child);return Array.isArray(currentTokens)&&
        currentTokens.length===tokens.length&&tokens.every(t=>currentTokens.includes(t));};
    let releaseWriter;
    try{releaseWriter=acquireWriter();}catch{return null;}
    if(typeof releaseWriter!=='function')return null;
    let disposed=false,used=false;
    const dispose=()=>{if(!disposed){disposed=true;releaseWriter();}};
    if(!current()||!exact()){dispose();return null;}
    return {
        ordinaryTokens:[...tokens],
        validate:()=>!disposed&&!used&&current()&&exact(),
        async release(admissionToken){
            if(disposed||used||!current()||!guard.ownsHandoff(pair.accountKey,admissionToken))return false;
            used=true;
            // stopCapture marks stopping synchronously before its first await.
            // Temporary timeshift storage follows the existing handoff policy;
            // the shared recording writer is held throughout.
            await stopCapture(capture,'handoff');
            // Child close and checkpoint socket close are separate events.
            // Wait boundedly for real closure, never infer release from time.
            for(let n=0;n<100;n++){
                if(guard.handoffDrained(admissionToken))return true;
                await delay(50);
            }
            return false;
        },
        dispose
    };
}
module.exports={dvrViewerBinding,prepareDvrHandoff};
