'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright');
const root=path.join(__dirname,'../public');
const read=p=>fs.readFileSync(path.join(root,p),'utf8');
(async()=>{
 const browser=await chromium.launch({headless:true});
 try{
 const page=await browser.newPage({viewport:{width:1280,height:720},reducedMotion:'reduce'});
 const html=read('index.html');
 const body=html.slice(html.indexOf('<body>')+6,html.indexOf('<!-- JavaScript -->'));
 await page.setContent('<style>'+['main.css','player-chrome.css','multiview.css','live-refinement.css'].map(p=>read('css/'+p)).join('\n')+'</style>'+body);
 await page.addScriptTag({path:path.join(root,'js/components/VideoPlayer.js')});
 await page.evaluate(async()=>{
  document.querySelectorAll('.page').forEach(p=>p.classList.toggle('active',p.id==='page-live'));
  const video=document.querySelector('#video-player'),canvas=document.createElement('canvas');canvas.width=640;canvas.height=360;
  const context=canvas.getContext('2d');const draw=()=>{context.fillStyle='#17c34a';context.fillRect(0,0,640,360);};draw();
  window.frameTimer=setInterval(draw,50);video.srcObject=canvas.captureStream(20);video.muted=true;await video.play();
  document.querySelector('#player-overlay').classList.add('hidden');document.querySelector('#player-controls-overlay').classList.remove('hidden');
  const player=Object.create(VideoPlayer.prototype);player.container=document.querySelector('#video-container');player.video=video;
  document.querySelector('#btn-fullscreen').onclick=()=>player.toggleFullscreen();window.testPlayer=player;
 });
 await page.locator('#btn-fullscreen').click();
 await page.waitForFunction(()=>document.fullscreenElement?.id==='video-container');
 await page.evaluate(()=>document.querySelector('#player-controls-overlay').classList.add('hidden'));
 await page.waitForFunction(()=>document.querySelector('#video-player').readyState>=2);
 const geometry=await page.evaluate(()=>{const r=document.querySelector('#video-player').getBoundingClientRect();return {w:r.width,h:r.height,vw:innerWidth,vh:innerHeight};});
 assert(geometry.w>=geometry.vw-2&&geometry.h>=geometry.vh-2,'Fullscreen video does not cover viewport');
 // Verify a real decoded canvas-backed video frame is visible in the screenshot,
 // rather than merely asserting the Fullscreen API or DOM state.
 const png=(await page.screenshot()).toString('base64');
 const pixel=await page.evaluate(async data=>{const image=new Image();image.src='data:image/png;base64,'+data;await image.decode();const c=document.createElement('canvas');c.width=image.width;c.height=image.height;const ctx=c.getContext('2d');ctx.drawImage(image,0,0);return Array.from(ctx.getImageData(Math.floor(c.width/2),Math.floor(c.height/2),1,1).data);},png);
 assert(pixel[1]>140&&pixel[1]>pixel[0]*2&&pixel[1]>pixel[2]*2,'Fullscreen video frame not visible: '+pixel);
 await page.evaluate(()=>window.testPlayer.toggleFullscreen());await page.waitForFunction(()=>!document.fullscreenElement);
 await page.evaluate(()=>{clearInterval(window.frameTimer);document.querySelector('#video-player').srcObject.getTracks().forEach(t=>t.stop());});
 console.log('Live fullscreen: visible video frame, full viewport and exit passed');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
