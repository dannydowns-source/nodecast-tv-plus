'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {createClient}=require('./traktClient');
const {createConfig}=require('./integrationConfig');
function createAccounts({directory=process.env.NODECAST_DATA_DIR||path.join(__dirname,'../../data'),secret,clientId,clientSecret,client,now=Date.now}={}){
 const config=createConfig('trakt',{directory});
 const credentials=()=>{const c=config.get();return {secret:secret??c.secret,clientId:clientId??c.clientId,clientSecret:clientSecret??c.clientSecret};};
 const configured=()=>{const c=credentials();return Boolean(c.secret?.length>=32&&c.clientId?.trim()&&c.clientSecret?.trim());};
 const pending=new Map(),locks=new Map();
 const api=()=>client||createClient(credentials());
 const key=()=>crypto.createHash('sha256').update(credentials().secret).digest();
 const file=id=>path.join(directory,'trakt-'+crypto.createHash('sha256').update(String(id)).digest('hex')+'.json');
 function read(id){try{const v=JSON.parse(fs.readFileSync(file(id),'utf8'));const d=crypto.createDecipheriv('aes-256-gcm',key(),Buffer.from(v.iv,'base64'));d.setAAD(Buffer.from(String(id)));d.setAuthTag(Buffer.from(v.tag,'base64'));return JSON.parse(Buffer.concat([d.update(Buffer.from(v.data,'base64')),d.final()]));}catch(e){if(e.code==='ENOENT')return null;throw e;}}
 function save(id,t,enabled=read(id)?.enabled===true){if(typeof t.access_token!=='string'||typeof t.refresh_token!=='string'||!Number.isFinite(t.expires_in)||t.expires_in<=0)throw Error('Invalid token response');const iv=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',key(),iv);c.setAAD(Buffer.from(String(id)));const data=Buffer.concat([c.update(JSON.stringify({access:t.access_token,refresh:t.refresh_token,expires:now()+t.expires_in*1000,enabled})),c.final()]);fs.mkdirSync(directory,{recursive:true});const tmp=file(id)+'.'+crypto.randomUUID();try{fs.writeFileSync(tmp,JSON.stringify({iv:iv.toString('base64'),tag:c.getAuthTag().toString('base64'),data:data.toString('base64')}),{mode:0o600,flag:'wx'});fs.renameSync(tmp,file(id));}finally{try{fs.unlinkSync(tmp);}catch{}}}
 async function exclusive(id,fn){id=String(id);if(locks.has(id))throw Object.assign(Error('Request already running'),{status:409});locks.set(id,true);try{return await fn(id);}finally{locks.delete(id);}}
 function requireConfig(){if(!configured())throw Object.assign(Error('Trakt not configured'),{status:503});}
 return {configure:config.save,status:id=>{const p=pending.get(String(id));return {configured:configured(),connected:configured()&&!!read(id),syncEnabled:configured()&&read(id)?.enabled===true,...(p&&p.expires>now()?{authorization:{userCode:p.userCode,expiresIn:Math.ceil((p.expires-now())/1000)}}:{})};},
 begin:id=>exclusive(id,async id=>{requireConfig();for(const [k,v] of pending)if(v.expires<=now())pending.delete(k);if(pending.size>=100&&!pending.has(id))throw Object.assign(Error('Too many pending connections'),{status:429});const d=await api().deviceCode();if(typeof d.device_code!=='string'||typeof d.user_code!=='string'||! /^[A-Za-z0-9-]{1,32}$/.test(d.user_code)||!d.device_code||!Number.isFinite(d.expires_in)||!Number.isFinite(d.interval)||d.expires_in<=0||d.interval<=0)throw Error('Invalid device response');const interval=Math.max(5,d.interval);pending.set(id,{code:d.device_code,userCode:d.user_code,expires:now()+Math.min(d.expires_in,1800)*1000,next:now()+interval*1000,interval});return {userCode:d.user_code,verificationUrl:'https://trakt.tv/activate',expiresIn:Math.min(d.expires_in,1800),interval};}),
 poll:id=>exclusive(id,async id=>{requireConfig();const p=pending.get(id);if(!p||p.expires<=now()){pending.delete(id);return {state:'expired'};}if(now()<p.next)return {state:'pending'};p.next=now()+p.interval*1000;try{save(id,await api().deviceToken(p.code));pending.delete(id);return {state:'connected'};}catch(e){if(e.status===400)return {state:'pending'};if(e.status===429){p.interval+=5;p.next=now()+p.interval*1000;return {state:'pending'};}if([404,409,410,418].includes(e.status)){pending.delete(id);return {state:'expired'};}throw e;}}),
 setSync:(id,enabled)=>exclusive(id,async id=>{requireConfig();const t=read(id);if(!t||typeof enabled!=='boolean')throw Object.assign(Error('Invalid sync setting'),{status:409});save(id,{access_token:t.access,refresh_token:t.refresh,expires_in:Math.max(1,(t.expires-now())/1000)},enabled);return {syncEnabled:enabled};}),
 disconnect:id=>exclusive(id,async id=>{pending.delete(id);const t=configured()?read(id):null;if(t)await api().revoke(t.access);try{fs.unlinkSync(file(id));}catch(e){if(e.code!=='ENOENT')throw e;}return {connected:false};}),
 client:api,
 accessToken:id=>exclusive(id,async id=>{requireConfig();const t=read(id);if(!t)return null;if(t.expires>now()+60000)return t.access;save(id,await api().refresh(t.refresh));return read(id).access;})};
}
module.exports={createAccounts};

