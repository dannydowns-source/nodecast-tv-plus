// Explicit staging only: no installer execution or user-supplied URLs.
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const {REPO}=require('./enhancedPreviewUpdates');
const NAME='NodeCastEnhanced-Setup.exe';
function checksum(text){
 const matches=String(text).split(/\r?\n/).map(line=>line.match(/^([a-fA-F0-9]{64}) [ *](?:assets\/windows\/)?NodeCastEnhanced-Setup\.exe$/)).filter(Boolean);
 if(matches.length!==1)throw Error('Missing or ambiguous installer checksum');
 return matches[0][1].toLowerCase();
}
async function download(build,directory,{fetchImpl=globalThis.fetch,onProgress=()=>{},signal,publicKey=process.env.NODECAST_UPDATE_PUBLIC_KEY}={}){
 if(!/^[a-f0-9]{12}$/.test(build))throw Error('Invalid build');
 const base='https://github.com/'+REPO+'/releases/download/enhanced-preview-'+build+'/';
 async function read(name,max,consume){
  let url=base+name;
  for(let i=0;i<4;i++){
   const response=await fetchImpl(url,{redirect:'manual',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(120000)]):AbortSignal.timeout(120000)});
   if([301,302,303,307,308].includes(response.status)){
    const next=new URL(response.headers.get('location'),url);
    if(next.protocol!=='https:'||next.username||next.password||next.port||!['release-assets.githubusercontent.com','objects.githubusercontent.com'].includes(next.hostname))throw Error('Unexpected download redirect');
    await response.body?.cancel();url=next.href;continue;
   }
   if(!response.ok||!response.body)throw Error('Download unavailable');
   const reader=response.body.getReader();let size=0;
   try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>max)throw Error('Download exceeds limit');await consume(Buffer.from(value));}}finally{await reader.cancel().catch(()=>{});}
   return;
  }throw Error('Too many redirects');
 }
 const chunks=[];await read('SHA256SUMS.txt',65536,b=>chunks.push(b));const expected=checksum(Buffer.concat(chunks).toString('utf8'));
 let signature=null;
 if(publicKey){const parts=[];await read('installer-signature.txt',1024,b=>parts.push(b));signature=Buffer.concat(parts).toString('utf8').trim();if(!require('./enhancedUpdateAuthenticity').verifyAuthenticity({build,sha256:expected,signature,publicKey}))throw Error('Installer signature verification failed');}
 await fs.mkdir(directory,{recursive:true});const stage=await fs.mkdtemp(path.join(directory,'update-'));const target=path.join(stage,NAME);let handle;
 try{
  handle=await fs.open(target,'wx',0o600);const hash=crypto.createHash('sha256');let size=0;
  await read(NAME,150*1024*1024,async b=>{hash.update(b);size+=b.length;await handle.writeFile(b);onProgress(size);});
  await handle.close();handle=null;
  signal?.throwIfAborted();
  if(hash.digest('hex')!==expected||size<2)throw Error('Installer integrity check failed');
  return {path:target,sha256:expected,build,size,signature,authenticity:publicKey?'verified':'unverified'};
 }catch(e){await handle?.close().catch(()=>{});await fs.rm(stage,{recursive:true,force:true});throw e;}
}
module.exports={checksum,download};
