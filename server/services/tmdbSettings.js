const fs=require('node:fs');
const path=require('node:path');
const file=()=>path.join(process.env.NODECAST_DATA_DIR||path.join(__dirname,'../../data'),'tmdb-private.json');
function read(){try{return JSON.parse(fs.readFileSync(file(),'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;return {enabled:!!process.env.TMDB_READ_TOKEN,token:''};}}
function token(){const s=read();return s.enabled?(s.token||process.env.TMDB_READ_TOKEN||''):'';}
function status(){const s=read();return {enabled:!!s.enabled,configured:!!(s.token||process.env.TMDB_READ_TOKEN)};}
function save({enabled,token:next,clear=false}){
 if(typeof enabled!=='boolean'||typeof clear!=='boolean'||(next!==undefined&&(typeof next!=='string'||next.length>4096||!/^[A-Za-z0-9._~-]*$/.test(next))))throw new Error('Invalid settings');
 const old=read(), value={enabled,token:clear?'':next||old.token||''};
 if(clear)value.enabled=false;
 fs.mkdirSync(path.dirname(file()),{recursive:true});
 const tmp=file()+'.'+require('node:crypto').randomUUID();
 try{fs.writeFileSync(tmp,JSON.stringify(value),{mode:0o600,flag:'wx'});fs.renameSync(tmp,file());}finally{try{fs.unlinkSync(tmp);}catch{}}
 return status();
}
async function test(candidate){const value=candidate||read().token||process.env.TMDB_READ_TOKEN;if(typeof value!=='string'||!value||value.length>4096||!/^[A-Za-z0-9._~-]+$/.test(value))return false;
 try{const r=await fetch('https://api.themoviedb.org/3/authentication',{headers:{Authorization:'Bearer '+value},redirect:'error',signal:AbortSignal.timeout(6000)});return r.ok&&(await r.json()).success===true;}catch{return false;}}
module.exports={token,status,save,test};
