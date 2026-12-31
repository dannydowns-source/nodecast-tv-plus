class VodVariants {
    static id(x,type) { return type === 'movie' ? x.stream_id : x.series_id; }
    static key(x,type) { return JSON.stringify([type,String(x.sourceId),String(this.id(x,type))]); }
    static read(type) {
        try { return JSON.parse(localStorage.getItem('nodecast-vod-'+type)||'{}') || {}; }
        catch { return {}; }
    }
    static save(type,r) { localStorage.setItem('nodecast-vod-'+type,JSON.stringify(r)); }
    static parts(x,type) {
        const raw=String(x.name||'').trim().replace(/^(?:(?:4K|UHD|FHD|HD|SD|HEVC|RAW|2160P|1080P|720P)\s*[-|:]\s*)+/i,'');
        const region=raw.match(/\((CA|US|UK|AU|NZ)\)\s*$/i)?.[1]||'';
        const title=raw.replace(/\s*\((CA|US|UK|AU|NZ)\)\s*$/i,'').replace(/\s+(?:\[(?:4K|UHD|FHD|HD|SD|HEVC|RAW)\]|\((?:4K|UHD|FHD|HD|SD|HEVC|RAW)\))$/i,'');
        const year=String(x.year||x.releaseDate?.slice(0,4)||title.match(/\(((?:19|20)\d{2})\)$/)?.[1]||'');
        if(!/^(19|20)\d{2}$/.test(year)||x.sourceId==null||this.id(x,type)==null||!title)return null;
        return [type,String(x.sourceId),title.replace(/\s*\((?:19|20)\d{2}\)$/,'').normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim(),year,region.toUpperCase(),String(x.language||''),String(x.edition||'')];
    }
    static identity(x,type) { const p=this.parts(x,type);return p?JSON.stringify(p):null; }
    static compatible(a,b,type) {
        const p=this.parts(a,type),q=this.parts(b,type);
        if(!p||!q||p.some((v,i)=>i!==2&&v!==q[i]))return false;
        const x=a.tmdb_id||a.tmdbId,y=b.tmdb_id||b.tmdbId;
        return !(x&&y&&String(x)!==String(y));
    }
    static fingerprint(x,type) { return JSON.stringify([this.identity(x,type),String(x.name||''),String(x.container_extension||'')]); }
    static members(item) { return item.vodVariants||[item]; }
    static group(items,type,r=this.read(type)) {
        if(!r.enabled)return items;
        const buckets=new Map(),out=[],seen=new Set();
        for(const x of items) {
            const id=this.key(x,type);if(this.id(x,type)==null||x.sourceId==null){out.push(x);continue;}if(seen.has(id))continue;seen.add(id);
            const key=r.separate?.[id]?null:r.merge?.[id]||this.identity(x,type);
            if(!key){out.push(x);continue;}
            const k=JSON.stringify([String(x.sourceId),key]);let lists=buckets.get(k);
            if(!lists){lists=[];buckets.set(k,lists);}
            let b=lists.find(list=>list.every(y=>this.compatible(x,y,type)));
            if(!b){b=[];lists.push(b);out.push(b);}
            b.push(x);
        }
        return out.map(b=>{
            if(!Array.isArray(b))return b;
            const p=b.find(x=>r.preferred?.[this.key(x,type)])||
                b.find(x=>Object.values(r.preferredNames||{}).includes(this.fingerprint(x,type))&&b.filter(y=>this.fingerprint(y,type)===this.fingerprint(x,type)).length===1)||
                b[0];
            return b.length>1?{...p,vodVariants:b}:p;
        });
    }
    static select(item,chosen) { return {...chosen,vodVariants:this.members(item)}; }
    static prefer(item,x,type,r) {
        r.preferred||={};r.preferredNames||={};
        const names=new Set(this.members(item).map(v=>this.fingerprint(v,type)));
        for(const id of Object.keys(r.preferredNames))if(names.has(r.preferredNames[id])){delete r.preferredNames[id];delete r.preferred[id];}
        for(const v of this.members(item))delete r.preferred[this.key(v,type)];
        r.preferred[this.key(x,type)]=true;r.preferredNames[this.key(x,type)]=this.fingerprint(x,type);
    }
    static separate(x,type,r) {
        const id=this.key(x,type);r.separate||={};r.separate[id]=true;
        if(r.merge)delete r.merge[id];
    }
    static mergeGroups(a,b,type,r) {
        const members=[...this.members(a),...this.members(b)];
        if(!members.every(x=>members.every(y=>this.compatible(x,y,type))))return false;
        r.separate||={};r.merge||={};
        const key='manual:'+this.key(a,type);
        for(const x of members){const id=this.key(x,type);delete r.separate[id];r.merge[id]=key;}
        this.prefer({...a,vodVariants:members},a,type,r);
        return true;
    }
    static candidates(item,all,type,r) {
        const ids=new Set(this.members(item).map(x=>this.key(x,type)));
        return this.group(all,type,r).filter(x=>!this.members(x).some(v=>ids.has(this.key(v,type)))&&
            this.members(item).every(a=>this.members(x).every(b=>this.compatible(a,b,type))));
    }
    static favoriteKey(x,type) { return String(x.sourceId)+':'+String(this.id(x,type)); }
    static favoriteRefs(item,type) { return this.members(item).map(x=>({sourceId:x.sourceId,id:this.id(x,type)})); }
    static isFavorite(item,type,ids) { return this.members(item).some(x=>ids.has(this.favoriteKey(x,type))); }
    static async toggleFavorite(item,type,ids,api) {
        const fav=this.members(item).filter(x=>ids.has(this.favoriteKey(x,type)));
        if(fav.length) {
            for(const x of fav){await api.remove(x.sourceId,this.id(x,type),type);ids.delete(this.favoriteKey(x,type));}
        } else {await api.add(item.sourceId,this.id(item,type),type);ids.add(this.favoriteKey(item,type));}
    }
    static movieIdentities(item) {return this.members(item).map(x=>({sourceId:x.sourceId,type:'movie',id:x.stream_id}));}
    static episodeIdentities(series,episode,season,number,map) {
        const result=[{sourceId:series.sourceId,type:'episode',id:episode.id,parentId:series.series_id}];
        const ids=new Set(this.members(series).map(x=>String(x.series_id)));
        const coordinate=x=>/^\d+$/.test(String(x??''))?Number(x):null;
        const s=coordinate(season),n=coordinate(number);
        if(s===null||n===null)return result;
        for(const row of map.values()){
            const d=row.data||{},parent=row.parent_id||d.seriesId;
            if(row.item_type!=='episode'||String(row.source_id)!==String(series.sourceId)||!ids.has(String(parent)))continue;
            if(coordinate(d.currentSeason??d.season)!==s||coordinate(d.currentEpisode??d.episode)!==n)continue;
            if(!result.some(x=>String(x.id)===String(row.item_id)))result.push({sourceId:row.source_id,type:'episode',id:row.item_id,parentId:parent});
        }
        return result;
    }
    static matchingEpisode(info,season,number) {
        const rows=info?.episodes?.[season];
        if(!Array.isArray(rows)||!/^\d+$/.test(String(number??'')))return null;
        const matches=rows.filter(x=>/^\d+$/.test(String(x.episode_num??''))&&Number(x.episode_num)===Number(number)&&x.id!=null);
        return matches.length===1?matches[0]:null;
    }
    // Never retry a variant twice. Only the initial startup may fall back;
    // the player cancels the callback once actual playback starts.
    static queue(item,type,r=this.read(type)) {
        const seen=new Set(),items=[item,...(r.enabled&&r.fallback?this.members(item):[])];
        return items.filter(x=>{const k=this.key(x,type);if(seen.has(k))return false;seen.add(k);return true;}).slice(0,5);
    }
    static async next(queue,resolve,isCurrent=()=>true) {
        while(queue.length&&isCurrent()){
            const candidate=queue.shift();
            try { const result=await resolve(candidate);if(!isCurrent())return null;if(result?.url)return {...result,candidate}; }
            catch(e){if(e?.name==='AbortError')return null;}
        }
        return null;
    }
    static controls(container,type,refresh) {
        if(!container||container.querySelector('[data-vod-grouping]'))return;
        const wrap=document.createElement('div');wrap.className='vod-group-settings';wrap.dataset.vodGrouping=type;
        const label=document.createElement('label'),input=document.createElement('input');input.type='checkbox';input.checked=!!this.read(type).enabled;label.append(input,' Group duplicate versions');
        const fallbackLabel=document.createElement('label'),fallback=document.createElement('input');fallback.type='checkbox';fallback.checked=!!this.read(type).fallback;fallback.disabled=!input.checked;fallbackLabel.append(fallback,' Try another version if playback fails');
        wrap.append(label,fallbackLabel);container.prepend(wrap);
        input.onchange=()=>{const r=this.read(type);r.enabled=input.checked;this.save(type,r);fallback.disabled=!input.checked;refresh();};
        fallback.onchange=()=>{const r=this.read(type);r.fallback=fallback.checked;this.save(type,r);};
    }
    static choose(item,type,all,refresh,open) {
        const dialog=document.createElement('dialog'),title=document.createElement('h3');dialog.className='vod-versions-dialog';title.textContent='Other Versions';dialog.append(title);
        const variants=this.members(item),r=this.read(type);
        for(const x of variants){
            const row=document.createElement('div'),play=document.createElement('button'),prefer=document.createElement('button'),separate=document.createElement('button');
            row.className='vod-version-row';play.textContent=x.name;prefer.textContent=this.key(item,type)===this.key(x,type)?'Selected':'Set preferred';prefer.disabled=this.key(item,type)===this.key(x,type)&&!!r.preferred?.[this.key(x,type)];
            separate.textContent='Separate';separate.disabled=variants.length===1;row.append(play,prefer,separate);dialog.append(row);
            play.onclick=()=>{dialog.close();open(this.select(item,x));};
            prefer.onclick=()=>{this.prefer(item,x,type,r);this.save(type,r);dialog.close();refresh();};
            separate.onclick=()=>{this.separate(x,type,r);this.save(type,r);dialog.close();refresh();};
        }
        const candidates=this.candidates(item,all,type,r),search=document.createElement('input'),select=document.createElement('select'),merge=document.createElement('button');
        search.type='search';search.placeholder='Find a version to merge';search.setAttribute('aria-label','Find a version to merge');select.setAttribute('aria-label','Version to merge');merge.textContent='Merge selected version';
        const populate=()=>{select.replaceChildren();for(const x of candidates.filter(x=>String(x.name).toLowerCase().includes(search.value.toLowerCase())).slice(0,100)){const o=document.createElement('option');o.value=this.key(x,type);o.textContent=x.name;select.append(o);}merge.disabled=!select.options.length;};
        search.oninput=populate;populate();
        merge.onclick=()=>{const other=candidates.find(x=>this.key(x,type)===select.value);if(!other||!confirm('Group these titles as versions of the same '+type+'?'))return;if(this.mergeGroups(item,other,type,r)){this.save(type,r);dialog.close();refresh();}};
        const close=document.createElement('button');close.textContent='Close';close.onclick=()=>dialog.close();dialog.append(search,select,merge,close);dialog.addEventListener('close',()=>dialog.remove(),{once:true});document.body.append(dialog);dialog.showModal();
    }
}
if(typeof module!=='undefined')module.exports=VodVariants;
