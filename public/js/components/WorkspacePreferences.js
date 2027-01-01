/* Account-and-browser-scoped presentation preferences, never credentials or stream URLs. */
(function(root){
'use strict';
const PAGES=['home','live','guide','movies','series'];
const SECTIONS=[
 ['continue','Continue Watching'],['favorites','Favourite channels'],['recommendedMovies','Recommended Movies'],
 ['recommendedSeries','Recommended Series'],['recentMovies','Recently Added Movies'],['recentSeries','Recently Added Series']
];
const IDS=SECTIONS.map(x=>x[0]);
const ADVANCED=new Set(['transcode','users','logs','diagnostics']);
const TABS=['sources','interface','preferences','player','transcode','content','users','logs','diagnostics','about'];
function defaults(){return{resumeLast:true,lastPage:null,settingsMode:'basic',sections:IDS.map(id=>({id,visible:true}))};}
function normalize(raw){
 const out=defaults(),seen=new Set(),rows=[];
 if(!raw||typeof raw!=='object')return out;
 out.resumeLast=raw.resumeLast!==false;
 out.lastPage=PAGES.includes(raw.lastPage)?raw.lastPage:null;
 out.settingsMode=raw.settingsMode==='advanced'?'advanced':'basic';
 if(Array.isArray(raw.sections))for(const row of raw.sections){
    if(row&&IDS.includes(row.id)&&!seen.has(row.id)){rows.push({id:row.id,visible:row.visible!==false});seen.add(row.id);}
 }
 for(const id of IDS)if(!seen.has(id))rows.push({id,visible:true});
 if(!rows.some(row=>row.visible))rows[0].visible=true;
 out.sections=rows;return out;
}
function forAccount(user,basePath='',storage){
 const id=user?.id;
 const key=(id!==null&&id!==undefined&&String(id).trim()!=='')?'nodecast-workspace-v1:'+JSON.stringify([String(basePath),String(id)]):null;
 let current=defaults();
 try{if(key)current=normalize(JSON.parse(storage.getItem(key)||'null'));}catch{}
 return {
    read:()=>normalize(current),
    update:patch=>{current=normalize({...current,...patch});let persisted=false;try{if(key){storage.setItem(key,JSON.stringify(current));persisted=true;}}catch{}return{value:normalize(current),persisted};},
 };
}
function allowed(page,nav){return PAGES.includes(page)&&nav?.visibleTabs?.[page]!==false;}
function startup({hash,nav,workspace,mfa,autoPlay}){
 if(mfa)return{page:'mfa-onboarding',autoPlay:false};
 const visible=PAGES.filter(page=>allowed(page,nav));
 const fallback=allowed(nav?.landingPage,nav)?nav.landingPage:(visible[0]||'home');
 if(allowed(hash,nav)||['settings','account'].includes(hash))return{page:hash,autoPlay:hash==='live'&&autoPlay===true};
 if(fallback==='guide'&&nav?.landingPage==='guide')return{page:'guide',autoPlay:false};
 if(autoPlay===true&&allowed('live',nav))return{page:'live',autoPlay:true};
 if(workspace?.resumeLast!==false&&allowed(workspace?.lastPage,nav))return{page:workspace.lastPage,autoPlay:false};
 return{page:fallback,autoPlay:false};
}
function tabAllowed(name,role,mode){
 if(!TABS.includes(name))return false;
 if(role==='viewer')return name==='preferences';
 if(['users','logs'].includes(name)&&role!=='admin')return false;
 return mode==='advanced'||!ADVANCED.has(name);
}
function applyHome(container,settings){
 for(const row of normalize(settings).sections){
    const section=[...container.querySelectorAll('[data-home-section]')].find(el=>el.dataset.homeSection===row.id);
    if(section){section.hidden=!row.visible;container.append(section);}
 }
}
function mountSettings(host,workspace){
 if(!host||!workspace)return null;
 const startup=host.querySelector('#workspace-startup'),list=host.querySelector('#workspace-section-order'),status=host.querySelector('#workspace-status'),form=host.querySelector('form');
 if(!startup||!list||!status||!form)return null;
 let draft=workspace.read();
 function render(focus){
    startup.value=draft.resumeLast?'resume':'configured';
    list.replaceChildren();
    draft.sections.forEach((row,i)=>{
      const item=document.createElement('div');item.className='workspace-order-row';item.dataset.sectionId=row.id;
      const label=document.createElement('label'),check=document.createElement('input');check.type='checkbox';check.checked=row.visible;
      const name=SECTIONS.find(x=>x[0]===row.id)[1];label.append(check,document.createTextNode(name));
      check.onchange=()=>{if(!check.checked&&draft.sections.filter(x=>x.visible).length===1){check.checked=true;status.textContent='Keep at least one home section visible.';return;}row.visible=check.checked;status.textContent='';};
      const actions=document.createElement('div');actions.className='workspace-order-actions';
      for(const [delta,action] of [[-1,'Up'],[1,'Down']]){
       const b=document.createElement('button');b.type='button';b.className='btn btn-secondary';b.textContent=action;b.dataset.move=action;b.setAttribute('aria-label','Move '+name+' '+action.toLowerCase());b.disabled=i+delta<0||i+delta>=draft.sections.length;
       b.onclick=()=>{const next=i+delta;[draft.sections[i],draft.sections[next]]=[draft.sections[next],draft.sections[i]];render({id:row.id,action});};actions.append(b);
      }
      item.append(label,actions);list.append(item);
    });
    if(focus){const el=[...list.children].find(x=>x.dataset.sectionId===focus.id);const button=[...el.querySelectorAll('button')].find(x=>x.dataset.move===focus.action&&!x.disabled);(button||el.querySelector('button:not(:disabled)')||el.querySelector('input'))?.focus({preventScroll:true});}
 }
 startup.onchange=()=>{draft.resumeLast=startup.value==='resume';status.textContent='';};
 form.onsubmit=e=>{e.preventDefault();const result=workspace.update({resumeLast:draft.resumeLast,sections:draft.sections});draft=result.value;render();status.textContent=result.persisted?'Home and startup preferences saved on this device.':'Applied for this session; browser storage is unavailable.';};
 host.querySelector('#workspace-reset').onclick=()=>{draft.sections=defaults().sections;draft.resumeLast=true;render();status.textContent='Defaults selected. Save to apply.';};
 return{refresh:()=>{draft=workspace.read();render();status.textContent='';},render};
}
const api={defaults,normalize,forAccount,startup,tabAllowed,applyHome,mountSettings,PAGES,SECTIONS};
if(typeof module!=='undefined')module.exports=api;else root.NodeCastWorkspace=api;
})(typeof window!=='undefined'?window:globalThis);
