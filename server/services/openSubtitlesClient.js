'use strict';
const BASE='https://api.opensubtitles.com/api/v1';
function createClient({apiKey,userAgent='NodeCast Enhanced v1',fetchImpl=fetch}={}){
 if(typeof apiKey!=='string'||!apiKey.trim())throw Error('OpenSubtitles API key required');
 async function request(endpoint,{body,token}={}){
  const headers={'Api-Key':apiKey,'User-Agent':userAgent,'Content-Type':'application/json',Accept:'application/json'};
  if(token)headers.Authorization='Bearer '+token;
  const r=await fetchImpl(BASE+endpoint,{headers,method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,redirect:'error',signal:AbortSignal.timeout(10000)});
  if(!r.ok)throw Object.assign(Error('OpenSubtitles request failed'),{status:r.status});
  return r.json();
 }
 return {
  login:(username,password)=>request('/login',{body:{username,password}}),
  search:({tmdbId,season,episode,languages='en'},token)=>{
   if(!Number.isSafeInteger(tmdbId)||tmdbId<=0||!/^[a-z]{2,3}(,[a-z]{2,3}){0,9}$/.test(languages))throw Error('Invalid subtitle search');
   const q=new URLSearchParams({tmdb_id:String(tmdbId),languages});
   if(season!==undefined){if(!Number.isInteger(season)||season<0||!Number.isInteger(episode)||episode<1)throw Error('Invalid episode');q.delete('tmdb_id');q.set('parent_tmdb_id',String(tmdbId));q.set('season_number',String(season));q.set('episode_number',String(episode));}
   return request('/subtitles?'+q,{token});
  },
  download:(fileId,token)=>{if(!Number.isSafeInteger(fileId)||fileId<=0||!token)throw Error('Invalid subtitle download');return request('/download',{body:{file_id:fileId},token});}
 };
}
module.exports={createClient};
