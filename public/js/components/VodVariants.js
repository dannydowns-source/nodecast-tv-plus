class VodVariants {
 static key(x,type){return JSON.stringify([type,String(x.sourceId),String(type==='movie'?x.stream_id:x.series_id)]);}
 static read(type){try{return JSON.parse(localStorage.getItem('nodecast-vod-'+type)||'{}')||{};}catch{return {};}}
 static save(type,r){localStorage.setItem('nodecast-vod-'+type,JSON.stringify(r));}
 static identity(x,type){
  const raw=String(x.name||'').trim(),region=raw.match(/\((CA|US|UK|AU|NZ)\)\s*$/i)?.[1]||'';
  const title=raw.replace(/\s*\((CA|US|UK|AU|NZ)\)\s*$/i,'').replace(/\s+(?:\[(?:4K|UHD|FHD|HD|SD|HEVC|RAW)\]|\((?:4K|UHD|FHD|HD|SD|HEVC|RAW)\))$/i,'');
  const year=String(x.year||x.releaseDate?.slice(0,4)||title.match(/\(((?:19|20)\d{2})\)$/)?.[1]||'');
  if(!/^(19|20)\d{2}$/.test(year)||x.sourceId==null)return null;
  return JSON.stringify([type,String(x.sourceId),title.replace(/\s*\((?:19|20)\d{2}\)$/,'').normalize('NFKC').toLowerCase().trim(),year,region.toUpperCase(),x.language||'',x.edition||'']);
 }
 static group(items,type,r=this.read(type)){
  if(!r.enabled)return items;
  const buckets=new Map(),out=[];
  for(const x of items){const id=this.key(x,type),key=r.separate?.[id]?null:r.merge?.[id]||this.identity(x,type);
   if(!key){out.push(x);continue;}const k=JSON.stringify([x.sourceId,key]);let b=buckets.get(k);
   if(!b){b=[];buckets.set(k,b);out.push(b);}const tmdb=x.tmdb_id||x.tmdbId;
   if(tmdb&&b.some(y=>(y.tmdb_id||y.tmdbId)&&String(y.tmdb_id||y.tmdbId)!==String(tmdb))){out.push(x);continue;}b.push(x);
  }
  return out.map(b=>{if(!Array.isArray(b))return b;const p=b.find(x=>r.preferred?.[this.key(x,type)])||b[0];return b.length>1?{...p,vodVariants:b}:p;});
 }
 static controls(container,type,refresh){
  if(!container||container.querySelector('[data-vod-grouping]'))return;
  const label=document.createElement('label'),input=document.createElement('input');input.type='checkbox';input.checked=!!this.read(type).enabled;label.dataset.vodGrouping=type;label.append(input,' Group duplicate versions');container.prepend(label);
  input.onchange=()=>{const r=this.read(type);r.enabled=input.checked;this.save(type,r);refresh();};
 }
 static choose(item,type,all,refresh,open){
  const dialog=document.createElement('dialog'),title=document.createElement('h3');title.textContent='Other Versions';dialog.append(title);
  const variants=item.vodVariants||[item],r=this.read(type);
  for(const x of variants){const row=document.createElement('div'),play=document.createElement('button'),prefer=document.createElement('button'),separate=document.createElement('button');play.textContent=x.name;prefer.textContent='Prefer';separate.textContent='Separate';row.append(play,prefer,separate);dialog.append(row);
   play.onclick=()=>{dialog.close();open(x);};prefer.onclick=()=>{r.preferred||={};for(const v of variants)delete r.preferred[this.key(v,type)];r.preferred[this.key(x,type)]=true;this.save(type,r);dialog.close();refresh();};
   separate.onclick=()=>{r.separate||={};r.separate[this.key(x,type)]=true;this.save(type,r);dialog.close();refresh();};
  }
  const select=document.createElement('select');for(const x of all.filter(x=>String(x.sourceId)===String(item.sourceId)&&this.identity(x,type)===this.identity(item,type)&&this.identity(x,type)&&!variants.some(v=>this.key(v,type)===this.key(x,type))).slice(0,100)){const o=document.createElement('option');o.value=this.key(x,type);o.textContent=x.name;select.append(o);}
  const merge=document.createElement('button');merge.textContent='Merge selected version';merge.disabled=!select.options.length;merge.onclick=()=>{r.separate||={};r.merge||={};const k=this.identity(item,type);for(const id of [...variants.map(v=>this.key(v,type)),select.value]){delete r.separate[id];r.merge[id]=k;}this.save(type,r);dialog.close();refresh();};
  const close=document.createElement('button');close.textContent='Close';close.onclick=()=>dialog.close();dialog.append(select,merge,close);dialog.addEventListener('close',()=>dialog.remove(),{once:true});document.body.append(dialog);dialog.showModal();
 }
}
if(typeof module!=='undefined')module.exports=VodVariants;
