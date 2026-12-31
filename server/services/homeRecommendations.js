'use strict';
const tmdb=require('./tmdbMetadata');
const normalize=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
function identity(x){const p=tmdb.titleParts(x.title);return x.type+':'+normalize(p.title)+':'+(x.year||p.year||'');}
async function recommend(history,candidates,{lookup=tmdb.lookup}={}){
 const genres=new Map(),actors=new Map(),seen=new Set(),seenIds=new Set();
 const add=(map,key,w)=>map.set(key,(map.get(key)||0)+w);
 const safe=async x=>{try{return await lookup(x.type==='movie'?'movie':'tv',x.title,x.year);}catch{return null;}};
 const valid=x=>x&&['movie','series'].includes(x.type)&&typeof x.title==='string'&&x.title.length<=300&&x.title.trim();
 const watched=history.filter(valid).slice(0,100);
 for(const x of watched)seen.add(identity(x));
 const unique=[...new Map(watched.map(x=>[identity(x),x])).values()].slice(0,8);
 for(const x of unique){const d=await safe(x);if(!d)continue;seenIds.add(x.type+':'+d.id);const w=x.completed?2:1;for(const g of d.genres||[])add(genres,g.id,w);for(const a of (d.credits?.cast||[]).slice(0,8))add(actors,a.id,w);}
 const scored=[],keys=new Set();
 for(const [index,x] of candidates.slice(0,24).entries()){if(!valid(x)||seen.has(identity(x))||keys.has(identity(x)))continue;const d=await safe(x),id=d?.id?x.type+':'+d.id:null;if(id&&(seenIds.has(id)||keys.has(id)))continue;keys.add(identity(x));if(id)keys.add(id);
 const genre=(d?.genres||[]).reduce((s,g)=>s+(genres.get(g.id)||0),0),cast=(d?.credits?.cast||[]).slice(0,8).reduce((s,a)=>s+(actors.get(a.id)||0),0);
 const rating=Number(d?.vote_average)||0,votes=Number(d?.vote_count)||0;
 scored.push({index,score:genre*3+cast*2+Math.min(10,Math.max(0,rating))*Math.min(1,votes/100)/2,reason:genre?'Matches your genres':cast?'Familiar cast':votes>=100?'Viewer ratings':'Recently added'});
 }
 return scored.sort((a,b)=>b.score-a.score||a.index-b.index).slice(0,12);
}
module.exports={recommend,identity};
