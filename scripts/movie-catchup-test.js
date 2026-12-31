'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
function load(ctx,path){vm.runInContext(fs.readFileSync(path,'utf8'),ctx);}
async function main(){
 const element=()=>({append(){},replaceChildren(v){this.rendered=v;},style:{},addEventListener(){},showModal(){this.open=true;}});
 const ctx=vm.createContext({window:{},document:{createElement:element,body:{append(){}}},URLSearchParams,API:{request:async(_,url)=>{if(url.includes('vod_info'))throw Error('provider unavailable');return {data:{description:'Fallback synopsis'}};}}});
 load(ctx,'public/js/components/MovieMetadata.js');load(ctx,'public/js/pages/MoviesPage.js');
 ctx.MovieMetadata=ctx.window.MovieMetadata;let rendered;ctx.MovieMetadata.renderDetails=m=>{rendered=m;return m;};
 await ctx.window.MoviesPage.prototype.showMovieDetails.call({}, {name:'AMZ - Film',sourceId:1,stream_id:2});
 assert.equal(rendered.description,'Fallback synopsis','TMDB fallback must run despite provider error');
 const m=ctx.MovieMetadata.normalize({name:'Film',description:'Catalogue synopsis'}, {movie_data:{director:'Director',genre:'Comedy'}});
 assert.equal(m.description,'Catalogue synopsis');assert.equal(m.directors,'Director');assert.equal(m.genres,'Comedy');
 load(ctx,'public/js/pages/WatchPage.js');
 const movie={type:'movie',id:2,title:'AMZ - Film',sourceId:1};
 const watch=Object.create(ctx.window.WatchPage.prototype);
 Object.assign(watch,{content:movie,contentTitleEl:{},descriptionEl:{},yearEl:{},ratingEl:{},posterEl:{}});
 await watch.refreshMovieDetails(movie);assert.equal(watch.descriptionEl.textContent,'Fallback synopsis');
 let complete;ctx.API.request=async()=>new Promise(resolve=>complete=resolve);
 const old=watch.refreshMovieDetails(movie);watch.content={type:'series'};watch.descriptionEl.textContent='Series intact';complete({info:{plot:'Stale movie'}});
 await old;assert.equal(watch.descriptionEl.textContent,'Series intact');
 const merged=ctx.MovieMetadata.merge({description:'Provider plot'},{description:'External',directors:'Director',genres:'Comedy'},{movie:true});
 assert.equal(merged.description,'Provider plot');assert.equal(merged.directors,'Director');assert.equal(merged.genres,'Comedy');
 console.log('Movie modal and watch-page fallback, stale-response guard and metadata merge passed');
}
main().catch(e=>{console.error(e);process.exitCode=1;});

