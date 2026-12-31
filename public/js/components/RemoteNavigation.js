/* Directional focus for keyboard and TV remotes; native form controls retain their keys. */
(function(){
'use strict';
const selector='button, a[href], input, select, textarea, [tabindex], [role="button"]';
function choose(origin, candidates, key){
 const horizontal=key==='ArrowLeft'||key==='ArrowRight', sign=key==='ArrowLeft'||key==='ArrowUp'?-1:1;
 let best=null,score=Infinity;
 for(const c of candidates){
  const forward=sign*(horizontal?c.x-origin.x:c.y-origin.y);
  if(forward<=1)continue;
  const cross=Math.abs(horizontal?c.y-origin.y:c.x-origin.x);
  const value=forward+cross*3;
  if(value<score){score=value;best=c;}
 }
 return best;
}
function cardKey(el){
 const card=el?.closest?.('[data-remote-card]');
 return card?JSON.stringify([card.dataset.sourceId,card.dataset.movieId??null,card.dataset.seriesId??null]):null;
}
function handle(e,doc=document){
 const focused=doc.activeElement, modal=doc.querySelector('dialog[open]');
 if(!e.defaultPrevented&&!e.repeat&&['Enter','Select'].includes(e.key)&&focused?.hasAttribute?.('data-remote-card')){
  e.preventDefault();focused.click();return;
 }
 if(!e.defaultPrevented&&['Escape','BrowserBack','GoBack'].includes(e.key)&&modal){
  e.preventDefault();modal.close();return;
 }
 if(!e.defaultPrevented&&!e.repeat&&['BrowserBack','GoBack','Escape'].includes(e.key)&&!focused?.closest?.('input,textarea,select,[contenteditable]')){
  const app=typeof window!=='undefined'?window.app:null;
  if(app?.currentPage==='watch'){const back=doc.getElementById('watch-back-btn');if(back){e.preventDefault();back.click();return;}}
  if(app?.currentPage==='series'){const back=doc.querySelector('.series-back-btn');if(back?.getClientRects().length){e.preventDefault();back.click();return;}}
  if(app&&app.currentPage!=='home'){e.preventDefault();app.navigateTo('home');return;}
 }
 if(e.defaultPrevented||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key))return;
 const current=doc.activeElement,dialog=doc.querySelector('dialog[open]');
 if(current?.closest?.('input,select,textarea,[contenteditable]'))return;
 const scope=dialog||doc;
 const visible=el=>!el.disabled&&el.tabIndex>=0&&!el.closest('[inert],[aria-hidden="true"]')&&el.getClientRects().length&&getComputedStyle(el).visibility==='visible';
 const nodes=Array.from(scope.querySelectorAll(selector)).filter(visible);
 if(!nodes.length)return;
 if(!nodes.includes(current)){
  if(!dialog&&doc.getElementById('page-watch')?.classList.contains('active'))return;
  nodes[0].focus();e.preventDefault();return;
 }
 const center=el=>{const r=el.getBoundingClientRect();return {el,x:r.left+r.width/2,y:r.top+r.height/2};};
 const next=choose(center(current),nodes.filter(el=>el!==current).map(center),e.key);
 if(next){next.el.focus({preventScroll:true});next.el.scrollIntoView({block:'nearest',inline:'nearest'});}
 e.preventDefault();
}
if(typeof module!=='undefined')module.exports={choose,handle,cardKey};
if(typeof document!=='undefined'){
 document.addEventListener('keydown',e=>handle(e),true);
 let lastCard=null;
 document.addEventListener('focusin',e=>{lastCard=cardKey(e.target);});
 new MutationObserver(()=>{
  if(!lastCard||document.activeElement!==document.body||document.querySelector('dialog[open]'))return;
  const card=[...document.querySelectorAll('.page.active [data-remote-card]')].find(el=>cardKey(el)===lastCard&&el.getClientRects().length);
  card?.focus({preventScroll:true});
 }).observe(document.body,{childList:true,subtree:true});
 if(typeof HTMLDialogElement==='undefined')return;
 const open=HTMLDialogElement.prototype.showModal;
 HTMLDialogElement.prototype.showModal=function(){
  const previous=document.activeElement;
  open.call(this);
  this.addEventListener('close',()=>{if(previous?.isConnected)previous.focus();},{once:true});
 };
}
})();
