'use strict';
const router=require('express').Router();
const {rateLimit}=require('express-rate-limit');
const {requireAuth,requireAdmin}=require('../auth');
const accounts=require('../services/traktAccounts').createAccounts();
router.use(requireAuth);
router.use(rateLimit({limit:30,windowMs:60000,keyGenerator:req=>String(req.user.id)}));
const handle=fn=>async(req,res)=>{try{res.json(await fn(req.user.id));}catch(e){res.status([409,429,503].includes(e.status)?e.status:502).json({error:'Trakt request unavailable'});}};
router.get('/',handle(accounts.status));
router.put('/configuration',requireAdmin,(req,res)=>{try{accounts.configure(req.body);res.json(accounts.status(req.user.id));}catch(e){res.status([400,409,503].includes(e.status)?e.status:500).json({error:[400,409,503].includes(e.status)?e.message:'Unable to save server configuration'});}});
router.post('/connect',async(req,res)=>{try{res.json(await accounts.begin(req.user.id));}catch(e){
 const messages={400:'Trakt rejected the application configuration. Check the client ID and device authorization setting.',401:'Trakt rejected the application credentials.',403:'Trakt refused device authorization. Enable device authentication in your Trakt API application.',409:'A Trakt request is already running. Try again.',429:'Trakt is rate limiting requests. Try again later.',503:'Trakt server application credentials are required.'};
 res.status([409,429,503].includes(e.status)?e.status:502).json({error:messages[e.status]||'Trakt could not generate a device code. Try again.'});
}});
router.post('/poll',handle(accounts.poll));
router.delete('/',handle(accounts.disconnect));
const sync=require('../services/traktSync').createSync(accounts);
router.put('/sync',async(req,res)=>{try{res.json(await accounts.setSync(req.user.id,req.body?.enabled));}catch{res.status(409).json({error:'Sync setting unavailable'});}});
router.post('/event',async(req,res)=>{try{res.json(await sync.send(req.user.id,req.body?.item,req.body?.action,req.body?.progress));}catch{res.json({synced:false});}});
router.get('/import',handle(sync.importWatched));
router.post('/import/match',async(req,res)=>{try{res.json(await sync.matchCatalogue(req.user.id,req.body?.items));}catch{res.status(400).json({error:'Catalogue import unavailable'});}});
module.exports=router;

