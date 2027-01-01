'use strict';
const assert=require('node:assert/strict');const fs=require('node:fs');const os=require('node:os');const path=require('node:path');const vm=require('node:vm');
const root=path.join(__dirname,'../public'),read=name=>fs.readFileSync(path.join(root,name),'utf8');
const W=require('../public/js/components/WorkspacePreferences');
const nav={landingPage:'guide',visibleTabs:{home:true,live:true,guide:true,movies:true,series:true}};
assert.deepEqual(W.startup({hash:'',nav,workspace:{resumeLast:false,lastPage:'live'},autoPlay:true}),{page:'guide',autoPlay:false});
assert.deepEqual(W.startup({hash:'live',nav,workspace:{},autoPlay:true}),{page:'live',autoPlay:true});
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nodecast-config-'));
try{
 const {createConfig}=require('../server/services/integrationConfig');const c=createConfig('trakt',{directory:dir,env:{}});
 c.save({clientId:'old-id',clientSecret:'legacy-secret',redirectUri:'https://example.com/api/trakt/callback'});const before=c.get();
 c.save({clientId:'new-id'});assert.equal(c.get().clientSecret,'legacy-secret');assert.equal(c.get().redirectUri,before.redirectUri);assert.equal(c.get().secret,before.secret);
 c.save({clientId:'new-id',clientSecret:'',redirectUri:''});assert.equal(c.get().clientSecret,'');assert.equal(c.get().redirectUri,'');
}finally{fs.rmSync(dir,{recursive:true,force:true});}
const html=read('index.html');assert.match(html,/id="guide-category-sidebar"[\s\S]*id="epg-group-variants"/);assert.match(html,/id="trakt-settings"[\s\S]*id="movies-trakt-import"/);assert(!html.includes('id="trakt-client-secret"'));assert(!html.includes('id="trakt-redirect-uri"'));assert.match(html,/class="os-credentials-grid"/);assert.match(html,/id="series-progress-summary"/);
const ctx={window:{},console,Date,setTimeout};vm.createContext(ctx);vm.runInContext(read('js/pages/Guide.js'),ctx);
(async()=>{
 const now=Date.now(),channel={sourceId:1,id:'news',streamId:'42',name:'News'},calls=[];
 const app={currentPage:'guide',player:{currentChannel:channel,timeshiftControls:{client:{getStatus:()=>({captureId:'cap',viewerLeaseId:'lease',segmentCount:2})}},recordingLibrary:{api:async(...args)=>{calls.push(args);return{ok:true};}}},navigateTo:(...args)=>calls.push(args)};
 const guide=new ctx.window.GuidePage(app);guide.mountPreview=()=>{};
 await guide.recordProgramme(channel,now-1000,now+120000,'Programme');
 assert.equal(calls[0][0],'/start-shared');assert.equal(calls[0][2].captureId,'cap');assert.equal(calls[0][2].viewerLeaseId,'lease');assert.equal(calls[1][0],'live');assert.equal(calls[1][2].guidePlayback,true);
 await assert.rejects(guide.recordProgramme(channel,now-1000,now-1,'Expired'),/no longer on now/);
 app.currentPage='movies';await assert.rejects(guide.recordProgramme(channel,now-1000,now+120000,'Programme'),/Shared DVR is unavailable/);assert.equal(calls.length,2);
 console.log('Combined UI: startup, shared-only programme recording, settings placement and preserved Trakt credentials passed');
})().catch(e=>{console.error(e);process.exitCode=1;});
