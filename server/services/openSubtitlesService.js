'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const tmdb=require('./tmdbMetadata');
function createService(accounts,{lookup=tmdb.lookup,directory=process.env.NODECAST_DATA_DIR||path.join(__dirname,'../../data'),now=Date.now,fetchImpl=fetch}={}){
 const offered=new Map(),busy=new Set();
 const cacheFile=(user,id)=>path.join(directory,'subtitle-cache',crypto.createHash('sha256').update(JSON.stringify([user,id])).digest('hex')+'.json');
 async function search(user,item){
  const token=accounts.token(user);if(!token)throw Error('Connect first');
  if(!item||!['movie','episode'].includes(item.type)||typeof item.title!=='string'||item.title.length>300)throw Error('Invalid title');
  const m=await lookup(item.type==='movie'?'movie':'tv',item.title,Number(item.year)||undefined);if(!Number.isSafeInteger(m?.id))return [];
  const query={tmdbId:m.id,languages:accounts.status(user).languages};
  if(item.type==='episode'){query.season=Number(item.season);query.episode=Number(item.episode);}
  const result=await accounts.client().search(query,token);
  const rows=(result.data||[]).slice(0,50).flatMap(x=>(x.attributes?.files||[]).slice(0,5).map(f=>({id:f.file_id,name:String(f.file_name||'').slice(0,200),language:x.attributes.language,downloads:x.attributes.download_count||0,hearingImpaired:!!x.attributes.hearing_impaired}))).filter(x=>Number.isSafeInteger(x.id)&&x.id>0);
  for(const r of rows)offered.set(JSON.stringify([user,r.id]),now()+600000);while(offered.size>2000)offered.delete(offered.keys().next().value);
  return rows.sort((a,b)=>b.downloads-a.downloads);
 }
 async function download(user,id){
  const token=accounts.token(user);if(!token||!Number.isSafeInteger(id)||!(offered.get(JSON.stringify([user,id]))>now()))throw Error('Search first');
  const file=cacheFile(user,id),key=JSON.stringify([user,id]);
  try{const v=JSON.parse(fs.readFileSync(file,'utf8'));if(typeof v.result?.text==='string')return {...v.result,cached:true};}catch{}
  if(busy.has(key)||busy.size>=20)throw Error('Download busy');busy.add(key);
  try{const r=await accounts.client().download(id,token);accounts.quota(user,r);
   const url=new URL(r.link);if(url.protocol!=='https:'||url.username||url.password||url.port||!(url.hostname==='opensubtitles.com'||url.hostname.endsWith('.opensubtitles.com')))throw Error('Unexpected subtitle host');
   const response=await fetchImpl(url.href,{redirect:'error',signal:AbortSignal.timeout(15000)});
   if(!response.ok||!response.body)throw Error('Subtitle download failed');
   const reader=response.body.getReader(),chunks=[];let size=0;
   try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>2*1024*1024)throw Error('Subtitle too large');chunks.push(Buffer.from(value));}}finally{await reader.cancel().catch(()=>{});}
   const text=Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/,'');
   if(text.includes('\0')||!/(?:\d{2}:)?\d{2}:\d{2}[,.]\d{3}\s+-->\s+(?:\d{2}:)?\d{2}:\d{2}[,.]\d{3}/.test(text))throw Error('Unsupported subtitle format');
   const result={text,fileName:String(r.file_name||'subtitle.srt').slice(0,200)};
   fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify({result}),{mode:0o600});
   const files=fs.readdirSync(path.dirname(file)).filter(x=>/^[a-f0-9]{64}\.json$/.test(x)).map(x=>({x,t:fs.statSync(path.join(path.dirname(file),x)).mtimeMs})).sort((a,b)=>b.t-a.t);for(const f of files.slice(500))fs.unlinkSync(path.join(path.dirname(file),f.x));
   return {...result,cached:false};
  }finally{busy.delete(key);}
 }
 return {search,download};
}
module.exports={createService};
