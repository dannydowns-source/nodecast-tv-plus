'use strict';
const assert=require('node:assert/strict');
const {recommend}=require('../server/services/homeRecommendations');
(async()=>{const movie=title=>({type:'movie',title,year:2020});const data={Watched:{id:1,genres:[{id:7}],credits:{cast:[{id:8}]}},Alias:{id:1},Similar:{id:2,genres:[{id:7}],credits:{cast:[{id:8}]}},Duplicate:{id:2},Popular:{id:3,vote_average:9,vote_count:1000}};const candidates=['Watched','Alias','Popular','Similar','Duplicate','Unknown'].map(movie);const result=await recommend([{...movie('Watched'),completed:true}],candidates,{lookup:async(t,n)=>data[n]});assert.deepEqual(result.map(r=>r.index),[3,2,5]);assert.equal(result[0].reason,'Matches your genres');const fallback=await recommend([movie('Watched')],candidates,{lookup:async()=>null});assert.equal(fallback.some(r=>r.index===0),false);assert.equal(fallback.length,5);console.log('Home recommendation tests passed');})().catch(e=>{console.error(e);process.exitCode=1;});

(async()=>{const {mapBounded}=require('../server/services/homeRecommendations');let active=0,peak=0;const out=await mapBounded([1,2,3,4,5,6],async x=>{peak=Math.max(peak,++active);await new Promise(r=>setImmediate(r));active--;return x*2;},2);assert.equal(peak,2);assert.deepEqual(out,[2,4,6,8,10,12]);const {group}=require('../server/services/vodVariants');const a={type:'movie',sourceId:1,title:'Example (HD)',year:2020};assert.equal(group([a,{...a,title:'Example (4K)'}]).length,1);assert.equal(group([a,{...a,year:2021}]).length,2);assert.equal(group([a,{...a,sourceId:2}]).length,2);assert.equal(group([{...a,tmdbId:1},{...a,tmdbId:2}]).length,2);})().catch(e=>{console.error(e);process.exitCode=1;});

{const V=require('../public/js/components/VodVariants');const a={sourceId:1,stream_id:1,name:'Example (HD)',year:2020},b={...a,stream_id:2,name:'Example (4K)'};assert.equal(V.group([a,b],'movie',{}).length,2);assert.equal(V.group([a,b],'movie',{enabled:true}).length,1);assert.equal(V.group([a,b],'movie',{enabled:true,preferred:{[V.key(b,'movie')]:true}})[0].stream_id,2);assert.equal(V.group([a,b],'movie',{enabled:true,separate:{[V.key(b,'movie')]:true}}).length,2);assert.equal(V.group([a,{...b,sourceId:2}],'movie',{enabled:true}).length,2);assert.equal(V.group([{...a,tmdb_id:1},{...b,tmdb_id:2}],'movie',{enabled:true}).length,2);assert.equal(V.group([a,b],'movie',{enabled:true})[0].vodVariants[1],b);}

