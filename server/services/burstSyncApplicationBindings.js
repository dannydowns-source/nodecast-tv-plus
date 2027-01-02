'use strict';
const {createHmac}=require('node:crypto');
const {identifyResolvedPair}=require('./burstSyncAccountIdentity');
const {discovery:sharedDiscovery}=require('./burstSyncDiscovery');
const catchup=require('../../public/js/components/CatchupPolicy');

// Adapter to the existing NodeCast database/auth interfaces. No network I/O,
// no provider registration and no application route mounting in this module.
function createBurstSyncApplicationBindings({database,getContentDb,secret,discovery=sharedDiscovery}={}){
    if(!database?.sources?.getById||!database?.users?.getById||
        !database?.userSecurity?.isSessionCurrent||!database?.sourceConnectionRevision||
        typeof getContentDb!=='function'||!secret||Buffer.byteLength(secret)<32)
        throw new Error('Trusted application database required');
    function validSource(source){
        return !!source&&source.type==='xtream'&&(source.enabled===true||source.enabled===1)&&
            source.contentVisibility?.live!==false&&
            source.catalogueBaseline?.connectionRevision===database.sourceConnectionRevision(source);
    }
    const principal=({owner,sessionId,authEpoch})=>createHmac('sha256',secret).update(JSON.stringify(['capabilityiq-viewer-v1',String(owner),sessionId,authEpoch])).digest('hex');
    const current=async request=>typeof request.sessionId==='string'&&!!request.sessionId&&Number.isSafeInteger(request.authEpoch)&&request.authEpoch>=0&&await bindings.isViewerCurrent(request);
    const bindings={
        async isViewerCurrent({owner,sessionId,authEpoch}){
            const user=await database.users.getById(owner);
            return !!user&&String(user.id)===String(owner)&&database.userSecurity.isSessionCurrent(user,{sid:sessionId,authEpoch})===true;
        },
        async resolveChannel(sourceId,itemId){
            if(!Number.isSafeInteger(sourceId)||sourceId<1||typeof itemId!=='string'||!/^\d{1,128}$/.test(itemId))return null;
            const source=await database.sources.getById(sourceId);
            if(!validSource(source)||Number(source.id)!==sourceId)return null;
            const revision=database.sourceConnectionRevision(source);
            // Conservative visibility check: don't authorize hidden items,
            // hidden categories, ambiguous rows or stale catalogue imports.
            const rows=getContentDb().prepare(`
                SELECT p.id,p.item_id,p.name,p.data FROM playlist_items p
                WHERE p.source_id=? AND p.type='live' AND p.item_id=? AND p.is_hidden=0
                  AND NOT EXISTS (SELECT 1 FROM categories c WHERE c.source_id=p.source_id
                    AND c.type='live' AND c.category_id=p.category_id AND c.is_hidden=1)
                LIMIT 2
            `).all(sourceId,itemId);
            if(rows.length!==1||String(rows[0].item_id)!==itemId||typeof rows[0].id!=='string')return null;
            const latest=await database.sources.getById(sourceId);
            if(!validSource(latest)||database.sourceConnectionRevision(latest)!==revision)return null;
            // Changing credentials/URL invalidates the channel key even if
            // canonical account grouping correctly stays the same.
            const key=createHmac('sha256',secret).update(JSON.stringify(['burstsync-live-v1',sourceId,rows[0].id,itemId,revision])).digest('hex');
            let data={};
            try{if(typeof rows[0].data==='string'&&rows[0].data.length<=262144)data=JSON.parse(rows[0].data)||{};}catch{}
            // Only import the already-stored archive flags, never URLs or arbitrary metadata.
            const archive=catchup.capability({sourceType:'xtream',name:rows[0].name,
                tv_archive:data.tv_archive,tv_archive_duration:data.tv_archive_duration});
            return {sourceId,source:latest,channel:{item_id:itemId},key,archive};
        },
        async authorizePair({owner,resolved}){
            const user=await database.users.getById(owner);
            return !!user&&String(user.id)===String(owner)&&Array.isArray(resolved)&&resolved.length===2&&
                resolved.every(r=>r&&validSource(r.source));
        },
        async archiveObservation(request){
            if(!await current(request))return null;
            const resolved=await bindings.resolveChannel(request.sourceId,request.itemId);
            if(!resolved||database.sourceConnectionRevision(resolved.source)!==request.expectedRevision||!await current(request))return null;
            const viewer=principal(request),channelKey=resolved.key;
            // Trusted server callback only; never exposed as an HTTP sample submission.
            return sample=>discovery.observe(viewer,channelKey,sample);
        },
        // Local catalogue preflight only. Not a capability measurement or
        // reservation; do not stop DVR on the basis of this result.
        async preflight({owner,sessionId,authEpoch,channels}={}){
            const denied=reason=>({supported:false,mode:'single',state:'unavailable',reason});
            try{
                if(typeof sessionId!=='string'||!sessionId||!Number.isSafeInteger(authEpoch)||authEpoch<0||
                    !await bindings.isViewerCurrent({owner,sessionId,authEpoch}))
                    return denied('viewer_identity_unconfirmed');
                if(!Array.isArray(channels)||channels.length!==2||channels.some(c=>
                    !Number.isSafeInteger(c?.sourceId)||c.sourceId<1||typeof c.itemId!=='string'||!/^\d{1,128}$/.test(c.itemId)))
                    return denied('channel_pair_unavailable');
                const resolved=await Promise.all(channels.map(c=>bindings.resolveChannel(c.sourceId,c.itemId)));
                if(!await bindings.authorizePair({owner,resolved})||!identifyResolvedPair(resolved,secret).supported)
                    return denied('channel_pair_unavailable');
                if(!await bindings.isViewerCurrent({owner,sessionId,authEpoch}))
                    return denied('viewer_identity_unconfirmed');
                // A locally valid same-account pair does not establish exact
                // replay, account exclusivity, or confirmed provider release.
                return {...denied('provider_verification_required'),discovery:discovery.summarize(principal({owner,sessionId,authEpoch}),resolved)};
            }catch{return denied('preflight_unavailable');}
        }
    };
    return bindings;
}
module.exports={createBurstSyncApplicationBindings};
