'use strict';
const router=require('express').Router(),{rateLimit}=require('express-rate-limit'),{requireAuth,requireAdmin}=require('../auth');
const accounts=require('../services/openSubtitlesAccounts').createAccounts(),service=require('../services/openSubtitlesService').createService(accounts);
router.use(requireAuth,rateLimit({limit:30,windowMs:60000,keyGenerator:req=>String(req.user.id)}));
const handle=fn=>async(req,res)=>{try{res.json(await fn(req.user.id,req.body||{}));}catch{res.status(400).json({error:'Subtitle service unavailable'});}};
router.get('/',handle(accounts.status));
router.put('/configuration',requireAdmin,(req,res)=>{try{accounts.configure(req.body);res.json(accounts.status(req.user.id));}catch(e){res.status([400,409,503].includes(e.status)?e.status:500).json({error:[400,409,503].includes(e.status)?e.message:'Unable to save server configuration'});}});
router.post('/login',async(req,res)=>{try{res.json(await accounts.login(req.user.id,req.body||{}));}catch(e){
 const messages={400:'Check your OpenSubtitles username, password and languages.',401:'OpenSubtitles rejected the credentials or API key. Check both.',403:'OpenSubtitles rejected the API key or account access.',429:'OpenSubtitles is rate limiting requests. Try again later.',503:'OpenSubtitles API key and server token encryption configuration required.'};
 // Provider authorization is not NodeCast session authorization.
 res.status(e.status===429?429:e.status===503?503:e.status===400?400:502).json({error:messages[e.status]||'OpenSubtitles login unavailable. Check the server connection and try again.'});
}});
router.put('/settings',handle((id,b)=>accounts.settings(id,b.languages)));
router.delete('/',handle(accounts.disconnect));
router.post('/search',handle(service.search));
router.post('/download',handle((id,b)=>service.download(id,b.fileId)));
module.exports=router;

