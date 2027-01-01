'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright');
(async()=>{
 const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_EXECUTABLE_PATH?{executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH}:{})});
 try{
 const page=await browser.newPage({viewport:{width:390,height:800}});
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 const css=fs.readFileSync(path.join(__dirname,'../public/css/vod-browse.css'),'utf8');
 await page.setContent('<style>'+css+'</style><button id="open">Recordings</button>');
 await page.addScriptTag({path:path.join(__dirname,'../public/js/components/RecordingLibrary.js')});
 await page.evaluate(()=>{
   window.NodeCastUrl={resolve:x=>x};
   window.calls=[];
   window.confirm=()=>true;
   window.rows=[{id:'a',title:'News',state:'completed',sizeBytes:1073741824,createdAt:1000,protected:false},{id:'b',title:'Sports',state:'scheduled',createdAt:2000},{id:'c',title:'Film',state:'failed',createdAt:3000},{id:'d',title:'Weather',state:'recording',createdAt:4000}];
   window.library=new RecordingLibrary({currentChannel:null},document.getElementById('open'));
   library.api=async(suffix='',method='GET',body)=>{
      calls.push([suffix,method,body]);
      if(suffix==='/storage')return {availablePercent:50,availableBytes:20*1073741824};
      if(method==='PATCH'){rows.find(r=>r.id==='a').protected=body.protected;return {};}
      if(method==='DELETE'){rows=rows.filter(r=>r.id!=='b');return {};}
      return rows.slice();
   };
 });
 await page.locator('#open').click();await page.locator('.recording-row').first().waitFor();
 assert.equal(await page.locator('.recording-row').count(),4);
 assert.equal(await page.locator('.recording-row').filter({hasText:'News'}).locator('small').innerText().then(x=>x.includes('1.00 GiB')),true);
 await page.getByLabel('Find recordings').fill('news');
 assert.equal(await page.locator('.recording-row').count(),1);
 let protect=page.getByRole('button',{name:'Protect',exact:true});
 await protect.focus();await protect.click();
 await page.getByRole('button',{name:'Unprotect',exact:true}).waitFor();
 assert.equal(await page.evaluate(()=>document.activeElement.dataset.action),'protection');
 assert.deepEqual(await page.evaluate(()=>calls.find(c=>c[1]==='PATCH')),['/a/protection','PATCH',{protected:true}]);
 await page.getByLabel('Find recordings').fill('');
 await page.getByLabel('Recording status').selectOption('protected');
 assert.equal(await page.locator('.recording-row').count(),1);
 assert.equal(await page.locator('.recording-row a').getAttribute('href'),'/api/recordings/a/media');
 await page.getByLabel('Recording status').selectOption('scheduled');
 await page.getByRole('button',{name:'Cancel schedule'}).click();
 await page.waitForFunction(()=>!library.busy&&library.list.textContent.includes('No matching'));
 assert.deepEqual(await page.evaluate(()=>calls.find(c=>c[1]==='DELETE').slice(0,2)),['/schedule/b','DELETE']);
 await page.getByLabel('Recording status').selectOption('failed');
 assert.equal(await page.locator('.recording-row a').count(),0);
 await page.getByRole('button',{name:'Close'}).click();
 assert.equal(await page.locator('dialog').evaluate(d=>d.open),false);
 assert.deepEqual(errors,[]);
 console.log('Recording browser: filters, metadata, owner API action wiring, protection focus and saved playback links passed.');
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
