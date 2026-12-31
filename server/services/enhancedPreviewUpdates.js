// Enhanced preview discovery only. Never installs or executes downloaded code.
const REPO='dannydowns-source/nodecast-tv-plus';
function selectPreview(releases,currentBuild){
 if(!Array.isArray(releases))return null;
 const candidates=releases.filter(r=>r&&!r.draft&&r.prerelease===true&&/^enhanced-preview-[a-f0-9]{12}$/.test(r.tag_name)&&r.html_url==='https://github.com/'+REPO+'/releases/tag/'+r.tag_name&&Number.isFinite(Date.parse(r.published_at))).sort((a,b)=>Date.parse(b.published_at)-Date.parse(a.published_at));
 const latest=candidates[0];if(!latest)return null;
 const build=latest.tag_name.slice(-12);
 const current=typeof currentBuild==='string'&&/^[a-f0-9]{12}$/.test(currentBuild)?currentBuild:null;
 return {build,currentBuild:current,releaseUrl:latest.html_url,publishedAt:latest.published_at,updateAvailable:current===null?null:current===build?false:candidates.some(r=>r.tag_name==='enhanced-preview-'+current)?Date.parse(latest.published_at)>Date.parse(candidates.find(r=>r.tag_name==='enhanced-preview-'+current).published_at):null};
}
function createDiscovery({fetchImpl=globalThis.fetch,now=Date.now,cacheFile=null,readBuild=()=>{try{return JSON.parse(require('node:fs').readFileSync(require('node:path').join(__dirname,'../../public/enhanced-build.json'),'utf8')).build;}catch{return null;}}}={}){
 let cached=null,checked=0,attempt=-Infinity,pending=null,error=false;
 const fs=require('node:fs'),path=require('node:path');
 if(cacheFile){try{if(fs.statSync(cacheFile).size>2097152)throw Error('oversized');const saved=JSON.parse(fs.readFileSync(cacheFile,'utf8'));if(Number.isFinite(saved.checked)&&saved.checked<=now()&&now()-saved.checked<86400000){cached=selectPreview(saved.releases,readBuild());checked=saved.checked;}}catch{}}
 function persist(releases){if(!cacheFile)return;let tmp;try{fs.mkdirSync(path.dirname(cacheFile),{recursive:true});tmp=cacheFile+'.'+require('node:crypto').randomUUID()+'.tmp';fs.writeFileSync(tmp,JSON.stringify({checked,releases}),{mode:0o600,flag:'wx'});fs.renameSync(tmp,cacheFile);}catch{if(tmp)try{fs.unlinkSync(tmp);}catch{}}}
 async function check({force=false,enabled=true}={}){
  if(!enabled&&!force)return {state:'disabled',...cached,updateAvailable:null};
  if(pending)return pending;
  if((!force&&now()-checked<3600000&&cached)||now()-attempt<60000)return status();
  attempt=now();
  pending=(async()=>{try{
   const response=await fetchImpl('https://api.github.com/repos/'+REPO+'/releases?per_page=30',{redirect:'error',signal:AbortSignal.timeout(5000),headers:{Accept:'application/vnd.github+json','User-Agent':'NodeCast-Enhanced'}});
   if(!response.ok)throw Error('Release lookup failed');
   const reader=response.body.getReader();let size=0;const chunks=[];
   try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>2097152)throw Error('Response too large');chunks.push(Buffer.from(value));}}finally{await reader.cancel().catch(()=>{});}
   const releases=JSON.parse(Buffer.concat(chunks).toString('utf8'));const selected=selectPreview(releases,readBuild());
   if(!selected)throw Error('No validated previews');
   cached=selected;checked=now();error=false;persist(releases);
  }catch{error=true;}return status();})().finally(()=>{pending=null;});
  return pending;
 }
 function status(){return {...cached,state:error?'unavailable':!cached?'not-checked':cached.updateAvailable===true?'update-available':cached.updateAvailable===false?'up-to-date':'unknown-build',lastCheckedAt:cached?new Date(checked).toISOString():null,stale:error};}
 return {check,status};
}
module.exports={selectPreview,REPO,createDiscovery};
