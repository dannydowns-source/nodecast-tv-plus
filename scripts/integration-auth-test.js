'use strict';
const assert=require('node:assert/strict'), fs=require('node:fs'),vm=require('node:vm'),os=require('node:os'),path=require('node:path');
const {createAccounts:openAccounts}=require('../server/services/openSubtitlesAccounts');
const {createAccounts:traktAccounts}=require('../server/services/traktAccounts');
const {createConfig}=require('../server/services/integrationConfig');
const {createClient:openClient}=require('../server/services/openSubtitlesClient');
const {createClient:traktClient}=require('../server/services/traktClient');
const tests=[];
function test(name,fn){tests.push([name,fn]);}
function ui(prefix,ids,request){
 const elements=Object.fromEntries(ids.map(id=>[id,{value:'',textContent:'',disabled:false,hidden:false,checked:false,removeAttribute(name){delete this[name];}}]));
 const status={textContent:''};
 const panel={querySelector:s=>s==='[role=status]'?status:elements[s.replace('#'+prefix+'-','')]};
 const ctx=vm.createContext({window:{},document:{getElementById:()=>panel},API:{request},localStorage:{getItem:()=>null,setItem:()=>{}},URL,encodeURIComponent});
 vm.runInContext(fs.readFileSync('public/js/pages/Settings.js','utf8'),ctx);
 const page=Object.create(ctx.window.SettingsPage.prototype);page.app={currentUser:{role:'admin'}};
 return {page,elements,status};
}
test('OpenSubtitles configuration blocks an unusable connection',async()=>{
 const {page,elements,status}=ui('os',['user','password','languages','auto','login','save','disconnect','api-key','configure','config','config-status'],async()=>({configured:false,connected:false,languages:'en'}));
 await page.loadOpenSubtitles();assert.equal(elements.login.disabled,true);assert.match(status.textContent,/API key/i);
});
test('Trakt activation link is unavailable until a code exists and code survives pending checks',async()=>{
 const markup=fs.readFileSync('public/index.html','utf8');
 const {page,elements,status}=ui('trakt',['connect','disconnect','poll','sync','activate','code','client-id','client-secret','configure','config','config-status'],async(method,endpoint)=>endpoint.endsWith('/connect')?{userCode:'ABCD1234',verificationUrl:'https://trakt.tv/activate',expiresIn:600,interval:5}:endpoint.endsWith('/poll')?{state:'pending'}:{configured:true,connected:false});
 await page.loadTraktSettings();assert.equal(elements.activate.hidden,true);
 assert.match(markup,/<a[^>]*id="trakt-activate"[^>]*hidden/);
 await elements.connect.onclick();assert.equal(elements.activate.hidden,false);assert.match(elements.code.textContent,/ABCD1234/);assert.equal(elements.activate.href,'https://trakt.tv/activate');
 await elements.poll.onclick();assert.match(elements.code.textContent,/ABCD1234/);assert.match(status.textContent,/Waiting/i);
});
test('Trakt standard setup sends only Client ID and retains preconfigured browser PKCE',async()=>{
 const ids=['connect','pkce','disconnect','poll','sync','activate','code','client-id','configure','config','config-status'];
 let saved,selected,connected=false;
 const {page,elements,status}=ui('trakt',ids,async(method,endpoint,body)=>{
  if(endpoint.endsWith('/configuration')){saved=body;return {};}
  if(endpoint.endsWith('/connect')){selected=body.mode;return {mode:'pkce',authorizationUrl:'https://auth.trakt.tv/oauth/authorize?state=public',expiresIn:600};}
  if(endpoint.endsWith('/poll')){connected=true;return {state:'connected'};}
  return {configured:true,pkceAvailable:true,connected};
 });
 await page.loadTraktSettings();assert.equal(elements.pkce.disabled,false);
 const markup=fs.readFileSync('public/index.html','utf8');assert.doesNotMatch(markup,/id="trakt-(client-secret|redirect-uri)"/);
 elements['client-id'].value='public-app';
 await elements.configure.onclick();assert.deepEqual(JSON.parse(JSON.stringify(saved)),{clientId:'public-app'});
 await elements.pkce.onclick();assert.equal(selected,'pkce');assert.equal(elements.activate.href,'https://auth.trakt.tv/oauth/authorize?state=public');assert.match(elements.code.textContent,/browser/i);
 await elements.poll.onclick();assert.equal(status.textContent,'Connected');assert.equal(elements.activate.hidden,true);
});
test('OpenSubtitles missing configuration has an actionable error',async()=>{
 const a=openAccounts({secret:'',apiKey:''});await assert.rejects(a.login(1,{username:'user',password:'pass'}),/API key/i);
});
test('Application configuration is persistent, generates independent encryption keys and preserves environment credentials',async()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'integration-config-'));
 try{
  const osConfig=createConfig('opensubtitles',{directory,env:{}}),trConfig=createConfig('trakt',{directory,env:{}});
  osConfig.save({apiKey:'subtitle-key'});trConfig.save({clientId:'client-id',clientSecret:'client-secret',redirectUri:'https://tv.example/api/trakt/callback'});
  const prior=trConfig.get();trConfig.save({clientId:'client-id'});assert.deepEqual(trConfig.get(),prior);
  const key=osConfig.get().secret;assert.ok(key.length>=32);assert.notEqual(key,trConfig.get().secret);
  osConfig.save({apiKey:'replacement'});assert.equal(osConfig.get().secret,key);
  assert.equal(createConfig('opensubtitles',{directory,env:{}}).get().apiKey,'replacement');
  const envConfig=createConfig('opensubtitles',{directory,env:{OPENSUBTITLES_API_KEY:'env-key',OPENSUBTITLES_TOKEN_KEY:'e'.repeat(40)}});
  assert.equal(envConfig.get().apiKey,'env-key');assert.throws(()=>envConfig.save({apiKey:'different'}),/environment/);
  assert.throws(()=>osConfig.save({apiKey:'bad\nkey'}),/Invalid/);
  const a=openAccounts({directory,client:{login:async(u,p)=>{assert.equal(u,'user');assert.equal(p,'password');return {token:'private-subtitle-token'};}}});
  assert.equal((await a.login(1,{username:'user',password:'password'})).connected,true);
  assert.equal(a.status(2).connected,false);assert.ok(!JSON.stringify(a.status(1)).includes('private-subtitle-token'));
  const accountFile=fs.readdirSync(directory).find(f=>/^opensubtitles-[0-9a-f]{64}\.json$/.test(f));
  assert.ok(!fs.readFileSync(path.join(directory,accountFile),'utf8').includes('password'));
  assert.equal(openAccounts({directory}).token(1),'private-subtitle-token');
  let clock=0;
  const t=traktAccounts({directory,now:()=>clock,client:{deviceCode:async()=>({device_code:'private-device',user_code:'ABCD1234',expires_in:30,interval:5}),deviceToken:async()=>({access_token:'private-token',refresh_token:'private-refresh',expires_in:600})}});
  assert.equal(t.status(1).configured,true);await t.begin(1);
  assert.equal(t.status(1).authorization.userCode,'ABCD1234');assert.equal(t.status(2).authorization,undefined);assert.ok(!JSON.stringify(t.status(1)).includes('private-device'));
  assert.equal((await t.poll(1)).state,'pending');clock=5000;assert.equal((await t.poll(1)).state,'connected');assert.equal(t.status(1).authorization,undefined);
  await t.begin(2);clock=40000;assert.equal(t.status(2).authorization,undefined);assert.equal((await t.poll(2)).state,'expired');
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
});
test('Provider requests use documented HTTPS endpoints, application keys and private device code',async()=>{
 let calls=[];
 const fetchImpl=async(url,init)=>{calls.push({url,init});return new Response(JSON.stringify({token:'token',device_code:'private'}),{status:200});};
 await openClient({apiKey:'os-api-key',fetchImpl}).login('user','password');
 const t=traktClient({clientId:'id',clientSecret:'secret',fetchImpl});await t.deviceCode();await t.deviceToken('device');
 assert.equal(calls[0].url,'https://api.opensubtitles.com/api/v1/login');assert.equal(calls[0].init.headers['Api-Key'],'os-api-key');assert.deepEqual(JSON.parse(calls[0].init.body),{username:'user',password:'password'});
 assert.equal(calls[1].url,'https://auth.trakt.tv/oauth/device/code');assert.deepEqual(JSON.parse(calls[1].init.body),{client_id:'id'});
 assert.equal(calls[2].url,'https://auth.trakt.tv/oauth/device/token');assert.deepEqual(JSON.parse(calls[2].init.body),{code:'device',client_id:'id',client_secret:'secret'});assert.ok(calls.every(c=>c.init.redirect==='error'));
});
test('Configuration endpoints require admin and authenticated route middleware',async()=>{
 for(const provider of ['openSubtitles','trakt']){
  const source=fs.readFileSync('server/routes/'+provider+'.js','utf8');
  assert.match(source,/router\.use\(requireAuth/);
  assert.match(source,/router\.put\('\/configuration',requireAdmin,/);
 }
});
(async()=>{let failed=0;for(const [name,fn] of tests){try{await fn();console.log('PASS',name);}catch(e){failed++;console.error('FAIL',name,e.message);}}if(failed)process.exitCode=1;})()

