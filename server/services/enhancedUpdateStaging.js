const {randomUUID,createHash}=require('node:crypto');
const fs=require('node:fs'),path=require('node:path');
const {download}=require('./enhancedUpdateDownload');
function createStaging({discover,stage=download,directory,platform=process.platform}){
 let job=null,controller=null;
 const manifest=directory&&path.join(directory,'staging.json');
 const fail=(status,message)=>Object.assign(new Error(message),{status});
 function persist(){if(!manifest)return;try{fs.mkdirSync(directory,{recursive:true});const tmp=manifest+'.'+randomUUID();fs.writeFileSync(tmp,JSON.stringify(job),{mode:0o600});fs.renameSync(tmp,manifest);}catch{}}
 function safeFile(file){return typeof file==='string'&&path.dirname(path.dirname(path.resolve(file)))===path.resolve(directory)&&/^update-[A-Za-z0-9]+$/.test(path.basename(path.dirname(file)))&&path.basename(file)==='NodeCastEnhanced-Setup.exe';}
 function cleanup(file){if(directory&&safeFile(file)){const folder=path.dirname(file);if(fs.existsSync(folder)&&!fs.lstatSync(folder).isSymbolicLink())fs.rmSync(folder,{recursive:true,force:true});}}
 if(manifest){try{if(fs.lstatSync(manifest).isSymbolicLink()||fs.statSync(manifest).size>16384)throw Error('Invalid manifest');const saved=JSON.parse(fs.readFileSync(manifest,'utf8'));if(saved&&/^[a-f0-9]{12}$/.test(saved.build)){
 job=saved;if(saved.state==='verified'&&safeFile(saved.file)&&!fs.lstatSync(path.dirname(saved.file)).isSymbolicLink()&&!fs.lstatSync(saved.file).isSymbolicLink()&&fs.statSync(saved.file).isFile()&&fs.statSync(saved.file).size<=150*1024*1024&&createHash('sha256').update(fs.readFileSync(saved.file)).digest('hex')===saved.sha256){}else{job.state='failed';if(saved.file)cleanup(saved.file);delete job.file;persist();}
 }}catch{if(job){job.state='failed';delete job.file;persist();}}}
 // Only remove abandoned directories created by the staging service.
 if(directory){try{for(const entry of fs.readdirSync(directory,{withFileTypes:true})){
  if(!entry.isDirectory()||!/^update-[A-Za-z0-9]+$/.test(entry.name))continue;
  const folder=path.join(directory,entry.name);
  if(job?.state==='verified'&&job.file&&path.dirname(job.file)===folder)continue;
  if(Date.now()-fs.statSync(folder).mtimeMs>86400000)fs.rmSync(folder,{recursive:true,force:true});
 }}catch{}}
 function authenticity(){return job?.state==='verified'&&require('./enhancedUpdateAuthenticity').verifyAuthenticity({build:job.build,sha256:job.sha256,signature:job.signature,publicKey:process.env.NODECAST_UPDATE_PUBLIC_KEY})?'verified':'unverified';}
 function status(){if(!job)return {state:'idle',executionEnabled:false};const {id,build,state,bytes,sha256}=job;return {id,build,state,bytes,sha256,authenticity:authenticity(),executionEnabled:false};}
 async function start({build,confirm}={}){
  if(platform!=='win32')throw fail(409,'Windows staging only');
  if(confirm!==true||typeof build!=='string'||!/^[a-f0-9]{12}$/.test(build))throw fail(400,'Explicit build confirmation required');
  if(job&&['checking','downloading','verified','cancelling'].includes(job.state))throw fail(409,'An update is already staged or in progress');
  const active=job={id:randomUUID(),build,state:'checking',bytes:0};const abort=controller=new AbortController();persist();
  try{
   const release=await discover();abort.signal.throwIfAborted();
   if(release?.stale||release?.state!=='update-available'||release?.updateAvailable!==true||release.build!==build)throw fail(409,'Selected update is not currently eligible');
   active.state='downloading';persist();
   void Promise.resolve().then(()=>stage(build,directory,{signal:abort.signal,onProgress:n=>{active.bytes=n;}})).then(result=>{if(abort.signal.aborted){cleanup(result.path);active.state='cancelled';}else{active.bytes=result.size;active.sha256=result.sha256;active.file=result.path;active.signature=result.signature;active.state='verified';}persist();}).catch(()=>{active.state=abort.signal.aborted?'cancelled':'failed';persist();});
   return status();
  }catch(e){active.state=abort.signal.aborted?'cancelled':'failed';persist();throw e;}
 }
 function cancel({id}={}){if(!job||job.id!==id)throw fail(409,'Unknown staging job');if(['checking','downloading'].includes(job.state)){job.state='cancelling';controller?.abort();}else if(job.state==='verified'){cleanup(job.file);delete job.file;job.state='cancelled';}persist();return status();}
 function confirmUpgrade({id,confirm}={}){if(!job||job.id!==id||job.state!=='verified'||confirm!==true)throw fail(409,'Verified staging and explicit confirmation required');throw fail(409,'Installer authenticity gate or execution policy blocks upgrade; execution disabled');}
 return {start,status,confirmUpgrade,cancel};
}
module.exports={createStaging};
