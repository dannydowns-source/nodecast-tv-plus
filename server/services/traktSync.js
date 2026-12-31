'use strict';
const tmdb=require('./tmdbMetadata');
function createSync(accounts,{lookup=tmdb.lookup,now=Date.now}={}){
 const sent=new Map(),busy=new Set();
 async function identity(item){
  if(!item||!['movie','episode'].includes(item.type)||typeof item.title!=='string'||!item.title.trim()||item.title.length>300)return null;
  const year=Number(item.year)||undefined;
  const show=await lookup(item.type==='movie'?'movie':'tv',item.title,year);
  if(!Number.isSafeInteger(show?.id)||show.id<=0)return null;
  if(item.type==='movie')return {movie:{ids:{tmdb:show.id}}};
  const season=Number(item.season),number=Number(item.episode);
  if(item.season==null||!Number.isInteger(season)||season<0||season>1000||!Number.isInteger(number)||number<1||number>10000)return null;
  return {show:{ids:{tmdb:show.id}},episode:{season,number}};
 }
 async function send(user,item,action,progress){
  if(!['start','pause','stop','watched'].includes(action)||!Number.isFinite(progress)||progress<0||progress>100)return {skipped:true};
  if(!accounts.status(user).syncEnabled)return {skipped:true};
  const media=await identity(item);if(!media)return {skipped:true};
  const key=JSON.stringify([user,media,action,action==='watched'?0:Math.floor(progress/5)]);
  const ttl=action==='watched'?86400000:30000;
  if(busy.has(key)||(sent.has(key)&&now()-sent.get(key)<ttl))return {skipped:true};
  if(busy.size>=100)return {skipped:true};
  busy.add(key);
  try{const token=await accounts.accessToken(user);if(!token||!accounts.status(user).syncEnabled)return {skipped:true};
   const api=accounts.client();
   if(action==='watched'){const body=media.movie?{movies:[media.movie]}:{shows:[{...media.show,seasons:[{number:media.episode.season,episodes:[{number:media.episode.number}]}]}]};await api.history(token,body);}
   else await api.scrobble(token,action,{...media,progress});
   sent.set(key,now());while(sent.size>2000)sent.delete(sent.keys().next().value);return {synced:true};
  }finally{busy.delete(key);}
 }
 return {identity,send};
}
module.exports={createSync};
