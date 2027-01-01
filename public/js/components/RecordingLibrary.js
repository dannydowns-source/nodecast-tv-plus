'use strict';
class RecordingLibrary {
    constructor(player, button) {
        this.player=player;
        this.dialog=document.createElement('dialog');
        this.dialog.className='recording-library';
        document.body.append(this.dialog);
        this.session=0;this.request=0;this.rows=[];this.busy=false;
        button.addEventListener('click',e=>{e.stopPropagation();this.open();});
        this.dialog.addEventListener('close',()=>{clearInterval(this.timer);this.session++;});
    }
    async api(suffix='',method='GET',body) {
        const response=await fetch(NodeCastUrl.resolve('/api/recordings'+suffix),{
            method,credentials:'same-origin',cache:'no-store',
            ...(body===undefined?{}:{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
        });
        if(!response.ok)throw new Error('Recording request failed ('+response.status+')');
        return response.json();
    }
    button(label,action,style='secondary') {
        const b=document.createElement('button');b.type='button';
        b.className='btn btn-'+style;b.textContent=label;
        b.addEventListener('click',async()=>{
            if(b.disabled||this.busy)return;
            const session=this.session;
            this.actionFocus=document.activeElement===b&&b.dataset.action?{id:b.closest('[data-recording-id]')?.dataset.recordingId,action:b.dataset.action}:null;
            this.busy=true;this.request++;b.disabled=true;
            try{await action();}catch(error){if(session===this.session&&this.dialog.open)this.status.textContent=error.message;}
            finally{b.disabled=false;if(session===this.session){this.busy=false;this.actionFocus=null;}}
        });
        return b;
    }
    open(){
        if(this.dialog.open)return;
        this.session++;this.rows=[];this.busy=false;this.actionFocus=null;this.dialog.replaceChildren();
        const heading=document.createElement('h2');heading.textContent='Recordings';
        const header=document.createElement('header');const close=document.createElement('button');close.type='button';close.className='btn btn-secondary';close.textContent='Close';close.onclick=()=>this.dialog.close();header.append(heading,close);
        this.status=document.createElement('p');this.status.setAttribute('role','status');
        this.disk=document.createElement('meter');this.disk.min=0;this.disk.max=100;this.disk.low=5;
        this.disk.setAttribute('aria-label','Recording disk space free');
        this.diskLabel=document.createElement('p');this.diskLabel.textContent='Checking recording storage…';
        const disk=document.createElement('section');disk.className='recording-storage';disk.append(this.diskLabel,this.disk);
        this.list=document.createElement('div');this.list.className='recording-results';
        const duration=document.createElement('select');duration.setAttribute('aria-label','Recording duration');
        for(const minutes of [15,30,60,120,180,240]){
            const o=document.createElement('option');o.value=minutes;o.textContent=minutes+' minutes';duration.append(o);
        }
        duration.value='60';
        const actions=document.createElement('div');actions.className='recording-toolbar';
        const clipDuration=document.createElement('select');clipDuration.setAttribute('aria-label','Recent DVR clip length');
        for(const minutes of [1,5,10,15]){
            const o=document.createElement('option');o.value=minutes;o.textContent='Last '+minutes+' min';clipDuration.append(o);
        }
        actions.append(clipDuration,this.button('Save recent DVR',async()=>{
            const capture=this.player.timeshiftControls?.client?.getStatus();
            const channel=this.player.currentChannel;
            if(!capture?.captureId||!capture.viewerLeaseId||!channel)
                throw new Error('Tune to a live channel with DVR first');
            if(capture.profile==='hevc-fmp4')
                throw new Error('Native HEVC clip export is not yet supported; playback is unchanged');
            const result=await this.api('/save-buffer','POST',{
                captureId:capture.captureId,viewerLeaseId:capture.viewerLeaseId,
                seconds:Number(clipDuration.value)*60,title:channel.name||channel.title||'Live TV clip'
            });
            await this.refresh();
            this.status.textContent='Saved '+Math.round(result.durationSeconds)+' seconds from the existing DVR buffer.';
        },'primary'),duration,this.button('Record current channel',async()=>{
            const capture=this.player.timeshiftControls?.client?.getStatus();
            const channel=this.player.currentChannel;
            if(!capture?.captureId||!capture.viewerLeaseId||!channel)
                throw new Error('Tune to a live channel with DVR first');
            if(capture.profile==='hevc-fmp4')
                throw new Error('Native HEVC recording is not yet supported; playback is unchanged');
            await this.api('/start-shared','POST',{
                captureId:capture.captureId,viewerLeaseId:capture.viewerLeaseId,
                durationSeconds:Number(duration.value)*60,title:channel.name||channel.title||'Live TV'
            });
            await this.refresh();
            this.status.textContent='Recording new DVR segments. Changing channels will save the captured portion.';
        },'primary'),this.button('Separate recording',async()=>{
            const c=this.player.currentChannel;
            if(!c||c.sourceId==null||c.streamId==null)throw new Error('Tune to a live channel first');
            // Permanent recording is not the automatic timeshift buffer and may
            // require a separate authorized provider connection.
            if(!window.confirm('Start a separate recording? Your provider may require an additional connection.'))return;
            await this.api('/start','POST',{sourceId:c.sourceId,itemId:c.streamId,title:c.name||c.title||'Live TV',durationSeconds:Number(duration.value)*60});
            await this.refresh();
        },'primary'),this.button('Refresh',()=>this.refresh()));
        const help=document.createElement('p');help.className='hint';help.textContent='Record current channel saves new compatible DVR segments without another provider connection; switching channels saves the captured portion. Save recent DVR copies existing media. Separate recording requires additional provider capacity. Protect a saved recording to keep it from automatic storage reclamation.';
        const filters=document.createElement('div');filters.className='recording-toolbar';
        this.search=document.createElement('input');this.search.type='search';this.search.placeholder='Find recordings';this.search.setAttribute('aria-label','Find recordings');
        this.filter=document.createElement('select');this.filter.setAttribute('aria-label','Recording status');
        for(const [value,label] of [['all','All recordings'],['completed','Completed'],['scheduled','Scheduled'],['recording','Recording'],['failed','Failed'],['protected','Protected']]){
            const option=document.createElement('option');option.value=value;option.textContent=label;this.filter.append(option);
        }
        this.search.oninput=()=>this.renderRows();this.filter.onchange=()=>this.renderRows();
        filters.append(this.search,this.filter);
        this.dialog.append(header,disk,help,actions,filters,this.status,this.list);
        this.dialog.showModal();
        const session=this.session;
        this.refresh().catch(e=>{if(session===this.session&&this.dialog.open)this.status.textContent=e.message;});
        this.timer=setInterval(()=>{
            if(!this.busy&&!this.list.contains(document.activeElement))this.refresh().catch(()=>{});
        },5000);
    }
    renderRows(){
        const term=this.search.value.trim().toLowerCase(),filter=this.filter.value;
        const rows=this.rows.filter(row=>(!term||String(row.title||'').toLowerCase().includes(term))&&(filter==='all'||(filter==='protected'?row.protected===true:row.state===filter)));
        const focused=this.list.contains(document.activeElement)?document.activeElement:null;
        const fallback=document.activeElement===document.body?this.actionFocus:null;
        const focusId=focused?.closest('[data-recording-id]')?.dataset.recordingId||fallback?.id,focusAction=focused?.dataset.action||fallback?.action;
        this.list.replaceChildren();
        if(!rows.length){this.list.textContent=this.rows.length?'No matching recordings':'No saved recordings';return;}
        for(const row of rows){
            const item=document.createElement('section');item.className='recording-row';item.dataset.recordingId=row.id;
            const info=document.createElement('div');info.className='recording-info';
            const title=document.createElement('strong');title.textContent=row.title||'Untitled recording';
            const state=document.createElement('span');state.className='recording-state';state.textContent=String(row.state)+(row.protected?' · Protected':'')+(row.sourceMode==='shared-dvr'&&row.state==='completed'&&row.outcome!=='duration'?' · Partial ('+String(row.outcome||'interrupted')+')':'');
            const meta=document.createElement('small');
            const date=new Date(Number(row.createdAt));
            const facts=[];
            if(Number.isFinite(date.getTime())&&Number(row.createdAt)>0)facts.push(date.toLocaleString());
            if(Number(row.durationSeconds)>0)facts.push(Math.round(row.durationSeconds)+' sec saved');
            if(Number(row.sizeBytes)>0)facts.push((Number(row.sizeBytes)/1073741824).toFixed(2)+' GiB');
            meta.textContent=facts.join(' · ');info.append(title,state,meta);
            const controls=document.createElement('div');controls.className='recording-row-actions';
            const action=(key,label,fn)=>{const b=this.button(label,fn);b.dataset.action=key;controls.append(b);};
            const base='/'+encodeURIComponent(row.id);
            if(row.state==='scheduled')action('cancel','Cancel schedule',async()=>{
                if(!window.confirm('Cancel this scheduled recording?'))return;
                await this.api('/schedule'+base,'DELETE');await this.refresh();
            });
            if(row.state==='recording')action('stop','Stop',async()=>{
                if(!window.confirm(row.sourceMode==='shared-dvr'?'Stop and save captured segments?':'Stop this recording early? It may not be available for playback.'))return;
                await this.api(base+'/stop','POST');await this.refresh();
            });
            if(row.state==='completed'){
                action('protection',row.protected?'Unprotect':'Protect',async()=>{
                    if(row.protected&&!window.confirm('Allow this recording to be reclaimed when storage is low?'))return;
                    await this.api(base+'/protection','PATCH',{protected:!row.protected});await this.refresh();
                });
                const link=document.createElement('a');link.className='btn btn-secondary';link.dataset.action='open';
                link.href=NodeCastUrl.resolve('/api/recordings'+base+'/media');link.textContent='Open recording';link.target='_blank';link.rel='noopener';
                controls.append(link);
                if(!row.protected)action('delete','Delete',async()=>{
                    if(!window.confirm('Permanently delete this recording?'))return;
                    await this.api(base,'DELETE');await this.refresh();
                });
            }
            item.append(info,controls);this.list.append(item);
        }
        if(focusId&&focusAction){
            const next=[...this.list.querySelectorAll('[data-recording-id]')].find(row=>row.dataset.recordingId===focusId);
            [...(next?.querySelectorAll('[data-action]')||[])].find(el=>el.dataset.action===focusAction)?.focus({preventScroll:true});
        }
    }
    async refresh(){
        const session=this.session,request=++this.request;
        const [rows,disk]=await Promise.all([this.api(),this.api('/storage')]);
        if(!this.dialog.open||session!==this.session||request!==this.request)return;
        if(!Array.isArray(rows))throw new Error('Recording catalogue unavailable');
        const percent=Number(disk.availablePercent),bytes=Number(disk.availableBytes);
        if(Number.isFinite(percent)&&Number.isFinite(bytes)){
            this.disk.value=Math.max(0,Math.min(100,percent));
            this.diskLabel.textContent=percent.toFixed(1)+'% free · '+(bytes/1073741824).toFixed(1)+' GiB available';
        }else this.diskLabel.textContent='Recording storage unavailable';
        this.rows=rows.slice().sort((a,b)=>Number(b.createdAt)-Number(a.createdAt));
        this.status.textContent='';
        this.renderRows();
    }
}
window.RecordingLibrary=RecordingLibrary;


