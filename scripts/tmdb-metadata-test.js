const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nodecast-tmdb-'));
process.env.NODECAST_DATA_DIR=dir;
delete process.env.TMDB_READ_TOKEN;
const settings=require('../server/services/tmdbSettings');
const tmdb=require('../server/services/tmdbMetadata');
(async()=>{
 assert.deepEqual(tmdb.titleParts('EN - Star Trek: The Next Generation'),{title:'Star Trek: The Next Generation',year:''});
 assert.deepEqual(tmdb.titleParts('P+ - Star Trek: The Next Generation (1987)'),{title:'Star Trek: The Next Generation',year:'1987'});
 assert.deepEqual(tmdb.titleParts('AMZ - Stargate SG-1 (1997) (CA)'),{title:'Stargate SG-1',year:'1997'});
 assert.equal(tmdb.matchResult([{name:'Show',first_air_date:'1997-01-01'},{name:'Show',first_air_date:'2000-01-01'}],'Show','1997','tv').first_air_date,'1997-01-01');
 assert.equal(tmdb.matchResult([{name:'Show'},{name:'Show'}],'Show','','tv'),null);
 assert.equal(await tmdb.enrich('tv','Show','1997'),null);
 assert.deepEqual(settings.save({enabled:true,token:'test-token'}),{enabled:true,configured:true});
 let calls=0;
 global.fetch=async(url,opts)=>{calls++;assert.equal(opts.headers.Authorization,'Bearer test-token');const p=new URL(url).pathname;return {ok:true,json:async()=>p.includes('/search/')?{results:[{id:42,name:'Show',first_air_date:'1997-01-01'}]}:p.includes('/season/')?{episodes:[{episode_number:1,overview:'Pilot synopsis',still_path:'/pilot.jpg'}]}:{id:42,name:'Show',credits:{cast:[{name:'Actor',character:'Hero',profile_path:'/actor.jpg'}]}}};};
 const result=await tmdb.enrich('tv','Show','1997',1);
 assert.equal(result.castMembers[0].photo,'https://image.tmdb.org/t/p/w185/actor.jpg');
 assert.equal(result.castMembers[0].role,'Hero');
 assert.equal(result.episodes[0].description,'Pilot synopsis');
 assert.equal(result.episodes[0].poster,'https://image.tmdb.org/t/p/w500/pilot.jpg');
 const aggregate=tmdb.details({credits:{cast:[{id:1,name:'Actor',character:'Hero'}]},aggregate_credits:{cast:[{id:1,name:'Actor',profile_path:'/actor.jpg',roles:[{character:'Hero'}]},{id:2,name:'Guest',profile_path:'/guest.jpg',roles:[{character:'Guest role'}]}]}});
 assert.equal(aggregate.castMembers.length,2);
 assert.equal(aggregate.castMembers[0].photo,'https://image.tmdb.org/t/p/w185/actor.jpg');
 assert.equal(aggregate.castMembers[1].role,'Guest role');
 assert.equal(tmdb.details({aggregate_credits:{cast:[{name:'Only aggregate',profile_path:'/only.jpg'}]}}).castMembers[0].photo,'https://image.tmdb.org/t/p/w185/only.jpg');
 const count=calls;await tmdb.enrich('tv','Show','1997',1);assert.equal(calls,count);
 settings.save({enabled:false});assert.equal(await tmdb.enrich('tv','Show','1997'),null);
 const context=vm.createContext({window:{},NodeCastUrl:{image:value=>value||'placeholder'}});vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/js/components/MovieMetadata.js'),'utf8'),context);
 const meta={title:'Show',description:'Provider synopsis'};assert.equal(context.window.MovieMetadata.merge(meta,null),meta);assert.equal(context.window.MovieMetadata.merge(meta,{description:'Other',castMembers:result.castMembers}).description,'Provider synopsis');
 vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/js/components/SeriesMetadata.js'),'utf8'),context);
 const Movie=context.window.MovieMetadata, Series=context.window.SeriesMetadata;
 assert.equal(Series.episodeTitle('P+ - Star Trek: Discovery - S01E02 - Battle at the Binary Stars','P+ - Star Trek: Discovery (2017)'), 'Battle at the Binary Stars');
 assert.equal(Series.episodeTitle('Show 1x03: The Pilot','Show'), 'The Pilot');
 assert.equal(Series.episodeTitle('Episode 7 - A New Hope','Show'), 'A New Hope');
 assert.equal(Series.episodeTitle('The 100','Show'), 'The 100');
 assert.equal(Series.episode({episode_num:2,title:'Show - S01E02'},'Show').title,'Episode 2');
 const ep=Series.episode({episode_num:2,title:'Episode 2',info:{movie_image:'provider.jpg',plot:'Provider synopsis'}},'Show');
 const merged=Series.mergeEpisode(ep,{title:'Named Episode',poster:'tmdb.jpg',description:'TMDB synopsis',releaseDate:'2020-01-01'});
 assert.equal(merged.title,'Named Episode');
 assert.equal(merged.description,'Provider synopsis');
 assert.equal(merged.poster,'provider.jpg');
 assert.equal(merged.posterFallback,'tmdb.jpg');
 assert.equal(merged.releaseDate,'2020-01-01');
 assert.equal(Movie.merge({poster:'provider.jpg'},{poster:'tmdb.jpg'}).posterFallback,'tmdb.jpg');
 assert.equal(Series.mergeEpisode({...ep,title:'Provider title'},{title:'TMDB title'}).title,'Provider title');
 // Artwork can fail before enrichment, after enrichment, or not at all.
 const img={};
 Movie.setArtwork(img,'provider.jpg'); assert.equal(img.src,'provider.jpg');
 img.onerror(); assert.equal(img.src,'placeholder');
 Movie.setArtwork(img,'provider.jpg','tmdb.jpg'); assert.equal(img.src,'tmdb.jpg');
 img.onerror(); assert.equal(img.src,'placeholder'); img.onerror(); assert.equal(img.onerror,null);
 const pendingImg={};
 Movie.setArtwork(pendingImg,'provider.jpg');
 Movie.setArtwork(pendingImg,'provider.jpg','tmdb.jpg'); assert.equal(pendingImg.src,'provider.jpg');
 pendingImg.onerror(); assert.equal(pendingImg.src,'tmdb.jpg');
 const emptyImg={}; Movie.setArtwork(emptyImg,''); assert.equal(emptyImg.src,'placeholder');
 Movie.setArtwork(emptyImg,'tmdb.jpg'); assert.equal(emptyImg.src,'tmdb.jpg');
 await testStartupRecovery();
 await testArtworkAuthorization();
 console.log('TMDB matching, credentials, cast, episodes, caching, artwork fallback and proxy security passed');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>fs.rmSync(dir,{recursive:true,force:true}));

async function testArtworkAuthorization(){
 const dns=require('node:dns').promises;
 const outbound=require('../server/services/outboundSecurity');
 const urlSecurity=require('../server/services/urlSecurity');
 const originalLookup=dns.lookup;
 const policyModule={exports:{}};
 const mockRequire=name=>{
  if(name==='../db')return {sources:{getAll:async()=>[]}};
  if(name==='../db/sqlite')return {getDb:()=>({prepare:()=>({get:()=>undefined})})};
  if(name==='../config/security')return {jwtSecret:'test-only-secret'};
  if(name==='./outboundSecurity')return outbound;
  if(name==='./urlSecurity')return urlSecurity;
  return require(name);
 };
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../server/services/mediaAccess.js'),'utf8'),{require:mockRequire,module:policyModule,Buffer,URL});
 const access=policyModule.exports;
 const url='https://image.tmdb.org/t/p/w185/actor.jpg';
 try {
  // Real outbound IP policy with deterministic DNS, no external calls.
  dns.lookup=async(host)=>{assert.equal(host,'image.tmdb.org');return [{address:'8.8.8.8',family:4}];};
  for(const size of ['w185','w500','w780']) {
   const target=url.replace('w185',size);
   assert.equal(await access.authorizeMediaUrl(target,{fieldName:'Image URL'}),target);
  }
  for(const target of [url.replace('https:','http:'),url.replace('w185','original'),url.replace('image.tmdb.org','image.tmdb.org.evil.test'),url.replace('image.tmdb.org','image.tmdb.org@evil.test'),url.replace('image.tmdb.org','image.tmdb.org:8443'),url.replace('image.tmdb.org','user@image.tmdb.org'),url.replace('/actor.jpg','/../w185/actor.jpg'),url.replace('/actor.jpg','/%61ctor.jpg'),url.replace('/actor.jpg','/actor.svg'),url+'?x=1',url+'#x','https://api.themoviedb.org/3/authentication','https://unconfigured.example.test/a.jpg']){
   assert.equal(access.isTmdbArtworkUrl(target),false,target);
   await assert.rejects(access.authorizeMediaUrl(target,{fieldName:'Image URL'}),e=>e.statusCode===403,target);
  }
  await assert.rejects(access.authorizeMediaUrl(url,{fieldName:'Media URL'}),e=>e.statusCode===403);
  dns.lookup=async()=>[{address:'10.0.0.1',family:4}];
  await assert.rejects(access.authorizeMediaUrl(url,{fieldName:'Image URL'}),e=>e.statusCode===403);
 } finally {dns.lookup=originalLookup;}
 // TMDB route uses rejectRedirects; exercise actual HTTP redirect handling.
 const http=require('node:http');
 const previous=process.env.ALLOW_LOCAL_MEDIA_URLS;
 process.env.ALLOW_LOCAL_MEDIA_URLS='true';
 let hits=0;
 const server=http.createServer((req,res)=>{
  if(req.url==='/redirect'){res.writeHead(302,{Location:'/image'});res.end();}
  else {hits++;res.end('ok');}
 });
 try{
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const base='http://127.0.0.1:'+server.address().port;
  const policy={fieldName:'Image URL',allowPrivateHosts:[base]};
  await assert.rejects(outbound.fetchWithPolicy(base+'/redirect',{}, {...policy,rejectRedirects:true}),e=>e.statusCode===403);
  assert.equal(hits,0);
  const response=await outbound.fetchWithPolicy(base+'/redirect',{},policy);
  assert.equal(await response.text(),'ok');
  assert.equal(hits,1);
 } finally {
  if(previous===undefined)delete process.env.ALLOW_LOCAL_MEDIA_URLS;else process.env.ALLOW_LOCAL_MEDIA_URLS=previous;
  await new Promise(resolve=>server.close(resolve));
 }
}

async function testStartupRecovery(){
 const source=fs.readFileSync(path.join(__dirname,'../public/js/pages/WatchPage.js'),'utf8');
 assert.match(source,/reportBrowserPlaybackPath\(looksLikeHls \? 'native_hls' : 'direct_media', diagnosticPlayId\);\s*this.video.src = finalUrl;\s*this.armStartupRecovery\(url, diagnosticPlayId, 0\);/);
 const deadlines=[]; const ctx=vm.createContext({window:{},setTimeout:(fn,ms)=>{deadlines.push(ms);return 1;},clearTimeout:()=>{}});
 vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/js/pages/WatchPage.js'),'utf8')+'\nthis.TestWatch=WatchPage;',ctx);
 const p=Object.create(ctx.TestWatch.prototype);
 const modes=[],software=[];
 Object.assign(p,{contentType:'series',_diagnosticPlayId:1,video:{currentTime:0,pause(){},removeAttribute(){},load(){}},getCurrentPlaybackTime:()=>0,stopTranscodeSession:async()=>{},showLoading(){},hideLoading(){},updateTranscodeStatus(){},startTranscodeSession:async(url,opts)=>{modes.push(opts.videoMode);software.push(opts.recoverySoftware);return 'playlist';},playHls(){}});
 p.armStartupRecovery('stream',1,0);
 await p.recoverStartup(p.startupRecovery);
 await p.recoverStartup(p.startupRecovery);
 await p.recoverStartup(p.startupRecovery);
 assert.deepEqual(modes,['copy','encode']);assert.deepEqual(software,[false,true]);assert.deepEqual(deadlines.slice(0,3),[10000,45000,45000]);assert.equal(p.startupRecovery,null);
 p.armStartupRecovery('stream',1,0);p.video.currentTime=2;
 await p.recoverStartup(p.startupRecovery);assert.equal(p.startupRecovery,null);
 p.armStartupRecovery('stream',1,0);const stale=p.startupRecovery;p.cancelStartupRecovery();await p.recoverStartup(stale);assert.equal(modes.length,2);
 p.video.canPlayType=mime=>mime.includes('avc1')||mime==='video/mp4'?'probably':'';
 assert.equal(p.vodCompatibilityMode('https://example.com/a.mp4',{video:'h264',audio:'aac'}),null);
 assert.equal(p.vodCompatibilityMode('https://example.com/a.mkv',{video:'h264'}),'copy');
 assert.equal(p.vodCompatibilityMode('https://example.com/a.mp4',{video:'hevc'}),'encode');
 assert.equal(p.vodCompatibilityMode('https://example.com/a.mp4',null),null);
 p.video.currentTime=0;p.video.error={code:4};
 p.armStartupRecovery('stream',1,0);
 const immediate=p.startupRecovery;
 p.recoverDirectMediaError();p.recoverDirectMediaError();
 await p.recoverStartup(immediate);
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(modes.length,3);
 assert.equal(p.startupRecovery.stage,1);
 p.cancelStartupRecovery();
 p.contentType='channel';p.armStartupRecovery('stream',1,0);assert.equal(p.startupRecovery,null);
}

{
 const WatchProgress=require('../public/js/components/WatchProgress');
 assert.equal(WatchProgress.percent({progress:45,duration:100}),45);
 assert.equal(WatchProgress.watched({progress:90,duration:100}),true);
 assert.equal(WatchProgress.watched({progress:89,duration:100}),false);
 assert.equal(WatchProgress.resume({progress:45,duration:100}),45);
 assert.equal(WatchProgress.resume({progress:95,duration:100}),0);
 assert.equal(WatchProgress.watched({data:{manualWatched:true}}),true);
 assert.notEqual(WatchProgress.key(1,'movie',42),WatchProgress.key(2,'movie',42));
 assert.notEqual(WatchProgress.key(1,'movie',42),WatchProgress.key(1,'episode',42));
}

async function testSeasonWatchCounters(){
 const WatchProgress=require('../public/js/components/WatchProgress');
 const VodVariants=require('../public/js/components/VodVariants');
 const ctx=vm.createContext({window:{},WatchProgress,VodVariants});
 vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/js/pages/SeriesPage.js'),'utf8')+'\nthis.TestSeries=SeriesPage;',ctx);
 const p=Object.create(ctx.TestSeries.prototype);
 p.currentSeries={sourceId:1,series_id:10,name:'Fixture'};
 p.currentSeriesInfo={episodes:{1:[1,2,3].map(id=>({id,episode_num:id}))}};
 const rows=[1,2,3].map((id,i)=>({dataset:{sourceId:'1',episodeId:String(id),episodeIndex:String(i)},querySelector:()=>({innerHTML:''})}));
 const label={textContent:''};
 p.seasonsContainer={querySelectorAll:()=>[{dataset:{season:'1'},querySelectorAll:()=>rows,querySelector:()=>label}]};
 p.watchProgress=new Map([[WatchProgress.key(1,'episode',1),{progress:95,duration:100}],[WatchProgress.key(1,'episode',2),{progress:40,duration:100}],[WatchProgress.key(2,'episode',3),{data:{manualWatched:true}}]]);
 // Season counts must work even when the optional details summary is absent.
 p.updateSeasonWatchedCounts();assert.equal(label.textContent,' · 1/3 watched');
 const summary={textContent:''};p.detailsPanel={querySelector:selector=>{assert.equal(selector,'#series-progress-summary');return summary;}};
 p.updateSeasonWatchedCounts();assert.equal(summary.textContent,'1 of 3 episodes watched');
 p.watchProgress.set(WatchProgress.key(1,'episode',2),{data:{manualWatched:true}});
 p.updateSeasonWatchedCounts();assert.equal(label.textContent,' · 2/3 watched');assert.equal(summary.textContent,'2 of 3 episodes watched');
 p.watchProgress.delete(WatchProgress.key(1,'episode',1));
 p.updateSeasonWatchedCounts();assert.equal(label.textContent,' · 1/3 watched');assert.equal(summary.textContent,'1 of 3 episodes watched');
 p.detailsPanel={querySelector:()=>null};p.updateSeasonWatchedCounts();assert.equal(label.textContent,' · 1/3 watched');
}
testSeasonWatchCounters().catch(error=>{console.error(error);process.exitCode=1;});
