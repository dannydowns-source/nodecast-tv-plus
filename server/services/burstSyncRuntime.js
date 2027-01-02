'use strict';
const path=require('node:path');
const {BurstSyncAdmission}=require('./burstSyncAdmission');
const {createBurstSyncApplicationBindings}=require('./burstSyncApplicationBindings');
const {createTsProbe}=require('./burstSyncStore');
const {createBurstSyncLocalRouter}=require('../routes/burstSyncLocal');

// Production composition. There is intentionally no provider registry entry
// at present. Only a reviewed server implementation may supply an adapter;
// never take one from settings, environment, provider metadata or HTTP input.
// Without the managed approved binary pair, even a supplied adapter is denied.
function createBurstSyncRuntime({database,getContentDb,secret,recordings,requireAuth,
    guard,trustedProviderFor=()=>null}={}){
    if(!path.isAbsolute(database?.dataDir||'')||typeof requireAuth!=='function'||
        typeof recordings?.burstSyncRecordingDependencies!=='function'||
        typeof recordings?.prepareBurstSyncHandoff!=='function'||typeof trustedProviderFor!=='function')
        throw new Error('Trusted BurstSync runtime dependencies required');
    const bindings=createBurstSyncApplicationBindings({database,getContentDb,secret});
    const recording=recordings.burstSyncRecordingDependencies();
    const admission=new BurstSyncAdmission({
        root:path.join(database.dataDir,'burstsync'),secret,...bindings,
        ...(guard?{guard}:{}),
        recording,probe:recording?createTsProbe(recording.ffprobe):async()=>false,
        providerFor:recording?trustedProviderFor:()=>null,
        prepareHandoff:request=>recordings.prepareBurstSyncHandoff(request)
    });
    const router=createBurstSyncLocalRouter({media:admission.media,admission,requireAuth});
    let initialization=null;
    return Object.freeze({
        router,
        initialize(){
            if(!initialization)initialization=admission.initialize();
            return initialization;
        },
        preflight:request=>admission.preflight(request),
        status(){
            // Only coarse recovery/readiness state, never session IDs,
            // provider identity, URLs or journal receipts.
            const {state}=admission.status();
            return {supported:false,mode:'single',
                state:state==='recovery_required'?state:'unavailable',
                reason:state==='recovery_required'?'provider_recovery_required':'provider_verification_required'};
        },
        async shutdown(){
            if(!initialization)return true;
            await initialization;
            return admission.shutdown();
        }
    });
}
module.exports={createBurstSyncRuntime};
