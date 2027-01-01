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
function canRestore(el){
 return !!(el?.isConnected&&!el.disabled&&el.tabIndex>=0&&el.getAttribute('aria-disabled')!=='true'&&!el.closest('[inert],[aria-hidden="true"]')&&el.getClientRects().length&&getComputedStyle(el).visibility==='visible');
}
function openMenu(doc){
 for(const [id,trigger] of [['watch-quality-menu','watch-quality-btn'],['watch-captions-menu','watch-captions-btn'],['watch-overflow-menu','watch-overflow'],['player-quality-menu','player-quality-btn'],['player-captions-menu','player-captions-btn'],['player-overflow-menu','btn-overflow']]){
  const menu=doc.getElementById?.(id);
  if(menu&&!menu.classList.contains('hidden')&&menu.getClientRects().length)return {menu,trigger:doc.getElementById(trigger)};
 }
 return null;
}
function handle(e,doc=document){
 const focused=doc.activeElement, modal=doc.querySelector('dialog[open]');
 const playerScope=focused?.closest?.('[data-player-chrome]');
 const multiviewFullscreen=doc.fullscreenElement?.classList?.contains('multiview-tile')?doc.fullscreenElement:null;
 if(!e.defaultPrevented&&!modal&&multiviewFullscreen&&['Escape','BrowserBack','GoBack'].includes(e.key)){
  e.preventDefault();void Promise.resolve(doc.exitFullscreen?.()).catch(()=>{});return;
 }
 if(!e.defaultPrevented&&e.key==='Select'&&(playerScope||modal||focused?.closest?.('#page-home,#page-movies,#page-series,#page-settings,.navbar,#account-menu,.recording-library'))&&focused?.matches?.('button:not(:disabled),a[href]')&&canRestore(focused)){
  e.preventDefault();if(!e.repeat)focused.click();return;
 }
 if(!e.defaultPrevented&&!e.repeat&&['Enter','Select'].includes(e.key)&&focused?.hasAttribute?.('data-remote-card')){
  e.preventDefault();focused.click();return;
 }
 if(!e.defaultPrevented&&['Escape','BrowserBack','GoBack'].includes(e.key)&&modal){
  e.preventDefault();modal.close();return;
 }
 if(!e.defaultPrevented&&!e.repeat&&['BrowserBack','GoBack','Escape'].includes(e.key)&&!focused?.closest?.('input,textarea,select,[contenteditable]')){
  const account=doc.getElementById('account-menu-popover'),accountTrigger=doc.getElementById('account-menu-trigger');
  if(account&&accountTrigger&&!account.classList.contains('hidden')&&account.getClientRects().length){e.preventDefault();accountTrigger.click();accountTrigger.focus();return;}
  const mobile=doc.getElementById('navbar-menu'),mobileTrigger=doc.getElementById('mobile-menu-toggle');
  if(mobile?.classList.contains('active')&&mobileTrigger?.getClientRects().length){e.preventDefault();mobileTrigger.click();mobileTrigger.focus();return;}
  const opened=openMenu(doc);
  if(opened?.trigger){e.preventDefault();opened.trigger.click();opened.trigger.focus();return;}
  if(playerScope?.playerChromeCollapse?.()){e.preventDefault();return;}
  const app=typeof window!=='undefined'?window.app:null;
  if(app?.currentPage==='watch'){const back=doc.getElementById('watch-back-btn');if(back){e.preventDefault();back.click();return;}}
  if(app?.currentPage==='series'){const back=doc.querySelector('.series-back-btn');if(back?.getClientRects().length){e.preventDefault();back.click();return;}}
  if(app&&app.currentPage!=='home'){if(app.backToBrowse?.()){e.preventDefault();return;}if(!app.backToBrowse){e.preventDefault();app.navigateTo('home');return;}}
 }
 if(e.defaultPrevented||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key))return;
 const current=doc.activeElement,dialog=doc.querySelector('dialog[open]');
 // Horizontal keys adjust a playback slider natively; vertical keys can
 // leave that slider for another visible control on the same player.
 const verticalPlayerRange=playerScope&&current?.matches?.('input[type="range"]')&&['ArrowUp','ArrowDown'].includes(e.key);
 if(current?.closest?.('input,select,textarea,[contenteditable]')&&!verticalPlayerRange&&!current?.matches?.('input[type=checkbox],input[type=button],input[type=submit]'))return;
 const scope=dialog||multiviewFullscreen||openMenu(doc)?.menu||playerScope||doc;
 const visible=el=>!el.disabled&&el.getAttribute('aria-disabled')!=='true'&&el.tabIndex>=0&&!el.closest('[inert],[aria-hidden="true"]')&&el.getClientRects().length&&getComputedStyle(el).visibility==='visible';
 const nodes=Array.from(scope.querySelectorAll(selector)).filter(visible);
 if(!nodes.length)return;
 // A home arrow can become unavailable while retaining focus at a row
 // boundary. Keep it as a directional origin, not a selectable destination.
 const homeBoundary=current?.matches?.('#page-home .scroll-arrow[aria-disabled="true"]')&&current.getClientRects().length;
 if(!nodes.includes(current)&&!homeBoundary){
  if(scope===doc&&!dialog&&doc.getElementById('page-watch')?.classList.contains('active'))return;
  nodes[0].focus();e.preventDefault();return;
 }
 const center=el=>{const r=el.getBoundingClientRect();return {el,x:r.left+r.width/2,y:r.top+r.height/2};};
 const next=choose(center(current),nodes.filter(el=>el!==current).map(center),e.key);
 if(next){next.el.focus({preventScroll:true});next.el.scrollIntoView({block:'nearest',inline:'nearest'});}
 e.preventDefault();
}
if(typeof module!=='undefined')module.exports={choose,handle,cardKey,openMenu,canRestore};
if(typeof document!=='undefined'){
 document.addEventListener('keydown',e=>handle(e),true);
 let lastCard=null,lastControl=null;
 document.addEventListener('focusin',e=>{lastCard=cardKey(e.target);lastControl=e.target.id||null;});
 new MutationObserver(()=>{
  if((!lastCard&&!lastControl)||document.activeElement!==document.body||document.querySelector('dialog[open]'))return;
  const card=[...document.querySelectorAll('.page.active [data-remote-card]')].find(el=>cardKey(el)===lastCard&&canRestore(el));
  const control=lastControl&&document.getElementById(lastControl);
  const target=canRestore(control)?control:card;
  target?.focus({preventScroll:true});
 }).observe(document.body,{childList:true,subtree:true});
 if(typeof HTMLDialogElement==='undefined')return;
 const open=HTMLDialogElement.prototype.showModal;
 HTMLDialogElement.prototype.showModal=function(){
  const previous=document.activeElement;
  open.call(this);
  this.addEventListener('close',()=>{if(canRestore(previous))previous.focus();},{once:true});
 };
}
})();

