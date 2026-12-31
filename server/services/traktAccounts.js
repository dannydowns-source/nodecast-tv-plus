'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {createClient}=require('./traktClient');
const {createConfig,validTraktRedirect}=require('./integrationConfig');
function verificationUrl(value){
 if(!value)return 'https://auth.trakt.tv/activate';
 const u=new URL(value);
 if(u.protocol!=='https:'||!['auth.trakt.tv','trakt.tv','www.trakt.tv'].includes(u.hostname)||u.port||u.username||u.password||u.pathname!=='/activate'||u.search||u.hash)throw Error('Invalid verification URL');
 return u.href;
}
function createAccounts({directory=process.env.NODECAST_DATA_DIR||path.join(__dirname,'../../data'),secret,clientId,clientSecret,redirectUri,client,now=Date.now}={}){
 const config=createConfig('trakt',{directory});
 const credentials=()=>{const c=config.get();return {secret:secret??c.secret,clientId:clientId??c.clientId,clientSecret:clientSecret??c.clientSecret,redirectUri:redirectUri??c.redirectUri};};
 const configured=()=>{const c=credentials();return Boolean(c.secret?.length>=32&&c.clientId?.trim());};
 const pending=new Map(),locks=new Map(),reauthorize=new Set();let revision=0;
 const api=()=>client||createClient(credentials());
 const key=()=>crypto.createHash('sha256').update(credentials().secret).digest();
 const file=id=>path.join(directory,'trakt-'+crypto.createHash('sha256').update(String(id)).digest('hex')+'.json');
 function read(id){try{const v=JSON.parse(fs.readFileSync(file(id),'utf8'));const d=crypto.createDecipheriv('aes-256-gcm',key(),Buffer.from(v.iv,'base64'));d.setAAD(Buffer.from(String(id)));d.setAuthTag(Buffer.from(v.tag,'base64'));return JSON.parse(Buffer.concat([d.update(Buffer.from(v.data,'base64')),d.final()]));}catch(e){if(e.code==='ENOENT')return null;throw e;}}
 function save(id,t,enabled=read(id)?.enabled===true,auth=read(id)||{}){
  if(typeof t.access_token!=='string'||!t.access_token||typeof t.refresh_token!=='string'||!t.refresh_token||!Number.isFinite(t.expires_in)||t.expires_in<=0)throw Error('Invalid token response');
  const iv=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',key(),iv);c.setAAD(Buffer.from(String(id)));
  const data=Buffer.concat([c.update(JSON.stringify({access:t.access_token,refresh:t.refresh_token,expires:now()+t.expires_in*1000,enabled,mode:auth.mode,redirectUri:auth.redirectUri})),c.final()]);
  fs.mkdirSync(directory,{recursive:true});const tmp=file(id)+'.'+crypto.randomUUID();
  try{fs.writeFileSync(tmp,JSON.stringify({iv:iv.toString('base64'),tag:c.getAuthTag().toString('base64'),data:data.toString('base64')}),{mode:0o600,flag:'wx'});fs.renameSync(tmp,file(id));}finally{try{fs.unlinkSync(tmp);}catch{}}
 }
 async function exclusive(id,fn){id=String(id);if(locks.has(id))throw Object.assign(Error('Request already running'),{status:409});locks.set(id,true);try{return await fn(id);}finally{locks.delete(id);}}
 function remove(id){try{fs.unlinkSync(file(id));}catch(e){if(e.code!=='ENOENT')throw e;}}
 function requireConfig(){if(!configured())throw Object.assign(Error('Trakt client ID and server encryption key required'),{status:503});}
 function publicAuthorization(p){
  if(!p||p.expires<=now())return undefined;
  const expiresIn=Math.ceil((p.expires-now())/1000);
  return p.mode==='pkce'?{mode:'pkce',authorizationUrl:p.authorizationUrl,expiresIn}:{mode:'device',userCode:p.userCode,verificationUrl:p.verificationUrl,expiresIn,interval:p.interval};
 }
 function validPending(p){return p&&p.expires>now()&&p.clientId===credentials().clientId&&p.revision===revision;}
 return {
 configure:input=>{config.save(input);revision++;pending.clear();},
 status:id=>{const p=pending.get(String(id)),ready=configured(),t=ready?read(id):null,c=credentials();return {configured:ready,pkceAvailable:ready&&validTraktRedirect(c.redirectUri),connected:!!t,syncEnabled:t?.enabled===true,reauthorizationRequired:reauthorize.has(String(id)),...(validPending(p)?{authorization:publicAuthorization(p)}:{})};},
 begin:(id,mode='device')=>exclusive(id,async id=>{
  requireConfig();for(const [k,v] of pending)if(!validPending(v))pending.delete(k);
  if(pending.size>=100&&!pending.has(id))throw Object.assign(Error('Too many pending connections'),{status:429});
  if(!['device','pkce'].includes(mode))throw Object.assign(Error('Invalid authorization mode'),{status:400});
  const c=credentials(),startedRevision=revision;
  if(mode==='pkce'){
   if(!validTraktRedirect(c.redirectUri))throw Object.assign(Error('PKCE requires a registered HTTPS callback ending in /api/trakt/callback'),{status:400});
   const verifier=crypto.randomBytes(32).toString('base64url'),state=crypto.randomBytes(32).toString('base64url');
   const challenge=crypto.createHash('sha256').update(verifier).digest('base64url');
   const p={mode,revision:startedRevision,clientId:c.clientId,verifier,state,redirectUri:c.redirectUri,expires:now()+600000,authorizationUrl:api().authorizeUrl({redirectUri:c.redirectUri,state,challenge})};
   pending.set(id,p);return publicAuthorization(p);
  }
  const d=await api().deviceCode();
  if(startedRevision!==revision)throw Object.assign(Error('Configuration changed'),{status:409});
  if(typeof d.device_code!=='string'||typeof d.user_code!=='string'||! /^[A-Za-z0-9-]{1,32}$/.test(d.user_code)||!d.device_code||!Number.isFinite(d.expires_in)||!Number.isFinite(d.interval)||d.expires_in<=0||d.interval<=0)throw Error('Invalid device response');
  const interval=Math.max(5,d.interval),p={mode,revision:startedRevision,clientId:c.clientId,code:d.device_code,userCode:d.user_code,verificationUrl:verificationUrl(d.verification_url),expires:now()+Math.min(d.expires_in,1800)*1000,next:now()+interval*1000,interval};
  pending.set(id,p);return publicAuthorization(p);
 }),
 complete:(id,{state,code,error}={})=>exclusive(id,async id=>{
  requireConfig();const p=pending.get(id);
  if(!validPending(p)||p.mode!=='pkce'){if(p&&p.expires<=now())pending.delete(id);throw Object.assign(Error('Authorization expired or missing'),{status:400});}
  if(typeof state!=='string'||! /^[A-Za-z0-9_-]{43}$/.test(state)||state.length!==p.state.length||!crypto.timingSafeEqual(Buffer.from(state),Buffer.from(p.state)))throw Object.assign(Error('Invalid authorization state'),{status:400});
  // Consume the verifier before exchanging; a callback cannot be replayed.
  pending.delete(id);
  if(error||typeof code!=='string'||!code||code.length>2048)throw Object.assign(Error('Authorization declined or invalid'),{status:400});
  const token=await api().exchange({code,verifier:p.verifier,redirectUri:p.redirectUri});
  if(p.revision!==revision)throw Object.assign(Error('Configuration changed'),{status:409});
  save(id,token,read(id)?.enabled===true,{mode:'pkce',redirectUri:p.redirectUri});reauthorize.delete(id);return {state:'connected'};
 }),
 poll:id=>exclusive(id,async id=>{
  requireConfig();const p=pending.get(id);
  if(!validPending(p)){pending.delete(id);return {state:read(id)?'connected':'expired'};}
  if(p.mode==='pkce'||now()<p.next)return {state:'pending'};
  p.next=now()+p.interval*1000;
  try{const token=await api().deviceToken(p.code);if(p.revision!==revision)throw Object.assign(Error('Configuration changed'),{status:409});save(id,token,read(id)?.enabled===true,{mode:'device'});reauthorize.delete(id);pending.delete(id);return {state:'connected'};}
  catch(e){
   if(e.oauthError==='authorization_pending'||(e.status===400&&!e.oauthError))return {state:'pending'};
   if(e.status===429||e.oauthError==='slow_down'){p.interval+=5;p.next=now()+p.interval*1000;return {state:'pending'};}
   if([404,409,410,418].includes(e.status)||['access_denied','expired_token'].includes(e.oauthError)){pending.delete(id);return {state:'expired'};}
   if([401,403].includes(e.status)||['invalid_client','invalid_grant','invalid_request','unauthorized_client'].includes(e.oauthError)){pending.delete(id);throw Object.assign(Error('Trakt rejected authorization; check your client ID and enabled device authentication, or use PKCE'),{status:400});}
   throw e;
  }
 }),
 setSync:(id,enabled)=>exclusive(id,async id=>{requireConfig();const t=read(id);if(!t||typeof enabled!=='boolean')throw Object.assign(Error('Invalid sync setting'),{status:409});save(id,{access_token:t.access,refresh_token:t.refresh,expires_in:Math.max(1,(t.expires-now())/1000)},enabled,t);return {syncEnabled:enabled};}),
 disconnect:id=>exclusive(id,async id=>{pending.delete(id);const t=configured()?read(id):null;if(t)try{await api().revoke(t.access,t);}catch(e){if(e.status!==401&&e.oauthError!=='invalid_grant')throw e;}remove(id);reauthorize.delete(id);return {connected:false};}),
 client:api,
 accessToken:id=>exclusive(id,async id=>{requireConfig();const t=read(id);if(!t)return null;if(t.expires>now()+60000)return t.access;try{save(id,await api().refresh(t.refresh,t),t.enabled,t);return read(id).access;}catch(e){if(e.oauthError==='invalid_grant'){remove(id);reauthorize.add(id);return null;}throw e;}})
 };
}
module.exports={createAccounts,verificationUrl};
