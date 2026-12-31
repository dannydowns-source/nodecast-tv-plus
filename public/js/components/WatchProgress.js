class WatchProgress {
    static key(source,type,id){return JSON.stringify([String(source??''),type,String(id)]);}
    static async load(){
        try {const rows=[]; for(let offset=0;offset<500;offset+=100){const page=await API.request('GET','/history?limit=100&offset='+offset);rows.push(...page);if(page.length<100)break;}
            return new Map(rows.map(r=>[this.key(r.source_id,r.item_type,r.item_id),r]));
        } catch {return new Map();}
    }
    static percent(row){
        if(row?.data?.manualWatched===true)return 100;
        const p=Number(row?.progress),d=Number(row?.duration);
        return d>0&&p>0?Math.min(100,Math.floor(p/d*100)):0;
    }
    static watched(row){return this.percent(row)>=90;}
    static resume(row){return this.watched(row)?0:Math.max(0,Number(row?.progress)||0);}
    static render(row){
        const p=this.percent(row);
        return '<span class="watch-progress-label">'+(this.watched(row)?'✓ Watched':p?p+'% watched':'Unwatched')+'</span><progress class="watch-progress-bar" max="100" value="'+p+'"></progress>';
    }
    static async importBatch(map,items){
        const result=await API.request('POST','/trakt/import/match',{items:items.map(x=>x.item)});
        let count=0;
        for(const i of result.matches||[]){const x=items[i];if(!x)continue;const key=this.key(x.identity.sourceId,x.identity.type,x.identity.id);if(map.has(key))continue;const row={progress:0,duration:0,data:{...x.item,manualWatched:true,importedFromTrakt:true}};await API.request('POST','/history',{...x.identity,...row});map.set(key,row);count++;}
        return count;
    }
    static async toggle(map,identity,data){
        const key=this.key(identity.sourceId,identity.type,identity.id),old=map.get(key);
        if(this.watched(old)){
            await API.request('DELETE','/history/'+encodeURIComponent(identity.id)+'?type='+identity.type+'&sourceId='+encodeURIComponent(identity.sourceId));
            map.delete(key);
        }else{
            const row={progress:0,duration:0,data:{...data,manualWatched:true}};
            await API.request('POST','/history',{...identity,...row});
            map.set(key,row);
        }
        void API.request('POST','/trakt/event',{action:this.watched(old)?'unwatched':'watched',progress:100,item:{type:identity.type,title:data.title,year:data.year,season:data.season,episode:data.episode}}).catch(()=>{});
    }
}
if(typeof module!=='undefined')module.exports=WatchProgress;
