'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright');
const dir=path.join(__dirname,'../public');
const read=name=>fs.readFileSync(path.join(dir,name),'utf8');
(async()=>{
 const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_EXECUTABLE_PATH?{executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH}:{})});
 try{
 const page=await browser.newPage({viewport:{width:1440,height:900}});
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 const index=read('index.html');
 const movie=index.slice(index.indexOf('<div id="page-movies"'),index.indexOf('<!-- Settings Page -->'));
 // Render real catalogue markup and CSS, with deterministic provider and history fixtures.
 await page.route('http://nodecast.test/**',route=>{
    if(route.request().url()==='http://nodecast.test/')return route.fulfill({contentType:'text/html',body:'<!doctype html><html><head><style>'+read('css/main.css')+'\n'+read('css/vod-browse.css')+'\n'+read('css/refinement-2963.css')+'\n'+read('css/home-refinement.css')+'\n.page.active{height:100vh}</style></head><body><div id="page-home" class="page"></div>'+movie+'</body></html>'});
    return route.fulfill({status:404,body:''});
 });
 await page.goto('http://nodecast.test/');
 await page.addScriptTag({content:`window.Icons={star:'★',play:'▶',favorite:'♥',favoriteOutline:'♡',chevronDown:'▼'};
 window.NodeCastUrl={image:()=>''};
 window.calls=[];window.historyRows=[{source_id:1,item_type:'episode',item_id:102,progress:120,duration:600,data:{}}];
 window.API={request:async(method,url)=>{if(url.startsWith('/history'))return historyRows;if(url.includes('vod_info'))return {info:{plot:'Provider metadata'}};return null;},
 favorites:{getAll:async()=>[]},sources:{getAll:async()=>[{id:1,name:'First',type:'xtream',enabled:true},{id:2,name:'Second',type:'xtream',enabled:true}],isVisibleIn:()=>true},
 channels:{getHidden:async()=>[]},proxy:{xtream:{vodCategories:async()=>[{category_id:7,category_name:'Drama'}],seriesCategories:async()=>[{category_id:7,category_name:'Drama'}],
 vodStreams:async(id,cat)=>{calls.push(['movie',id,cat]);return [{stream_id:11,name:'Movie '+id,plot:'A safe catalogue description',year:2025,rating:'8',category_id:7}]},
 series:async(id,cat)=>{calls.push(['series',id,cat]);return [{series_id:12,name:'Series '+id,plot:'A series description',year:2025,category_id:7}]},
 seriesInfo:async()=>({info:{plot:'Provider series description'},episodes:{1:[{id:101,episode_num:1,title:'Start',info:{plot:'First episode'}}],2:[{id:102,episode_num:1,title:'Continue',info:{plot:'Second season'}}]}})}}};
 window.CategoryPreferences=class{apply(items){return items;}};
 window.activate=id=>{document.querySelectorAll('.page').forEach(x=>x.classList.toggle('active',x.id==='page-'+id));app.currentPage=id;};
 window.app={currentPage:'movies',pages:{watch:{playVariants:async()=>{}}},navigateTo:activate};`});
 for(const name of ['js/htmlEscape.js','js/components/WatchProgress.js','js/components/VodVariants.js','js/components/MovieMetadata.js','js/components/SeriesMetadata.js','js/components/VodBrowse.js','js/components/WorkspacePreferences.js','js/pages/MoviesPage.js','js/pages/SeriesPage.js','js/pages/HomePage.js','js/components/RemoteNavigation.js'])await page.addScriptTag({path:path.join(dir,name)});
 await page.evaluate(async()=>{localStorage.setItem('nodecast-browse-layout-movie','list');localStorage.setItem('nodecast-browse-layout-series','list');MovieMetadata.enrich=async()=>null;window.movies=new MoviesPage(app);window.series=new SeriesPage(app);activate('movies');await movies.show();});
 await page.locator('#movies-grid .movie-card').first().waitFor();
 assert.equal(await page.locator('#movies-grid .movie-card').count(),2);
 assert.equal(await page.locator('#page-movies [data-vod-layout="list"]').count(),0);
 assert.equal(await page.locator('#movies-grid').evaluate(el=>el.classList.contains('vod-list-layout')),false);
 assert.equal(await page.locator('#movies-grid .poster-watch-toggle').first().textContent(),'Unwatched');
 for(const width of [1440,1024,768,390]){
  await page.setViewportSize({width,height:800});
  const box=await page.locator('#movies-grid .movie-card').first().boundingBox();
  const parent=await page.locator('#movies-grid').boundingBox();
  assert.ok(box.width>0&&box.x>=parent.x-1&&box.x+box.width<=parent.x+parent.width+1,'poster card overflow '+width);
 }
 await page.locator('#movies-category-select').selectOption('2:7');
 await page.waitForFunction(()=>!movies.isLoading&&movies.filteredMovies.length===1);
 assert.equal(await page.locator('#movies-grid .movie-card').getAttribute('data-source-id'),'2');
 assert.deepEqual(await page.evaluate(()=>calls.at(-1)),['movie',2,'7']);
 await page.evaluate(async()=>{activate('series');await series.show()});
 assert.equal(await page.locator('#series-grid').evaluate(el=>el.classList.contains('vod-list-layout')),false);
 assert.equal(await page.locator('#page-series [data-vod-layout="list"]').count(),0);
 await page.locator('#series-category-select').selectOption('1:7');
 await page.waitForFunction(()=>!series.isLoading&&series.filteredSeries.length===1);
 assert.deepEqual(await page.evaluate(()=>calls.at(-1)),['series',1,'7']);
 const card=page.locator('#series-grid .series-card');
 await card.focus();await page.keyboard.press('Enter');
 const resume=page.locator('.series-resume');await resume.waitFor({state:'visible'});
 const first=page.locator('[data-season="1"] .season-header'),second=page.locator('[data-season="2"] .season-header');
 assert.equal(await first.getAttribute('aria-expanded'),'false');
 assert.equal(await second.getAttribute('aria-expanded'),'true');
 await first.focus();await page.keyboard.press('Enter');
 assert.equal(await first.getAttribute('aria-expanded'),'true');
 await page.evaluate(()=>{window.played=null;series.playEpisode=row=>{window.played=row.dataset.episodeId;};});
 await resume.click();assert.equal(await page.evaluate(()=>played),'102');
 await page.locator('.series-back-btn').click();
 assert.equal(await page.evaluate(()=>document.activeElement.dataset.seriesId),'12');
 assert.equal(await page.evaluate(()=>VodBrowse.read('movie',localStorage)),'poster');
 assert.equal(await page.evaluate(()=>VodBrowse.read('series',localStorage)),'poster');
 // exact-index binding for records sharing a provider ID; actual home renderer.
 await page.evaluate(async()=>{activate('home');window.home=new HomePage(app);home.renderLayout();window.chosen=null;home.playItem=item=>{window.chosen=item.source_id;};home.renderHistory([{source_id:1,item_type:'movie',item_id:11,data:{title:'One'},progress:5,duration:10},{source_id:2,item_type:'movie',item_id:11,data:{title:'Two'},progress:5,duration:10}]);});
 await page.locator('#continue-watching-list .dashboard-card').nth(1).focus();await page.keyboard.press('Enter');assert.equal(await page.evaluate(()=>chosen),2);
 assert.deepEqual(errors,[]);
 console.log('VOD browser: four viewport poster layouts, migrated preferences, provider categories, remote season focus, resume and history identity passed.');
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});

