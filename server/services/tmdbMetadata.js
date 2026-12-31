// Optional server-only TMDB enrichment. Never send IPTV URLs or credentials.
const cache = new Map();
const pending = new Map();
const base = 'https://api.themoviedb.org/3';
const image = (path, size='w500') => typeof path === 'string' && /^\/[A-Za-z0-9_-][\w.-]*\.(?:jpe?g|png|webp)$/i.test(path) ? 'https://image.tmdb.org/t/p/'+size+path : '';
const normalize = value => String(value||'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
function titleParts(value) {
    const title=String(value||'').replace(/^(?:EN|ENG|ENGLISH|P\+|PARAMOUNT\+?|AMZ|AMAZON|NF|NETFLIX|DSNP|DISNEY\+?|HMAX|HBO|APPLETV)\s*[-|:]\s*/i,'').replace(/\s*\((?:CA|US|UK|AU|NZ)\)\s*$/i,'').trim();
    const match=title.match(/\s*\(((?:19|20)\d{2})\)\s*$/);
    return {title:match?title.slice(0,match.index).trim():title,year:match?.[1]||''};
}
function matchResult(rows, title, year, type) {
    const matches=(Array.isArray(rows)?rows:[]).filter(r=>[r.title,r.original_title,r.name,r.original_name].some(n=>normalize(n)===normalize(title)) && (!year || String(type==='tv'?r.first_air_date:r.release_date).slice(0,4)===String(year)));
    return matches.length===1?matches[0]:null;
}
async function request(path, params={}) {
    const token=require('./tmdbSettings').token();
    if(!token)return null;
    const url=new URL(base+path);
    for(const [k,v] of Object.entries(params))if(v)url.searchParams.set(k,String(v));
    const key=url.toString(), old=cache.get(key);
    if(old && old.expires>Date.now())return old.data;
    if(pending.has(key))return pending.get(key);
    const work=(async()=>{try{
        const response=await fetch(url,{headers:{Authorization:'Bearer '+token,Accept:'application/json'},signal:AbortSignal.timeout(6000),redirect:'error'});
        if(!response.ok)return null;
        const data=await response.json();
        if(cache.size>=500)cache.delete(cache.keys().next().value);
        cache.set(key,{data,expires:Date.now()+86400000});return data;
    }catch{return null;}finally{pending.delete(key);}})();
    pending.set(key,work);return work;
}
async function lookup(type, title, year) {
    if(!['movie','tv'].includes(type)||!require('./tmdbSettings').token())return null;
    const parts=titleParts(title);if(!parts.title)return null;
    const result=await request('/search/'+type,{query:parts.title,[type==='tv'?'first_air_date_year':'year']:year||parts.year});
    const match=matchResult(result?.results,parts.title,year||parts.year,type);
    if(!match||!Number.isSafeInteger(match.id))return null;
    return request('/'+type+'/'+match.id,{append_to_response:type==='tv'?'credits,aggregate_credits':'credits'});
}
function castDetails(data) {
    const regular=Array.isArray(data.credits?.cast)?data.credits.cast:[];
    const aggregate=Array.isArray(data.aggregate_credits?.cast)?data.aggregate_credits.cast:[];
    const people=new Map();
    for(const p of [...regular,...aggregate]) {
        if(!p?.name)continue;
        const key=p.id??normalize(p.name), old=people.get(key);
        const photo=image(p.profile_path,'w185');
        const role=p.character||(p.roles||[]).map(r=>r.character).filter(Boolean).join(' / ');
        people.set(key,{name:p.name,role:old?.role||role,photo:old?.photo||photo});
    }
    return [...people.values()].slice(0,24);
}
function details(data) {
    if(!data)return null;
    return {title:data.title||data.name, originalTitle:data.original_title||data.original_name, description:data.overview, poster:image(data.poster_path), backdrop:image(data.backdrop_path,'w780'), castMembers:castDetails(data), countries:(data.production_countries||[]).map(c=>c.name).join(', '), status:data.status, firstAirDate:data.first_air_date,endDate:data.last_air_date};
}
async function enrich(type,title,year,season) {
    const data=await lookup(type,title,year);
    if(!data)return null;
    const result=details(data);
    if(type==='movie'){
        result.directors=(Array.isArray(data.credits?.crew)?data.credits.crew:[]).filter(p=>p.job==='Director').map(p=>p.name).filter(Boolean).join(', ');
        result.genres=(Array.isArray(data.genres)?data.genres:[]).map(g=>g.name).filter(Boolean).join(', ');
        result.releaseDate=data.release_date;
        if(Number.isFinite(data.runtime)&&data.runtime>0){result.duration=data.runtime+' min';result.durationSeconds=data.runtime*60;}
        if(Number.isFinite(data.vote_average))result.rating=data.vote_average;
    }
    if(type==='tv' && Number.isInteger(season) && season>=0 && season<=1000){
        const value=await request('/tv/'+data.id+'/season/'+season);
        result.episodes=(value?.episodes||[]).map(e=>({number:e.episode_number,title:e.name,description:e.overview,poster:image(e.still_path),releaseDate:e.air_date}));
    }
    return result;
}
module.exports={titleParts,matchResult,image,lookup,request,details,enrich};

