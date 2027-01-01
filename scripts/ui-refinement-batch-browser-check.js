'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require('playwright');const root=path.join(__dirname,'../public');const read=p=>fs.readFileSync(path.join(root,p),'utf8');
(async()=>{
 const browser=await chromium.launch({headless:true});
 try{
 const page=await browser.newPage({viewport:{width:1440,height:900}});
 const html=read('index.html'),body=html.slice(html.indexOf('<body>')+6,html.indexOf('<!-- JavaScript -->'));
 await page.route('https://nodecast.test/ui',r=>r.fulfill({contentType:'text/html',body:'<!doctype html><html><body>'+body+'</body></html>'}));await page.goto('https://nodecast.test/ui');
 for(const css of ['main.css','guide.css','workspace.css','refinement-2963.css'])await page.addStyleTag({path:path.join(root,'css',css)});
 for(const js of ['components/EpgGuide.js','components/VodBrowse.js','components/VodVariants.js','components/WatchProgress.js'])await page.addScriptTag({path:path.join(root,'js',js)});
 await page.evaluate(()=>{
  window.activate=name=>document.querySelectorAll('.page').forEach(p=>p.classList.toggle('active',p.id==='page-'+name));activate('guide');
  window.CatchupPolicy={capability:()=>({days:2,kind:'advertised'}),eligible:(_,a,b,now)=>b<=now&&a>=now-172800000};
  window.guide=new EpgGuide();guide.render=()=>{};guide.startTime=new Date();guide.endTime=new Date(Date.now()+7200000);
  const channel={id:'a',sourceId:1,streamId:'a',name:'Channel A'};guide.filteredChannels=[{sourceChannel:channel,variants:[]}];
  const row=document.createElement('div');row.dataset.index='0';const prog=document.createElement('button');row.append(prog);document.querySelector('#epg-grid').append(row);
  window.chooseProgramme=(start,stop)=>{Object.assign(prog.dataset,{start:new Date(start).toISOString(),stop:new Date(stop).toISOString(),title:'Programme',description:'Description'});guide.selectProgramme(prog,row);};
  chooseProgramme(Date.now()-60000,Date.now()+60000);
 });
 assert(await page.locator('#epg-watch-now').isVisible());assert(await page.locator('#epg-record-now').isVisible());assert.equal(await page.locator('#epg-replay').count(),0);
 await page.evaluate(()=>chooseProgramme(Date.now()-120000,Date.now()-60000));assert(await page.locator('#epg-replay').isVisible());assert.equal(await page.locator('#epg-watch-now').count(),0);
 await page.evaluate(()=>chooseProgramme(Date.now()-259200000,Date.now()-172800000));assert.equal(await page.locator('#epg-replay').count(),0);
 await page.locator('#guide-settings-open').click();const check=page.locator('.guide-settings-dialog input');assert(await check.isChecked());await check.uncheck();assert.equal(await page.locator('#page-guide').getAttribute('data-channel-numbers'),'false');assert.equal(await page.evaluate(()=>localStorage.getItem('nodecast.guideChannelNumbers')),'false');await page.locator('.guide-settings-dialog').getByRole('button',{name:'Close',exact:true}).click();
 for(const name of ['movies','series']){
  await page.evaluate(name=>{activate(name);localStorage.setItem('nodecast-browse-layout-'+(name==='movies'?'movie':'series'),'list');VodBrowse.mount(name==='movies'?'movie':'series',document.querySelector('#'+name+'-grid'),document.querySelector('.'+name+'-controls'));VodVariants.controls(document.querySelector('#page-'+name+' .vod-group-host'),name==='movies'?'movie':'series',()=>{});},name);
  assert.equal(await page.locator('#'+name+'-grid').evaluate(el=>el.classList.contains('vod-list-layout')),false);
  assert.equal(await page.locator('#page-'+name+' .vod-layout-control').count(),0);
  const stack=await page.locator('#page-'+name+' .vod-source-stack').evaluate(el=>[...el.querySelectorAll('select')].map(x=>x.getBoundingClientRect().toJSON()));assert(stack[1].top>=stack[0].bottom-1);
  assert(await page.locator('#page-'+name+' .vod-group-host').getByText('Try Another Version if Playback Fails').isVisible());
 }
 await page.evaluate(()=>{activate('settings');document.querySelectorAll('#page-settings .tab-content').forEach(el=>el.classList.toggle('active',el.id==='tab-content'));});
 assert(await page.locator('#trakt-settings #movies-trakt-import').isVisible());assert.equal(await page.locator('#trakt-client-secret, #trakt-redirect-uri').count(),0);
 const x=await page.locator('#os-settings .os-credentials-grid label').evaluateAll(els=>els.map(el=>el.getBoundingClientRect().toJSON()));assert(Math.abs(x[0].top-x[1].top)<2&&x[1].left>x[0].left);
 await page.setViewportSize({width:390,height:844});const y=await page.locator('#os-settings .os-credentials-grid label').evaluateAll(els=>els.map(el=>el.getBoundingClientRect().toJSON()));assert(y[1].top>=y[0].bottom-1);
 console.log('Combined Guide, Movies, Series and Settings browser checks passed');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
