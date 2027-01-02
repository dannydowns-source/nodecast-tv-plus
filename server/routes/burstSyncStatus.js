'use strict';
const express=require('express');
const auth=require('../auth');
const {rateLimit}=require('express-rate-limit');
const {createBurstSyncApplicationBindings}=require('../services/burstSyncApplicationBindings');

// Production discovery is deliberately read-only. No provider-specific adapter
// has yet proved global exclusivity, exact replay and release. Never use env
// flags, account metadata, client claims or this endpoint to enable admission.
const router=express.Router();
router.use(auth.requireAuth);
const limit=rateLimit({windowMs:60000,limit:60,keyGenerator:req=>String(req.user.id),
    standardHeaders:'draft-7',legacyHeaders:false});
router.get('/status',limit,(req,res)=>{
    const state=req.app?.locals?.burstSyncStatus?.().state;
    const recovery=state==='recovery_required';
    return res.set('Cache-Control','no-store').json({
        supported:false,mode:'single',state:recovery?'recovery_required':'unavailable',
        reason:recovery?'provider_recovery_required':'provider_verification_required'
    });
});
// Read-only local-pair preflight: never open a provider connection, reserve
// admission, or release the player's DVR. Existing same-origin auth applies.
router.post('/preflight',limit,async(req,res)=>{
    res.set('Cache-Control','no-store');
    try{
        const bindings=createBurstSyncApplicationBindings({
            database:require('../db'),getContentDb:require('../db/sqlite').getDb,
            secret:require('../config/security').jwtSecret
        });
        const result=await bindings.preflight({owner:req.user.id,sessionId:req.authSession?.sid,
            authEpoch:req.authSession?.authEpoch,channels:req.body?.channels});
        const preview=req.app?.locals?.burstSyncPreflight;
        if(result.reason==='provider_verification_required'&&typeof preview==='function'){
            const candidate=await preview({owner:req.user.id,sessionId:req.authSession?.sid,
                authEpoch:req.authSession?.authEpoch,channels:req.body?.channels});
            if(candidate?.canAttempt===true)return res.json({...result,canAttempt:true});
        }
        return res.json(result);
    }catch{return res.status(503).json({supported:false,mode:'single',state:'unavailable',reason:'preflight_unavailable'});}
});
module.exports=router;
