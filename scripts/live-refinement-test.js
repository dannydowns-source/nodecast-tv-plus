'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const root=path.join(__dirname,'../public');
const ctx={window:{},console,Date};vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(root,'js/components/VideoPlayer.js'),'utf8'),ctx);
const html=fs.readFileSync(path.join(root,'index.html'),'utf8');
const live=html.slice(html.indexOf('id="page-live"'),html.indexOf('id="page-guide"'));
assert.match(live,/class="live-version-options"[\s\S]*Group Channel Versions[\s\S]*Try Another Version if Playback Fails/);
assert.match(live,/class="player-badges live-header-badges"[\s\S]*id="player-dvr-status"[\s\S]*id="player-quality-badge"/);
assert.equal((live.match(/id="multiview-open"/g)||[]).length,1);
assert.match(live,/class="watch-controls"[\s\S]*id="multiview-open"/);
(async()=>{
 const player=Object.create(ctx.window.VideoPlayer.prototype),now=Date.now();
 const channel={sourceId:1,streamId:42,sourceType:'m3u',name:'News'};
 player.currentChannel=channel;let published=[];player.updateNowPlaying=(c,d)=>published.push({c,d});
 let calls=[];ctx.API={request:async(method,url)=>{calls.push([method,url]);return {programmes:[{title:'Second',start:now+90000,stop:now+120000},{title:'Current',start:now-90000,stop:now+30000},{title:'Next',start:now+30000,stop:now+90000},{title:'Old',start:now-200000,stop:now-100000},{title:'Duplicate',start:now+30000,stop:now+90000}]};}};
 await player.fetchEpgData(channel);
 assert.deepEqual(calls,[['GET','/proxy/native-guide/1/42']]);let data=published.at(-1).d;
 assert.equal(data.current.title,'Current');assert.equal(Array.from(data.upcoming,p=>p.title).join(','),'Next,Second');
 // EPG gaps do not hide genuinely upcoming programmes, even without a current programme.
 ctx.API.request=async()=>({programmes:[{title:'Next only',start:now+30000,stop:now+90000}]});
 await player.fetchEpgData(channel);data=published.at(-1).d;assert.equal(data.current,null);assert.equal(data.upcoming[0].title,'Next only');
 // A slow selected-channel request cannot overwrite the next channel.
 let resolve;ctx.API.request=()=>new Promise(r=>resolve=r);published=[];
 const stale=player.fetchEpgData(channel);const other={name:'Other'};player.currentChannel=other;await player.fetchEpgData(other);
 resolve({programmes:[{title:'Wrong channel',start:now+30000,stop:now+90000}]});await stale;
 assert.equal(published.length,1);assert.equal(published[0].c,other);
 console.log('Live refinement header, controls, bounded upcoming EPG and stale requests passed');
})().catch(e=>{console.error(e);process.exitCode=1;});
