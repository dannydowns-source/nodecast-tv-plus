'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {createClient}=require('./openSubtitlesClient');
const {createConfig}=require('./integrationConfig');
function createAccounts({directory=process.env.NODECAST_DATA_DIR||path.join(__dirname,'../../data'),secret,apiKey,client,now=Date.now}={}){
 const config=createConfig('opensubtitles',{directory});
 const credentials=()=>{const c=config.get();return {secret:secret??c.secret,apiKey:apiKey??c.apiKey};};
 const configured=()=>{const c=credentials();return Boolean(c.secret?.length>=32&&c.apiKey?.trim());};
 const api=()=>client||createClient({apiKey:credentials().apiKey});
 const file=id=>path.join(directory,'opensubtitles-'+crypto.createHash('sha256').update(String(id)).digest('hex')+'.json');
 const key=()=>crypto.createHash('sha256').update(credentials().secret).digest();
 function read(id){if(!configured())return null;try{const v=JSON.parse(fs.readFileSync(file(id),'utf8')),d=crypto.createDecipheriv('aes-256-gcm',key(),Buffer.from(v.iv,'base64'));d.setAAD(Buffer.from(String(id)));d.setAuthTag(Buffer.from(v.tag,'base64'));return JSON.parse(Buffer.concat([d.update(Buffer.from(v.data,'base64')),d.final()]));}catch(e){if(e.code==='ENOENT')return null;throw e;}}
 function save(id,value){const iv=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',key(),iv);c.setAAD(Buffer.from(String(id)));const data=Buffer.concat([c.update(JSON.stringify(value)),c.final()]);fs.mkdirSync(directory,{recursive:true});const tmp=file(id)+'.'+crypto.randomUUID();try{fs.writeFileSync(tmp,JSON.stringify({iv:iv.toString('base64'),tag:c.getAuthTag().toString('base64'),data:data.toString('base64')}),{mode:0o600,flag:'wx'});fs.renameSync(tmp,file(id));}finally{try{fs.unlinkSync(tmp);}catch{}}}
 function languages(v){if(typeof v!=='string'||!/^[a-z]{2,3}(,[a-z]{2,3}){0,9}$/.test(v))throw Error('Invalid languages');return v;}
 function status(id){const t=read(id);return {configured:configured(),connected:!!t?.token&&t.expires>now(),languages:t?.languages||'en',quota:t?.quota||null};}
 return {status,client:api,configure:config.save,login:async(id,{username,password,languages:lang='en'}={})=>{if(!configured())throw Object.assign(Error('OpenSubtitles API key and token encryption configuration required'),{status:503});if(typeof username!=='string'||typeof password!=='string'||!username||!password||username.length>256||password.length>1024)throw Object.assign(Error('Invalid account'),{status:400});languages(lang);const r=await api().login(username,password);if(typeof r.token!=='string'||!r.token)throw Error('Login failed');save(id,{token:r.token,expires:now()+23*3600000,languages:lang,quota:null});return status(id);},
 settings:(id,lang)=>{const t=read(id);if(!t)throw Error('Connect first');save(id,{...t,languages:languages(lang)});return status(id);},
 token:id=>{const t=read(id);return t&&t.expires>now()?t.token:null;},
 quota:(id,q)=>{const t=read(id);if(t)save(id,{...t,quota:{remaining:Number.isFinite(q.remaining)?q.remaining:null,requests:Number.isFinite(q.requests)?q.requests:null,resetTime:typeof q.reset_time==='string'?q.reset_time:null}});},
 disconnect:id=>{try{fs.unlinkSync(file(id));}catch(e){if(e.code!=='ENOENT')throw e;}return status(id);}
 };
}
module.exports={createAccounts};

