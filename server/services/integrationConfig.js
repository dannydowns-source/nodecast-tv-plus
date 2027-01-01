'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const fields={
 opensubtitles:{apiKey:'OPENSUBTITLES_API_KEY',secret:'OPENSUBTITLES_TOKEN_KEY'},
 trakt:{clientId:'TRAKT_CLIENT_ID',clientSecret:'TRAKT_CLIENT_SECRET',redirectUri:'TRAKT_REDIRECT_URI',secret:'TRAKT_TOKEN_KEY'}
};
function validTraktRedirect(value){
 try{const u=new URL(value);return u.protocol==='https:'&&!u.username&&!u.password&&!u.search&&!u.hash&&u.pathname.endsWith('/api/trakt/callback')&&!['localhost','127.0.0.1','[::1]'].includes(u.hostname)&&!u.hostname.endsWith('.localhost');}catch{return false;}
}
function createConfig(provider,{directory=process.env.NODECAST_DATA_DIR||path.join(__dirname,'../../data'),env=process.env}={}){
 const names=fields[provider],keys=Object.keys(names).filter(k=>k!=='secret');
 const filename=path.join(directory,provider+'-config-private.json');
 const read=()=>{try{return JSON.parse(fs.readFileSync(filename,'utf8'));}catch(e){if(e.code==='ENOENT')return {};throw e;}};
 function get(){const saved=read();return Object.fromEntries(Object.entries(names).map(([k,n])=>[k,env[n]||saved[k]||'']));}
 function save(input){
  const previous=read(), next={...previous};
  for(const k of keys){
   const optional=provider==='trakt'&&['clientSecret','redirectUri'].includes(k);
   // Client ID-only updates must not erase existing legacy/PKCE settings.
   // An explicit empty string still supports deliberate removal via the API.
   if(optional&&!Object.prototype.hasOwnProperty.call(input||{},k))continue;
   const raw=input?.[k];
   if(typeof raw!=='string'||raw.length>512)throw Object.assign(Error('Invalid application credentials'),{status:400});
   const value=raw.trim();
   if(k==='redirectUri'){
    if(value&&!validTraktRedirect(value))throw Object.assign(Error('Use an HTTPS callback ending in /api/trakt/callback, without query or fragment'),{status:400});
   }else if((!optional||value)&&!/^[A-Za-z0-9._~-]+$/.test(value))throw Object.assign(Error('Invalid application credentials'),{status:400});
   if(env[names[k]]&&(!optional||value)&&env[names[k]]!==value)throw Object.assign(Error('Application credentials are managed by the server environment'),{status:409});
   if(!env[names[k]])next[k]=value;

  }
  if(!env[names.secret]&&!next.secret)next.secret=crypto.randomBytes(48).toString('hex');
  if(env[names.secret]&&env[names.secret].length<32)throw Object.assign(Error('Server token encryption key must be at least 32 characters'),{status:503});
  fs.mkdirSync(directory,{recursive:true});const tmp=filename+'.'+crypto.randomUUID();
  try{fs.writeFileSync(tmp,JSON.stringify(next),{mode:0o600,flag:'wx'});fs.renameSync(tmp,filename);}finally{try{fs.unlinkSync(tmp);}catch{}}
 }
 return {get,save};
}
module.exports={createConfig,validTraktRedirect};