// Milestone 23: persistence, identity boundaries, shared state and fallback.
(async()=>{
 const V=require('../public/js/components/VodVariants'),W=require('../public/js/components/WatchProgress');
 const local=new Map();global.localStorage={getItem:k=>local.get(k),setItem:(k,v)=>local.set(k,v)};
 const a={sourceId:1,stream_id:11,name:'Example (HD)',year:2020},b={...a,stream_id:12,name:'Example (4K)'},c={...a,stream_id:13,name:'Example Alternate'},d={...a,stream_id:14,year:2021};
 const r={enabled:true,fallback:true};
 let g=V.group([a,b,c,d],'movie',r)[0];V.prefer(g,b,'movie',r);V.save('movie',r);
 assert.equal(V.group([d,b,a,c],'movie')[1].stream_id,12,'preferred after playlist reorder');
 assert.equal(V.group([a,c],'movie')[0].stream_id,11,'temporarily unavailable preferred version');
 assert.equal(V.group([a,b,c],'movie')[0].stream_id,12,'preferred returns after refresh');
 const replacement={...b,stream_id:19};assert.equal(V.group([a,replacement],'movie')[0].stream_id,19,'unique exact-name preference survives stream ID change');
 assert.equal(V.mergeGroups(g,d,'movie',r),false,'different year cannot merge');
 assert.equal(V.mergeGroups(g,{...c,sourceId:99},'movie',r),false,'different source cannot merge');
 assert.equal(V.mergeGroups({...g,tmdb_id:1,vodVariants:[{...a,tmdb_id:1}]},{...c,tmdb_id:2},'movie',r),false,'TMDB disagreement cannot merge');
 g=V.group([a,b,c],'movie',r)[0];assert(V.mergeGroups(g,c,'movie',r));V.save('movie',r);
 g=V.group([c,b,a],'movie')[0];assert.equal(g.vodVariants.length,3);
 V.separate(c,'movie',r);V.save('movie',r);assert.equal(V.group([a,b,c],'movie').length,2);
 const fav=new Set([V.favoriteKey(b,'movie')]),calls=[];
 const favoriteApi={remove:async(s,id,t)=>calls.push(['remove',s,id,t]),add:async(s,id,t)=>calls.push(['add',s,id,t])};
 g=V.group([a,b],'movie',r)[0];assert(V.isFavorite(g,'movie',fav));assert(V.isFavorite(V.select(g,a),'movie',fav));
 await V.toggleFavorite(g,'movie',fav,favoriteApi);assert(!V.isFavorite(g,'movie',fav));assert.deepEqual(calls[0],['remove',1,12,'movie']);
 await V.toggleFavorite(g,'movie',fav,favoriteApi);assert(V.isFavorite(g,'movie',fav));assert.equal(calls.length,2);
 const identities=V.movieIdentities(g),map=new Map([[W.key(1,'movie',11),{progress:20,duration:100}],[W.key(1,'movie',12),{progress:99,duration:100}]]);
 assert(W.watched(W.shared(map,identities)));assert.equal(W.resume(map.get(W.key(1,'movie',11))),20);
 global.API={request:async(...args)=>{calls.push(args);return {};}};
 await W.toggleGroup(map,identities,{title:'Example',year:2020});assert(!W.watched(W.shared(map,identities)));assert.equal(W.resume(map.get(W.key(1,'movie',11))),20);
 await W.toggleGroup(map,identities,{title:'Example',year:2020});assert(W.watched(W.shared(map,identities)));
 await W.toggleGroup(map,identities,{title:'Example',year:2020});assert(!W.watched(W.shared(map,identities)));
 const sa={sourceId:1,series_id:10,name:'Show (HD)',year:2020},sb={...sa,series_id:20,name:'Show (4K)'};
 const series=V.group([sa,sb],'series',{enabled:true})[0];
 map.set(W.key(1,'episode',99),{item_type:'episode',source_id:1,item_id:99,data:{seriesId:20,currentSeason:2,currentEpisode:3},progress:95,duration:100});
 map.set(W.key(2,'episode',99),{item_type:'episode',source_id:2,item_id:99,data:{seriesId:20,currentSeason:2,currentEpisode:3},progress:95,duration:100});
 const eps=V.episodeIdentities(series,{id:25},2,3,map);assert.equal(eps.length,2);assert(W.watched(W.shared(map,eps)));
 assert.equal(V.episodeIdentities(series,{id:25},2,4,map).length,1);
 assert.equal(V.matchingEpisode({episodes:{2:[{id:99,episode_num:'03'}]}},2,3).id,99);
 assert.equal(V.matchingEpisode({episodes:{2:[{id:99,episode_num:3},{id:100,episode_num:3}]}},2,3),null);
 let tried=[];let q=V.queue(V.select(g,a),'movie',{enabled:true,fallback:false});assert.equal(q.length,1);
 q=V.queue(V.select(g,a),'movie',{enabled:true,fallback:true});const result=await V.next(q,async x=>{tried.push(x.stream_id);if(x.stream_id===11)throw Error('failed');return {url:'test'};});
 assert.equal(result.candidate.stream_id,12);assert.deepEqual(tried,[11,12]);assert.equal(q.length,0);
 let active=true;q=V.queue(g,'movie',{enabled:true,fallback:true});assert.equal(await V.next(q,async()=>{active=false;return {url:'test'};},()=>active),null);
 const fs=require('node:fs'),vm=require('node:vm'),context={window:{},VodVariants:V,console};vm.runInNewContext(fs.readFileSync(require.resolve('../public/js/pages/WatchPage.js'),'utf8'),context);
 const player=Object.create(context.window.WatchPage.prototype);player.app={currentPage:'watch'};player._diagnosticPlayId=1;player.cancelStartupRecovery=()=>{};player.updateTranscodeStatus=()=>{};player.hideLoading=()=>{};
 player.play=async function(content){this.content=content;this.vodPlaybackStarted=false;this.vodFallback=content.vodFallback;this._diagnosticPlayId++;};
 await player.playVariants(V.queue(V.select(g,a),'movie',{enabled:true,fallback:true}),async x=>({url:'test',content:{id:x.stream_id}}));
 assert.equal(player.content.id,11);assert(await player.tryVodFallback());assert.equal(player.content.id,12);assert.equal(await player.tryVodFallback(),false);
 await player.playVariants(V.queue(V.select(g,a),'movie',{enabled:true,fallback:true}),async x=>({url:'test',content:{id:x.stream_id}}));player.vodPlaybackStarted=true;assert.equal(await player.tryVodFallback(),false);assert.equal(player.content.id,11);
 console.log('Milestone 23 version regression tests passed');
})().catch(e=>{console.error(e);process.exitCode=1;});

 // Milestone 24: failure exhaustion, cancellation and edition isolation.
