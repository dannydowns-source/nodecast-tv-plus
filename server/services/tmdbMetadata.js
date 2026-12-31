// Optional server-only TMDB enrichment. Never send IPTV URLs or credentials.
const cache = new Map();
const pending = new Map();
const base = 'https://api.themoviedb.org/3';
const image = (path, size='w500') => typeof path === 'string' && /^\/[\w.-]+$/.test(path) ? 'https://image.tmdb.org/t/p/'+size+path : '';
const normalize = value => String(value||'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
function titleParts(value) {
    const title=String(value||'').replace(/^(?:AMZ|AMAZON|NF|NETFLIX|DSNP|DISNEY\+?|HMAX|HBO|APPLETV)\s*[-|:]\s*/i,'').replace(/\s*\((?:CA|US|UK|AU|NZ)\)\s*$/i,'').trim();
    const match=title.match(/\s*\(((?:19|20)\d{2})\)\s*$/);
    return {title:match?title.slice(0,match.index).trim():title,year:match?.[1]||''};
}
function matchResult(rows, title, year, type) {
    const matches=(Array.isArray(rows)?rows:[]).filter(r=>[r.title,r.original_title,r.name,r.original_name].some(n=>normalize(n)===normalize(title)) && (!year || String(type==='tv'?r.first_air_date:r.release_date).slice(0,4)===String(year)));
    return matches.length===1?matches[0]:null;
}
async function request(path, params={}) {
    const token=process.env.TMDB_READ_TOKEN;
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
    if(!['movie','tv'].includes(type)||!process.env.TMDB_READ_TOKEN)return null;
    const parts=titleParts(title);if(!parts.title)return null;
    const result=await request('/search/'+type,{query:parts.title,[type==='tv'?'first_air_date_year':'year']:year||parts.year});
    const match=matchResult(result?.results,parts.title,year||parts.year,type);
    if(!match||!Number.isSafeInteger(match.id))return null;
    return request('/'+type+'/'+match.id,{append_to_response:'credits'});
}
module.exports={titleParts,matchResult,image,lookup,request};
