'use strict';

const express=require('express');
const {rateLimit}=require('express-rate-limit');
const {BurstSyncLocalMedia}=require('../services/burstSyncLocalMedia');
const {BurstSyncAdmission}=require('../services/burstSyncAdmission');

/**
 * Authenticated route factory. The application supplies its existing
 * requireAuth and global same-origin middleware,
 * trusted provider admission and a server-side capture runner. No client can
 * register a session, submit provider URLs, evidence, account IDs or recover
 * an unconfirmed upstream connection.
 */
function createBurstSyncLocalRouter({media,requireAuth,principal=req=>req.user?.id,admission=null}={}){
    if(!(media instanceof BurstSyncLocalMedia)||typeof requireAuth!=='function'||typeof principal!=='function'||
        (admission!==null&&(!(admission instanceof BurstSyncAdmission)||admission.media!==media)))
        throw new Error('Authenticated local media dependencies required');
    const router=express.Router();
    router.use(requireAuth);
    router.use((req,res,next)=>{
        res.set({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
        if(req.user?.id==null)return res.status(401).end();
        // The real application authenticates a JWT, not an Express OIDC
        // session cookie. Bind to the verified JWT sid + security epoch.
        req.burstSyncPrincipal=admission?admission.viewerPrincipal(req.user.id,req.authSession?.sid,req.authSession?.authEpoch):principal(req);
        if(admission&&!Number.isSafeInteger(req.authSession?.authEpoch))return res.status(401).end();
        if(req.burstSyncPrincipal==null)return res.status(401).end();
        next();
    });
    const limit=rateLimit({windowMs:60000,limit:240,keyGenerator:req=>String(req.user.id),
        standardHeaders:'draft-7',legacyHeaders:false});
    const controls=fn=>async(req,res)=>{
        try{res.json(await fn(req));}
        catch(error){
            const code=error?.statusCode===404?404:error?.statusCode===400?400:
                ['invalid_playback_position','invalid_pause','invalid_layout'].includes(error?.code)?400:
                ['dual_not_ready','playback_stopped'].includes(error?.code)?409:503;
            res.status(code).json({error:code===404?'Local session unavailable':
                code===400?'Invalid local playback request':'Local playback unavailable'});
        }
    };
    if(admission){
        const admissionLimit=rateLimit({windowMs:60000,limit:4,keyGenerator:req=>String(req.user.id),standardHeaders:'draft-7',legacyHeaders:false});
        router.post('/admit',admissionLimit,controls(req=>admission.admit({owner:req.user.id,sessionId:req.authSession.sid,authEpoch:req.authSession.authEpoch,channels:req.body?.channels,requireDvrHandoff:req.body?.requireDvrHandoff===true})));
        router.get('/:id/admission-release',limit,controls(req=>admission.admissionRelease(req.burstSyncPrincipal,req.params.id)));
        router.post('/:id/save-preset',limit,controls(req=>admission.savePreset(req.user.id,req.burstSyncPrincipal,req.params.id)));
        router.post('/:id/apply-preset',limit,controls(req=>admission.applyPreset(req.user.id,req.burstSyncPrincipal,req.params.id)));
        router.post('/:id/record-clip',admissionLimit,controls(req=>media.record(req.burstSyncPrincipal,req.params.id,req.body?.tile,req.body?.durationMs)));
    }
    router.get('/:id/status',limit,controls(req=>media.status(req.burstSyncPrincipal,req.params.id)));
    router.get('/:id/:tile/:filename',(req,res)=>media.serve(res,{owner:req.burstSyncPrincipal,id:req.params.id,
        tile:req.params.tile,filename:req.params.filename}));
    router.post('/:id/start',limit,controls(req=>media.start(req.burstSyncPrincipal,req.params.id,req.body?.readyTiles)));
    router.post('/:id/position',limit,controls(req=>media.position(req.burstSyncPrincipal,req.params.id,
        req.body?.tile,req.body?.positionMs)));
    router.post('/:id/feedback',limit,controls(req=>media.feedback(req.burstSyncPrincipal,req.params.id,req.body?.observations)));
    router.post('/:id/control',limit,controls(req=>media.control(req.burstSyncPrincipal,req.params.id,req.body)));
    router.post('/:id/heartbeat',limit,controls(req=>media.heartbeat(req.burstSyncPrincipal,req.params.id)));
    router.post('/:id/stop',limit,controls(req=>media.stop(req.burstSyncPrincipal,req.params.id)));
    return router;
}
module.exports={createBurstSyncLocalRouter};
