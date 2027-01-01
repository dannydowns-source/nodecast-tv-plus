'use strict';

const express=require('express');
const {rateLimit}=require('express-rate-limit');
const {BurstSyncLocalMedia}=require('../services/burstSyncLocalMedia');

/**
 * Staged route factory, NOT mounted by server/index.js. The future application
 * must supply its existing requireAuth and global same-origin middleware,
 * trusted provider admission and a server-side capture runner. No client can
 * register a session, submit provider URLs, evidence, account IDs or recover
 * an unconfirmed upstream connection.
 */
function createBurstSyncLocalRouter({media,requireAuth}={}){
    if(!(media instanceof BurstSyncLocalMedia)||typeof requireAuth!=='function')
        throw new Error('Authenticated local media dependencies required');
    const router=express.Router();
    router.use(requireAuth);
    router.use((req,res,next)=>{
        res.set({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
        if(req.user?.id==null)return res.status(401).end();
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
    router.get('/:id/status',limit,controls(req=>media.status(req.user.id,req.params.id)));
    router.get('/:id/:tile/:filename',(req,res)=>media.serve(res,{owner:req.user.id,id:req.params.id,
        tile:req.params.tile,filename:req.params.filename}));
    router.post('/:id/start',limit,controls(req=>media.start(req.user.id,req.params.id,req.body?.readyTiles)));
    router.post('/:id/position',limit,controls(req=>media.position(req.user.id,req.params.id,
        req.body?.tile,req.body?.positionMs)));
    router.post('/:id/control',limit,controls(req=>media.control(req.user.id,req.params.id,req.body)));
    router.post('/:id/stop',limit,controls(req=>media.stop(req.user.id,req.params.id)));
    return router;
}
module.exports={createBurstSyncLocalRouter};
