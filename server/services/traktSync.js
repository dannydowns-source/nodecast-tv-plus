'use strict';
const tmdb=require('./tmdbMetadata');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
function createSync(accounts,{lookup=tmdb.lookup,now=Date.now,directory=process.env.NODECAST_DATA_DIR||path.join(__dirname,'../../data')}={}){
 const journal=path.join(directory,'trakt-event-journal.json');
 const sent=new Map(),busy=new Set();
 try{for(const [k,v] of JSON.parse(fs.readFileSync(journal,'utf8')).slice(-2000))if(typeof k==='string'&&Number.isFinite(v))sent.set(k,v);}catch{}
 function persist(){fs.mkdirSync(directory,{recursive:true});const tmp=journal+'.'+crypto.randomUUID();try{fs.writeFileSync(tmp,JSON.stringify([...sent]),{mode:0o600,flag:'wx'});fs.renameSync(tmp,journal);}finally{try{fs.unlinkSync(tmp);}catch{}}}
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
  if(!['start','pause','stop','watched','unwatched'].includes(action)||!Number.isFinite(progress)||progress<0||progress>100)return {skipped:true};
  if(!accounts.status(user).syncEnabled)return {skipped:true};
  const media=await identity(item);if(!media)return {skipped:true};
  const hash=a=>crypto.createHash('sha256').update(JSON.stringify([user,media,a,['watched','unwatched'].includes(a)?0:Math.floor(progress/5)])).digest('hex');
  const key=hash(action);
  const ttl=action==='watched'?86400000:30000;
  if(busy.has(key)||(sent.has(key)&&now()-sent.get(key)<ttl))return {skipped:true};
  if(busy.size>=100)return {skipped:true};
  busy.add(key);
  try{const token=await accounts.accessToken(user);if(!token||!accounts.status(user).syncEnabled)return {skipped:true};
   const api=accounts.client();
   if(['watched','unwatched'].includes(action)){const body=media.movie?{movies:[media.movie]}:{shows:[{...media.show,seasons:[{number:media.episode.season,episodes:[{number:media.episode.number}]}]}]};await (action==='watched'?api.history(token,body):api.removeHistory(token,body));sent.delete(hash(action==='watched'?'unwatched':'watched'));}
   else await api.scrobble(token,action,{...media,progress});
   sent.set(key,now());while(sent.size>2000)sent.delete(sent.keys().next().value);persist();return {synced:true};
  }finally{busy.delete(key);}
 }
 async function importWatched(user){
  if(!accounts.status(user).syncEnabled)return {movies:[],episodes:[]};
  const token=await accounts.accessToken(user);if(!token)return {movies:[],episodes:[]};
  const api=accounts.client(),[movies,shows]=await Promise.all([api.watchedMovies(token),api.watchedShows(token)]);
  return {movies:movies.slice(0,5000).map(x=>x.movie?.ids?.tmdb).filter(Number.isSafeInteger),episodes:shows.slice(0,1000).flatMap(x=>(x.seasons||[]).flatMap(s=>(s.episodes||[]).map(e=>({tmdb:x.show?.ids?.tmdb,season:s.number,episode:e.number})))).filter(x=>Number.isSafeInteger(x.tmdb)).slice(0,20000)};
 }
 async function matchCatalogue(user,items){
  if(!Array.isArray(items)||items.length>50)throw Error('Invalid catalogue batch');
  const watched=await importWatched(user),movies=new Set(watched.movies),episodes=new Set(watched.episodes.map(e=>[e.tmdb,e.season,e.episode].join(':')));
  const matches=[];
  for(let i=0;i<items.length;i++){const m=await identity(items[i]);if(m&&(m.movie?movies.has(m.movie.ids.tmdb):episodes.has([m.show.ids.tmdb,m.episode.season,m.episode.number].join(':'))))matches.push(i);}
  return {matches};
 }
 return {identity,send,importWatched,matchCatalogue};
}
module.exports={createSync};
