'use strict';
const express=require('express');
const auth=require('../auth');
const {rateLimit}=require('express-rate-limit');

// Production discovery is deliberately read-only. No provider-specific adapter
// has yet proved global exclusivity, exact replay and release. Never use env
// flags, account metadata, client claims or this endpoint to enable admission.
const router=express.Router();
router.use(auth.requireAuth);
const limit=rateLimit({windowMs:60000,limit:60,keyGenerator:req=>String(req.user.id),
    standardHeaders:'draft-7',legacyHeaders:false});
router.get('/status',limit,(_req,res)=>res.set('Cache-Control','no-store').json({
    supported:false,mode:'single',state:'unavailable',reason:'provider_verification_required'
}));
module.exports=router;