async function catchup(){
 const policy=require('../public/js/components/CatchupPolicy');
 const {resolveXtreamArchive}=require('../server/services/xtreamCatchup');
 const now=Date.parse('2026-12-31T12:00:00Z'),start=now-3600000,end=start+1800000;
 const source={type:'xtream',url:'https://provider.example',username:'u/a',password:'p?x'};
 const make=(data)=>({source,channel:{item_id:'9',data:JSON.stringify(data)}});
 const authorize=async url=>url;
 assert.equal(policy.capability({sourceType:'xtream',name:'Cinema ◉'}).days,1);
 assert.equal(policy.capability({sourceType:'xtream',name:'Cinema .'}).kind,'inferred');
 assert.equal(policy.capability({sourceType:'xtream',name:'Cinema ◉',tv_archive:0}).days,0);
 assert.equal(policy.capability({sourceType:'xtream',tv_archive:1,tv_archive_duration:7},{days:2}).days,2);
 assert.equal(policy.capability({sourceType:'xtream',tv_archive:1,tv_archive_duration:7},{disabled:true}).days,0);
 assert.equal(policy.zoneOffset('America/Edmonton',Date.parse('2026-01-01')), -420);
 assert.equal(policy.zoneOffset('America/Edmonton',Date.parse('2026-07-01')), -360);
 assert.equal(await resolveXtreamArchive(make({name:'Cinema ◉'}),{startAt:start,endAt:end,offsetMinutes:-420},now,authorize),'https://provider.example/timeshift/u%2Fa/p%3Fx/30/2026-12-31:04:00/9.ts');
 await assert.rejects(resolveXtreamArchive(make({name:'Cinema ◉'}),{startAt:now-2*policy.DAY,endAt:now-policy.DAY},now,authorize));
 await assert.rejects(resolveXtreamArchive(make({name:'No archive'}),{startAt:start,endAt:end},now,authorize));
 assert.match(await resolveXtreamArchive(make({name:'No archive'}),{startAt:start,endAt:end,manualDays:3},now,authorize),/timeshift/);
 const {parse}=require('../server/services/m3uParser');
 const parsed=await parse('#EXTM3U\n#EXTINF:-1 tvg-id="cinema" catchup="append" catchup-days="3" catchup-source="?start={utc}&duration={duration}",Cinema\nhttps://provider.example/live.ts\n');
 const ch=parsed.channels[0];assert.equal(ch.catchupMode,'append');assert.equal(ch.catchupDays,'3');
 const m3u={source:{type:'m3u'},channel:{stream_url:ch.url,data:JSON.stringify(ch)}};
 assert.equal(await resolveXtreamArchive(m3u,{startAt:start,endAt:end},now,authorize),'https://provider.example/live.ts?start='+start/1000+'&duration=1800');
 const malicious={...m3u,channel:{...m3u.channel,data:JSON.stringify({...ch,catchupMode:'default',catchupSource:'http://169.254.169.254/?start={utc}'})}};
 await assert.rejects(resolveXtreamArchive(malicious,{startAt:start,endAt:end},now,authorize));
 await assert.rejects(resolveXtreamArchive(m3u,{startAt:start,endAt:now+1},now,authorize));
 const storage=new Map(),calls=[];
 const ctx=vm.createContext({window:{},Intl,Date,URL,localStorage:{getItem:k=>storage.get(k)},escapeHtml:s=>String(s)});
 load(ctx,'public/js/components/CatchupPolicy.js');load(ctx,'public/js/components/EpgGuide.js');load(ctx,'public/js/pages/Guide.js');
 const guide=Object.create(ctx.window.EpgGuide.prototype);
 const channel={sourceId:1,streamId:'9',sourceType:'xtream',name:'Cinema ◉'};
 const n=Date.now(),st=n-3600000,et=n-1800000;
 ctx.window.app={pages:{guide:{playArchive:(...args)=>{calls.push(args);}}}};
 guide.playArchive(channel,st,et,'Film');assert.equal(calls.length,1);assert.equal(calls[0][1].startAt,st);
 guide.playArchive(channel,st,n+60000,'Future');assert.equal(calls.length,1);
 guide.pixelsPerMinute=1;assert.match(guide.renderProgrammes([{start:new Date(st).toISOString(),stop:new Date(et).toISOString(),title:'Movie'}],new Date(st),new Date(et),channel),/catchup/);
 const page=new ctx.window.GuidePage({currentPage:'guide',player:{play:async(...args)=>calls.push(args)}});page.mountPreview=()=>{};
 await page.playArchive(channel,{startAt:st,endAt:et},'Film');assert.equal(calls.at(-1)[0].type,'archive');assert.equal(calls.at(-1)[1],null);
 guide.timeOffset=0;guide.render=()=>{};guide.fetchEpgData=async(_force,range)=>calls.push(range);await guide.navigate(-48);assert.equal(guide.timeOffset,-48);assert.ok(calls.at(-1)<n-policy.DAY);
 console.log('Catch-up detection, provider URL isolation, timezone, expiry, guide navigation and archive dispatch tests passed');
}
catchup().catch(e=>{console.error(e);process.exitCode=1;});

function historicalGuide(){
 const {DatabaseSync}=require('node:sqlite');
 const db=new DatabaseSync(':memory:');
 try{
  db.exec('CREATE TABLE epg_programs(channel_id TEXT,source_id INTEGER,start_time INTEGER,end_time INTEGER,title TEXT,description TEXT,data TEXT); CREATE TEMP TABLE epg_channels_staging(run_id TEXT,source_id INTEGER,item_id TEXT); CREATE TEMP TABLE epg_programs_staging(run_id TEXT,source_id INTEGER,channel_id TEXT,start_time INTEGER,end_time INTEGER,title TEXT,description TEXT,data TEXT);');
  const now=Date.parse('2026-12-31T12:00:00Z'),day=86400000;
  const insert=db.prepare('INSERT INTO epg_programs VALUES(?,?,?,?,?,?,?)');
  for(const [id,start,end,title] of [['c',now-day,now-day+1000,'keep'],['c',now-31*day,now-31*day+1000,'old'],['c',now+1000,now+2000,'future'],['c',now-20000,now-10000,'replace'],['removed',now-day,now-day+1000,'removed']])insert.run(id,1,start,end,title,'','{}');
  db.prepare('INSERT INTO temp.epg_channels_staging VALUES(?,?,?)').run('r',1,'c');
  db.prepare('INSERT INTO temp.epg_programs_staging VALUES(?,?,?,?,?,?,?,?)').run('r',1,'c',now-20000,now-10000,'corrected','','{}');
  const code=fs.readFileSync('server/services/syncService.js','utf8');
  const sql=code.match(/db\.prepare\(\x60(DELETE FROM epg_programs WHERE source_id = \? AND \([\s\S]+?\))\x60\)\.run\(sourceId,historyStart/)[1];
  db.prepare(sql).run(1,now-30*day,now,'r',1,'r',1);
  assert.deepEqual(db.prepare('SELECT title FROM epg_programs').all().map(r=>r.title),['keep']);
  const ctx={module:{exports:{}},require:()=>({getDb:()=>({prepare:sql=>({all(...args){return sql.includes('FROM epg_programs')?db.prepare(sql).all(...args):[];}})})}),Date};
  vm.runInNewContext(fs.readFileSync('server/services/epgGuideData.js','utf8'),ctx);
  const guide=ctx.module.exports;assert.equal(guide.getFullGuide(1,now,now-day).programmes[0].title,'keep');
  assert.throws(()=>guide.getFullGuide(1,now,now-32*day),/outside/);
  console.log('Historical guide storage pruning, replacement and bounded date query passed');
 }finally{db.close();}
}
historicalGuide();
