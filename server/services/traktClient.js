'use strict';
const BASE='https://api.trakt.tv',AUTH='https://auth.trakt.tv';
function createClient({clientId,clientSecret='',fetchImpl=fetch}){
 if(typeof clientId!=='string'||!clientId.trim())throw new Error('Trakt application client ID required');
 const legacy=clientSecret?{client_secret:clientSecret}:{};
 async function request(endpoint,{body,token}={}){
  const headers={'Content-Type':'application/json','trakt-api-version':'2','trakt-api-key':clientId};
  if(token)headers.Authorization='Bearer '+token;
  const response=await fetchImpl((endpoint.startsWith('/oauth/')?AUTH:BASE)+endpoint,{method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined,redirect:'error',signal:AbortSignal.timeout(10000)});
  if(!response.ok){
   const error=new Error('Trakt request failed');error.status=response.status;
   // Keep only known OAuth error identifiers, never upstream descriptions containing credentials.
   try{const data=await response.json();if(['authorization_pending','slow_down','access_denied','expired_token','invalid_grant','invalid_client','invalid_request','unauthorized_client'].includes(data?.error))error.oauthError=data.error;}catch{}
   throw error;
  }
  if(response.status===204||response.headers?.get('content-length')==='0')return {};
  return response.json();
 }
 return Object.freeze({
  deviceCode:()=>request('/oauth/device/code',{body:{client_id:clientId}}),
  deviceToken:code=>request('/oauth/device/token',{body:{code,client_id:clientId,...legacy}}),
  authorizeUrl:({redirectUri,state,challenge})=>{
   const url=new URL(AUTH+'/oauth/authorize');url.search=new URLSearchParams({response_type:'code',client_id:clientId,redirect_uri:redirectUri,state,code_challenge:challenge,code_challenge_method:'S256'});return url.toString();
  },
  exchange:({code,verifier,redirectUri})=>request('/oauth/token',{body:{client_id:clientId,code,code_verifier:verifier,redirect_uri:redirectUri,grant_type:'authorization_code'}}),
  refresh:(refreshToken,{mode,redirectUri}={})=>request('/oauth/token',{body:{refresh_token:refreshToken,client_id:clientId,...(mode==='pkce'?{}:legacy),...(redirectUri?{redirect_uri:redirectUri}:mode!=='pkce'&&clientSecret?{redirect_uri:'urn:ietf:wg:oauth:2.0:oob'}:{}),grant_type:'refresh_token'}}),
  profile:token=>request('/users/me',{token}),
  revoke:(token,{mode}={})=>request('/oauth/revoke',{body:{token,client_id:clientId,...(mode==='pkce'?{}:legacy)}}),
  history:(token,body)=>request('/sync/history',{token,body}),
  removeHistory:(token,body)=>request('/sync/history/remove',{token,body}),
  watchedMovies:token=>request('/sync/watched/movies',{token}),
  watchedShows:token=>request('/sync/watched/shows',{token}),
  scrobble:(token,action,body)=>request('/scrobble/'+({start:'start',pause:'pause',stop:'stop'}[action]||'stop'),{token,body})
 });
}
module.exports={createClient};