(async()=>{
 const V=require('../public/js/components/VodVariants');
 const a={sourceId:1,stream_id:1,name:'Fixture (HD)',year:2020};
 const b={...a,stream_id:2,name:'Fixture (4K)'};
 const r={enabled:true,fallback:true};
 for(const change of [{language:'fr'},{edition:'Director cut'},{name:'Fixture (4K) (CA)'},{year:2021},{sourceId:2}]){
   assert.equal(V.group([a,{...b,...change}],'movie',r).length,2);
 }
 const versions=Array.from({length:9},(_,i)=>({...a,stream_id:i+1}));
 const item={...a,vodVariants:versions};
 let q=V.queue(item,'movie',r),attempts=[];
 assert.equal(q.length,5);
 assert.equal(await V.next(q,async x=>{attempts.push(x.stream_id);throw Error('fixture failure');}),null);
 assert.deepEqual(attempts,[1,2,3,4,5]);
 q=V.queue(item,'movie',r);attempts=[];
 assert.equal(await V.next(q,async x=>{attempts.push(x.stream_id);const e=Error('cancelled');e.name='AbortError';throw e;}),null);
 assert.deepEqual(attempts,[1]);
 q=V.queue(item,'movie',r);
 assert.equal(await V.next(q,async()=>{throw Error('must not resolve');},()=>false),null);
 assert.equal(q.length,5);
 console.log('Milestone 24 playback failure boundary tests passed');
})().catch(e=>{console.error(e);process.exitCode=1;});

(async()=>{
 const fs=require('node:fs'),vm=require('node:vm');
 const context={window:{},console,clearTimeout:()=>{},VTTCue:class{constructor(startTime,endTime,text){Object.assign(this,{startTime,endTime,text});}}};
 vm.runInNewContext(fs.readFileSync(require.resolve('../public/js/pages/WatchPage.js'),'utf8'),context);
 const p=Object.create(context.window.WatchPage.prototype);
 p.video={canPlayType:m=>/hvc1|matroska|ac-3/.test(m)?'':'probably'};
 assert.equal(p.vodCompatibilityMode('fixture.mp4',{video:'h264',audio:'aac'}),null);
 assert.equal(p.vodCompatibilityMode('fixture.mkv',{video:'h264',audio:'aac'}),'copy');
 assert.equal(p.vodCompatibilityMode('fixture.mp4',{video:'h264',audio:'ac3'}),'copy');
 assert.equal(p.vodCompatibilityMode('fixture.mp4',{video:'hevc',height:2160}),'encode');
 p.video.canPlayType=()=> 'probably';
 assert.equal(p.vodCompatibilityMode('fixture.mp4',{video:'hevc',height:2160}),null);
 const calls=[];p.video={currentTime:0,pause(){},removeAttribute(){},load(){}};
 p._diagnosticPlayId=1;p.resumeTime=120;p.getCurrentPlaybackTime=()=>120;
 p.stopTranscodeSession=async()=>{};p.showLoading=()=>{};p.updateTranscodeStatus=()=>{};
 p.startTranscodeSession=async(u,o)=>{calls.push(o);return 'fixture.m3u8';};
 p.playHls=()=>{};p.armStartupRecovery=(url,playId,stage)=>{p.startupRecovery={url,playId,stage,start:0};};
 p.armStartupRecovery('fixture.mp4',1,0);await p.recoverStartup(p.startupRecovery);
 await p.recoverStartup(p.startupRecovery);
 assert.equal(calls[0].videoMode,'copy');assert.equal(calls[1].videoMode,'encode');
 assert.equal(calls[1].recoverySoftware,true);assert.equal(calls[1].seekOffset,120);
 const track={cues:[],addCue(c){this.cues.push(c);},removeCue(c){this.cues.splice(this.cues.indexOf(c),1);}};
 p.video={textTracks:[track],addTextTrack:()=>track};p.selectCaptionTrack=()=>{};
 p.externalSubtitleText='WEBVTT\n\n00:02:01.000 --> 00:02:04.000\nHello\n';
 p.playbackTimeOffset=120;p.externalSubtitleDelay=2;p.rebuildExternalSubtitle();
 assert.equal(track.cues[0].startTime,3);assert.equal(track.cues[0].endTime,6);
 p.externalSubtitleDelay=-2;p.rebuildExternalSubtitle();assert.equal(track.cues.length,1);
 assert.equal(track.cues[0].startTime,0);assert.equal(track.cues[0].endTime,2);
 let skipped=0,prevented=0;context.document={getElementById:()=>({classList:{contains:()=>true}}),querySelector:()=>null};
 p.skip=()=>skipped++;p.showOverlay=()=>{};
 const event={key:'ArrowRight',target:{closest:()=>({})},preventDefault:()=>prevented++};
 p.handleKeyboard(event);assert.equal(skipped,0);assert.equal(prevented,0);
 event.target.closest=()=>null;p.handleKeyboard(event);assert.equal(skipped,1);
 context.document.querySelector=()=>({});p.handleKeyboard(event);assert.equal(skipped,1);
 console.log('Milestone 24 compatibility, subtitle clock and focus tests passed');
})().catch(e=>{console.error(e);process.exitCode=1;});

