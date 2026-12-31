const {randomUUID}=require('node:crypto');
const {download}=require('./enhancedUpdateDownload');
function createStaging({discover,stage=download,directory,platform=process.platform}){
 let job=null;
 const fail=(status,message)=>Object.assign(new Error(message),{status});
 function status(){if(!job)return {state:'idle',executionEnabled:false};const {id,build,state,bytes,sha256}=job;return {id,build,state,bytes,sha256,executionEnabled:false};}
 async function start({build,confirm}={}){
  if(platform!=='win32')throw fail(409,'Windows staging only');
  if(confirm!==true||typeof build!=='string'||!/^[a-f0-9]{12}$/.test(build))throw fail(400,'Explicit build confirmation required');
  if(job&&['checking','downloading','verified'].includes(job.state))throw fail(409,'An update is already staged or in progress');
  const active=job={id:randomUUID(),build,state:'checking',bytes:0};
  try{
   const release=await discover();
   if(release?.stale||release?.state!=='update-available'||release?.updateAvailable!==true||release.build!==build)throw fail(409,'Selected update is not currently eligible');
   active.state='downloading';
   void Promise.resolve().then(()=>stage(build,directory,{onProgress:n=>{active.bytes=n;}})).then(result=>{active.bytes=result.size;active.sha256=result.sha256;active.state='verified';}).catch(()=>{active.state='failed';});
   return status();
  }catch(e){active.state='failed';throw e;}
 }
 function confirmUpgrade({id,confirm}={}){
  if(!job||job.id!==id||job.state!=='verified'||confirm!==true)throw fail(409,'Verified staging and explicit confirmation required');
  throw fail(409,'Installer authenticity verification is not configured; execution disabled');
 }
 return {start,status,confirmUpgrade};
}
module.exports={createStaging};
