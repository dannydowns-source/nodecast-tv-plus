/* Presentation-only VOD browsing helpers. No stream or metadata requests. */
(function(root){
'use strict';
const layouts=['poster','list'];
const key=type=>'nodecast-browse-layout-'+type;
function read(type,storage){
    try { const value=storage.getItem(key(type)); return layouts.includes(value)?value:'poster'; }
    catch { return 'poster'; }
}
function write(type,value,storage){
    if(!layouts.includes(value))return false;
    try { storage.setItem(key(type),value); } catch {}
    return true;
}
function sourceScope(sources,source,category){
    const selected=category?String(category).split(':')[0]:null;
    return sources.filter(s=>(!source||String(s.id)===String(source))&&(!selected||String(s.id)===selected));
}
function mount(type,container,host){
    if(!container||!host)return;
    // Build 296.3 is poster-only. Leave the legacy preference API readable for
    // migrations, but never restore the removed list presentation here.
    container.classList.remove('vod-list-layout');
    host.querySelectorAll('.vod-layout-control').forEach(el=>el.remove());
    try { write(type,'poster',root.localStorage); } catch {}

}
function setSeason(group,expanded){
    group.classList.toggle('collapsed',!expanded);
    group.querySelector('.season-header')?.setAttribute('aria-expanded',String(expanded));
}
function focusableCard(card,activate){
    card.tabIndex=0;
    card.setAttribute('role','button');
    card.addEventListener('keydown',e=>{
        if(e.target!==card||!['Enter',' ','Select'].includes(e.key))return;
        e.preventDefault();if(!e.repeat)activate();
    });
}
function nextEpisode(rows,progress){
    const records=rows.map(row=>({row,progress:progress(row)}));
    // Resume only an episode with progress on its exact stream.
    // Do not guess a next episode when no partial progress is recorded.
    const partial=records.find(x=>x.progress>0&&x.progress<90);
    return partial?{row:partial.row,resume:true}:null;
}
const api={read,write,sourceScope,mount,setSeason,focusableCard,nextEpisode};
if(typeof module!=='undefined')module.exports=api;
else root.VodBrowse=api;
})(typeof window!=='undefined'?window:globalThis);
