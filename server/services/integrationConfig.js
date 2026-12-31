'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const fields={
 opensubtitles:{apiKey:'OPENSUBTITLES_API_KEY',secret:'OPENSUBTITLES_TOKEN_KEY'},
 trakt:{clientId:'TRAKT_CLIENT_ID',clientSecret:'TRAKT_CLIENT_SECRET',secret:'TRAKT_TOKEN_KEY'}
};
function createConfig(provider,{directory=process.env.NODECAST_DATA_DIR||path.join(__dirname,'../../data'),env=process.env}={}){
 const names=fields[provider],keys=Object.keys(names).filter(k=>k!=='secret');
 const filename=path.join(directory,provider+'-config-private.json');
 const read=()=>{try{return JSON.parse(fs.readFileSync(filename,'utf8'));}catch(e){if(e.code==='ENOENT')return {};throw e;}};
 function get(){const saved=read();return Object.fromEntries(Object.entries(names).map(([k,n])=>[k,env[n]||saved[k]||'']));}
 function save(input){
  const previous=read(), next={...previous};
  for(const k of keys){
   if(typeof input?.[k]!=='string'||!input[k].trim()||input[k].length>512||!/^[A-Za-z0-9._~-]+$/.test(input[k].trim()))throw Object.assign(Error('Invalid application credentials'),{status:400});
   if(env[names[k]]&&env[names[k]]!==input[k].trim())throw Object.assign(Error('Application credentials are managed by the server environment'),{status:409});
   if(!env[names[k]])next[k]=input[k].trim();
  }
  if(!env[names.secret]&&!next.secret)next.secret=crypto.randomBytes(48).toString('hex');
  if(env[names.secret]&&env[names.secret].length<32)throw Object.assign(Error('Server token encryption key must be at least 32 characters'),{status:503});
  fs.mkdirSync(directory,{recursive:true});const tmp=filename+'.'+crypto.randomUUID();
  try{fs.writeFileSync(tmp,JSON.stringify(next),{mode:0o600,flag:'wx'});fs.renameSync(tmp,filename);}finally{try{fs.unlinkSync(tmp);}catch{}}
 }
 return {get,save};
}
module.exports={createConfig};
