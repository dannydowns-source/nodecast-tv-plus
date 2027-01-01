'use strict';
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path');
const root=path.resolve(__dirname,'../public');
(async()=>{
 const browser=await chromium.launch({headless:true});
 try{
 const page=await browser.newPage({viewport:{width:1000,height:800},reducedMotion:'reduce'});
 await page.setContent('<div id="page-home" style="width:100%;max-width:900px"><div></div></div>');
 for(const css of ['main.css','workspace.css','home-refinement.css'])await page.addStyleTag({path:path.join(root,'css',css)});
 for(const js of ['components/WorkspacePreferences.js','pages/HomePage.js','components/RemoteNavigation.js'])await page.addScriptTag({path:path.join(root,'js',js)});
 await page.evaluate(()=>{
  window.app={currentPage:'home',workspace:{read:()=>NodeCastWorkspace.defaults()},navigationSettings:{},pages:{settings:{switchTab(t){window.tab=t;}}},navigateTo(p){window.destination=p;}};
  window.home=new HomePage(app);home.renderLayout();
  for(const list of document.querySelectorAll('.horizontal-scroll')){list.style.scrollSnapType='none';list.style.scrollBehavior='auto';list.replaceChildren(...Array.from({length:20},(_,i)=>{const b=document.createElement('button');b.className='dashboard-card';b.textContent='Card '+i;b.style.height='80px';return b;}));}
 });
 assert.equal(await page.locator('[data-home-section]').count(),6);
 assert.equal(await page.locator('#continue-watching-section .section-header #customize-home').count(),1);
 assert.equal(await page.locator('.scroll-arrow').count(),12);
 assert(await page.locator('[data-home-section]').evaluateAll(rows=>rows.every(r=>parseFloat(getComputedStyle(r).borderBottomWidth)>0)));
 const row=page.locator('#continue-watching-section'),list=row.locator('.horizontal-scroll'),left=row.locator('.scroll-left'),right=row.locator('.scroll-right');
 assert.equal(await list.evaluate(el=>getComputedStyle(el).scrollbarWidth),'none');
 await page.waitForFunction(()=>document.querySelector('#continue-watching-section .scroll-right').getAttribute('aria-disabled')==='false');
 assert.equal(await left.getAttribute('aria-disabled'),'true');
 await right.click();await page.waitForFunction(()=>{const el=document.querySelector('#continue-watching-list');return el.scrollLeft>=Math.min(el.scrollWidth-el.clientWidth,Math.max(100,el.clientWidth*.85))-2;});
 await page.waitForFunction(()=>document.querySelector('#continue-watching-section .scroll-left').getAttribute('aria-disabled')==='false');
 await left.focus();await left.evaluate(el=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'Select',bubbles:true,cancelable:true})));await page.waitForFunction(()=>document.querySelector('#continue-watching-list').scrollLeft<=2);
 await list.evaluate(el=>{el.scrollLeft=el.scrollWidth;});await page.waitForFunction(()=>document.querySelector('#continue-watching-section .scroll-right').getAttribute('aria-disabled')==='true');
 await right.focus();await page.keyboard.press('ArrowLeft');assert.notEqual(await page.evaluate(()=>document.activeElement.className),'scroll-arrow scroll-right');
 await list.evaluate(el=>{el.replaceChildren();});await page.waitForFunction(()=>document.querySelector('#continue-watching-section .scroll-left').getAttribute('aria-disabled')==='true');
 await page.evaluate(()=>{app.workspace.read=()=>{const s=NodeCastWorkspace.defaults();s.sections[0].visible=false;return s;};home.renderLayout();});
 assert.equal(await page.locator('[data-home-section="favorites"] #customize-home').count(),1);
 await page.locator('#customize-home').click();assert.deepEqual(await page.evaluate(()=>[window.destination,window.tab]),['settings','preferences']);
 await page.evaluate(()=>{app.navigationSettings.visibleTabs={live:false,movies:false,series:false};home.renderLayout();});
 assert.equal(await page.locator('.home-toolbar:not([hidden]) #customize-home').count(),1);
 await page.evaluate(()=>{home.hide();});assert.equal(await page.locator('.scroll-arrow').count(),0);
 console.log('Home refinement browser layout, focus, dynamic content and customization passed');
 }finally{await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
