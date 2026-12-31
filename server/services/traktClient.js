'use strict';
const BASE='https://api.trakt.tv';
function createClient({clientId,clientSecret,fetchImpl=fetch}){
 if(typeof clientId!=='string'||!clientId||typeof clientSecret!=='string'||!clientSecret)throw new Error('Trakt application credentials required');
 async function request(endpoint,{body,token}={}){
  const headers={'Content-Type':'application/json','trakt-api-version':'2','trakt-api-key':clientId};
  if(token)headers.Authorization='Bearer '+token;
  const response=await fetchImpl(BASE+endpoint,{method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined,redirect:'error',signal:AbortSignal.timeout(10000)});
  if(!response.ok){const error=new Error('Trakt request failed');error.status=response.status;throw error;}
  if(response.status===204||response.headers?.get('content-length')==='0')return {};
  return response.json();
 }
 return Object.freeze({
  deviceCode:()=>request('/oauth/device/code',{body:{client_id:clientId}}),
  deviceToken:code=>request('/oauth/device/token',{body:{code,client_id:clientId,client_secret:clientSecret}}),
  refresh:refreshToken=>request('/oauth/token',{body:{refresh_token:refreshToken,client_id:clientId,client_secret:clientSecret,redirect_uri:'urn:ietf:wg:oauth:2.0:oob',grant_type:'refresh_token'}}),
  profile:token=>request('/users/me',{token}),
  revoke:token=>request('/oauth/revoke',{body:{token,client_id:clientId,client_secret:clientSecret}}),
  history:(token,body)=>request('/sync/history',{token,body}),
  removeHistory:(token,body)=>request('/sync/history/remove',{token,body}),
  watchedMovies:token=>request('/sync/watched/movies',{token}),
  watchedShows:token=>request('/sync/watched/shows',{token}),
  scrobble:(token,action,body)=>request('/scrobble/'+({start:'start',pause:'pause',stop:'stop'}[action]||'stop'),{token,body})
 });
}
module.exports={createClient};
