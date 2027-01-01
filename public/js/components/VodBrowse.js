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
    const controls=document.createElement('div');
    controls.className='vod-layout-control';
    controls.setAttribute('role','group');
    controls.setAttribute('aria-label',type==='movie'?'Movie layout':'Series layout');
    let storage;
    try { storage=root.localStorage; } catch {}
    let current=read(type,storage);
    const buttons=layouts.map(mode=>{
        const button=document.createElement('button');
        button.type='button';button.className='btn btn-secondary';
        button.dataset.vodLayout=mode;
        button.textContent=mode==='poster'?'Posters':'List';
        controls.append(button);
        button.onclick=()=>{ current=mode;write(type,mode,storage);apply(); };
        return button;
    });
    function apply(){
        container.classList.toggle('vod-list-layout',current==='list');
        for(const b of buttons)b.setAttribute('aria-pressed',String(b.dataset.vodLayout===current));
    }
    apply();host.append(controls);
    return controls;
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
