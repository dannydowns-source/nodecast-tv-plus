'use strict';
const {createHmac}=require('node:crypto');

// Adapter to the existing NodeCast database/auth interfaces. No network I/O,
// no provider registration and no application route mounting in this module.
function createBurstSyncApplicationBindings({database,getContentDb,secret}={}){
    if(!database?.sources?.getById||!database?.users?.getById||
        !database?.userSecurity?.isSessionCurrent||!database?.sourceConnectionRevision||
        typeof getContentDb!=='function'||!secret||Buffer.byteLength(secret)<32)
        throw new Error('Trusted application database required');
    function validSource(source){
        return !!source&&source.type==='xtream'&&(source.enabled===true||source.enabled===1)&&
            source.contentVisibility?.live!==false&&
            source.catalogueBaseline?.connectionRevision===database.sourceConnectionRevision(source);
    }
    return {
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
                SELECT p.id,p.item_id FROM playlist_items p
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
            return {sourceId,source:latest,channel:{item_id:itemId},key};
        },
        async authorizePair({owner,resolved}){
            const user=await database.users.getById(owner);
            return !!user&&String(user.id)===String(owner)&&Array.isArray(resolved)&&resolved.length===2&&
                resolved.every(r=>r&&validSource(r.source));
        }
    };
}
module.exports={createBurstSyncApplicationBindings};