{
 const {choose}=require('../public/js/components/RemoteNavigation');
 const o={x:100,y:100},right={x:150,y:100},left={x:50,y:100},down={x:100,y:150},up={x:100,y:50},diagonal={x:110,y:180};
 const nodes=[right,left,down,up,diagonal];
 assert.equal(choose(o,nodes,'ArrowRight'),right);assert.equal(choose(o,nodes,'ArrowLeft'),left);
 assert.equal(choose(o,nodes,'ArrowDown'),down);assert.equal(choose(o,nodes,'ArrowUp'),up);
 assert.equal(choose(o,[left],'ArrowRight'),null);
 console.log('Directional focus geometry tests passed');
}

{
 const {cardKey,handle}=require('../public/js/components/RemoteNavigation');
 const card={dataset:{sourceId:'1',movieId:'7'}};
 const el={closest:()=>card};assert.equal(cardKey(el),'["1","7",null]');
 card.dataset.sourceId='2';assert.equal(cardKey(el),'["2","7",null]');
 let closed=0,prevented=0;const modal={close(){closed++;}};
 handle({key:'Escape',preventDefault(){prevented++;}},{activeElement:null,querySelector:()=>modal});
 assert.equal(closed,1);assert.equal(prevented,1);
 console.log('Remote identity and dialog Back tests passed');
}

{
 const assert=require('node:assert/strict');
 const {openMenu,handle}=require('../public/js/components/RemoteNavigation');
 let clicked=0,focused=0,prevented=0;
 const menu={classList:{contains:()=>false},getClientRects:()=>[{}]};
 const trigger={click:()=>clicked++,focus:()=>focused++};
 const doc={activeElement:null,querySelector:()=>null,getElementById:id=>id==='player-overflow-menu'?menu:id==='btn-overflow'?trigger:null};
 assert.equal(openMenu(doc).trigger,trigger);
 handle({key:'Escape',preventDefault:()=>prevented++},doc);
 assert.deepEqual([clicked,focused,prevented],[1,1,1]);
}

{
 const assert=require('node:assert/strict'),{canRestore}=require('../public/js/components/RemoteNavigation');
 const previous=global.getComputedStyle;
 try{
 global.getComputedStyle=el=>({visibility:el.visibility||'visible'});
 const control={isConnected:true,disabled:false,tabIndex:0,getAttribute:()=>null,closest:()=>null,getClientRects:()=>[{}]};
 assert.equal(canRestore(control),true);
 for(const change of [{isConnected:false},{disabled:true},{tabIndex:-1},{visibility:'hidden'},{getClientRects:()=>[]},{closest:()=>({})},{getAttribute:()=> 'true'}])assert.equal(canRestore({...control,...change}),false);
 assert.equal(canRestore(null),false);
 }finally{if(previous===undefined)delete global.getComputedStyle;else global.getComputedStyle=previous;}
}

{
 const assert=require('node:assert/strict'), V=require('../public/js/components/VodVariants');
 const a={sourceId:1,stream_id:1,name:'4K-AMZ - Ministry of Love (2026)'},b={sourceId:1,stream_id:2,name:'AMZ - Ministry of Love (2026)'};
 assert.equal(V.group([a,b],'movie',{enabled:true}).length,1);
 assert.equal(V.group([a,{...b,name:'NF - Ministry of Love (2026)'}],'movie',{enabled:true}).length,2);
 assert.equal(V.group([a,{...b,sourceId:2}],'movie',{enabled:true}).length,2);
}
