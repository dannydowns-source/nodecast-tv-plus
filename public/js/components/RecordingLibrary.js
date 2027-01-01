'use strict';
class RecordingLibrary {
    constructor(player, button) {
        this.player=player;
        this.dialog=document.createElement('dialog');
        this.dialog.className='recording-library';
        document.body.append(this.dialog);
        this.session=0;this.request=0;this.rows=[];this.busy=false;
        button.addEventListener('click',e=>{e.stopPropagation();this.open();});
        this.dialog.addEventListener('close',()=>{clearInterval(this.timer);this.session++;this.playbackDialog?.close();});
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
            await this.api('/start','POST',{sourceId:c.sourceId,itemId:c.streamId,title:c.name||c.title||'Live TV',durationSeconds:Number(duration.value)*60,allowSeparateConnection:true});
            await this.refresh();
        },'primary'),this.button('Refresh',()=>this.refresh()));
        const scheduleActions=document.createElement('div');scheduleActions.className='recording-toolbar';
        const scheduleTime=document.createElement('input');scheduleTime.type='datetime-local';
        scheduleTime.setAttribute('aria-label','Scheduled recording start time (local)');
        const scheduleLabel=document.createElement('label');scheduleLabel.textContent='Schedule current channel (local time) ';
        scheduleLabel.append(scheduleTime);
        scheduleActions.append(scheduleLabel,this.button('Schedule recording',async()=>{
            const c=this.player.currentChannel;
            if(!c||c.type==='archive'||c.sourceId==null||c.streamId==null)throw new Error('Tune to a live channel first');
            const startAt=new Date(scheduleTime.value).getTime();
            if(!Number.isFinite(startAt)||startAt<=Date.now())throw new Error('Choose a future start time');
            const local=new Date(startAt);
            const pad=n=>String(n).padStart(2,'0');
            const normalized=local.getFullYear()+'-'+pad(local.getMonth()+1)+'-'+pad(local.getDate())+'T'+pad(local.getHours())+':'+pad(local.getMinutes());
            if(normalized!==scheduleTime.value)throw new Error('Choose a valid local time');
            const endAt=startAt+Number(duration.value)*60000;
            await this.api('/schedule','POST',{sourceId:c.sourceId,itemId:String(c.streamId),title:c.name||c.title||'Live TV',startAt,endAt});
            await this.refresh();
            this.status.textContent='Scheduled. Tune to this channel with DVR active during the recording window.';
        },'primary'));
        const help=document.createElement('p');help.className='hint';help.textContent='Record current channel saves new DVR segments without another provider connection; switching channels saves the captured portion. Save recent DVR copies existing media. Scheduled recording uses the selected duration and only starts when this channel has an active DVR session for your account. It waits or is marked missed if unavailable. Separate recording requires additional provider capacity. Protect a saved recording to keep it from automatic storage reclamation.';
        const filters=document.createElement('div');filters.className='recording-toolbar';
        this.search=document.createElement('input');this.search.type='search';this.search.placeholder='Find recordings';this.search.setAttribute('aria-label','Find recordings');
        this.filter=document.createElement('select');this.filter.setAttribute('aria-label','Recording status');
        for(const [value,label] of [['all','All recordings'],['completed','Completed'],['scheduled','Scheduled'],['recording','Recording'],['failed','Failed'],['missed','Missed'],['dispatched','Started'],['protected','Protected']]){
            const option=document.createElement('option');option.value=value;option.textContent=label;this.filter.append(option);
        }
        this.search.oninput=()=>this.renderRows();this.filter.onchange=()=>this.renderRows();
        filters.append(this.search,this.filter);
        this.dialog.append(header,disk,help,actions,scheduleActions,filters,this.status,this.list);
        this.dialog.showModal();
        const session=this.session;
        this.refresh().catch(e=>{if(session===this.session&&this.dialog.open)this.status.textContent=e.message;});
        this.timer=setInterval(()=>{
            if(!this.busy&&!this.list.contains(document.activeElement))this.refresh().catch(()=>{});
        },5000);
    }
    async openPlayback(row){
        if(this.playbackDialog?.open)return;
        const dialog=document.createElement('dialog');dialog.className='recording-playback';
        const title=document.createElement('h2');title.textContent=row.title||'Recording';
        const close=document.createElement('button');close.type='button';close.className='btn btn-secondary';close.textContent='Back to recordings';
        const header=document.createElement('header');header.append(title,close);
        const status=document.createElement('p');status.setAttribute('role','status');status.textContent='Preparing recording for playback…';
        const video=document.createElement('video');video.controls=true;video.preload='metadata';video.playsInline=true;video.setAttribute('aria-label','Recording playback');
        const buttons=document.createElement('div');buttons.className='recording-playback-actions';
        for(const offset of [-10,10]){
            const b=document.createElement('button');b.type='button';b.className='btn btn-secondary';b.textContent=offset<0?'Back 10 seconds':'Forward 10 seconds';
            b.onclick=()=>{if(Number.isFinite(video.duration))video.currentTime=Math.max(0,Math.min(video.duration,video.currentTime+offset));};
            buttons.append(b);
        }
        dialog.append(header,status,video,buttons);document.body.append(dialog);this.playbackDialog=dialog;
        const live=this.player.video,playId=this.player._playId;
        const resume=!!live&&!live.paused;
        if(resume)live.pause();
        let id=null,timer=null,closed=false,checking=false,ready=false;
        const release=async()=>{if(id)await this.api('/playback/'+encodeURIComponent(id),'DELETE').catch(()=>{});};
        close.onclick=()=>dialog.close();
        dialog.addEventListener('close',()=>{
            if(closed)return;closed=true;clearInterval(timer);video.pause();video.removeAttribute('src');video.load();dialog.remove();
            if(this.playbackDialog===dialog)this.playbackDialog=null;
            void release();
            if(resume&&this.player._playId===playId)void live.play().catch(()=>{});
        },{once:true});
        video.addEventListener('error',()=>{if(!closed)status.textContent='This device cannot decode the recording. The original file remains available.';});
        video.addEventListener('loadedmetadata',()=>{if(!closed)status.textContent='Use the timeline or skip buttons to navigate the recording.';});
        dialog.showModal();
        try{
            const result=await this.api('/'+encodeURIComponent(row.id)+'/playback','POST',{});
            id=result.id;
            if(closed){await release();return;}
            const poll=async()=>{
                if(closed||checking)return;checking=true;
                try{
                    const result=await this.api('/playback/'+encodeURIComponent(id)+'/status');
                    if(closed)return;
                    if(result.state==='ready'&&!ready){
                        ready=true;status.textContent='Recording ready.';
                        video.src=NodeCastUrl.resolve('/api/recordings/playback/'+encodeURIComponent(id)+'/media');
                        void video.play().catch(()=>{});
                    }else if(result.state==='failed'){status.textContent='Unable to prepare this recording. The original is unchanged.';clearInterval(timer);await release();}
                }catch{if(!closed)status.textContent='Recording playback session unavailable.';}
                finally{checking=false;}
            };
            timer=setInterval(()=>void poll(),2000);await poll();
        }catch(error){if(!closed)status.textContent=error.message;}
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
            const state=document.createElement('span');state.className='recording-state';state.textContent=(row.state==='dispatched'?'Started':String(row.state))+(row.protected?' · Protected':'')+(row.sourceMode==='shared-dvr'&&row.state==='completed'&&row.outcome!=='duration'?' · Partial ('+String(row.outcome||'interrupted')+')':'');
            const meta=document.createElement('small');
            const date=new Date(Number(row.createdAt));
            const facts=[];
            if(Number.isFinite(date.getTime())&&Number(row.createdAt)>0)facts.push(date.toLocaleString());
            if(Number.isFinite(row.startAt)&&Number.isFinite(row.endAt)){
                facts.push('Scheduled '+new Date(row.startAt).toLocaleString()+' – '+new Date(row.endAt).toLocaleString());
                if(Number.isFinite(row.startedAt)&&row.startedAt>row.startAt+5000)facts.push('Started late');
                if(row.statusReason)facts.push(({'waiting-for-channel':'Waiting for matching DVR channel','recorder-busy':'Recorder busy','window-ended':'Recording window ended','restart':'Interrupted by restart','recording-unavailable':'Recording unavailable'})[row.statusReason]||'Unavailable');
            }
            if(row.mediaFormat==="fmp4")facts.push("Native HEVC");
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
                action('play','Play recording',()=>this.openPlayback(row));
                const link=document.createElement('a');link.className='btn btn-secondary';link.dataset.action='open';
                link.href=NodeCastUrl.resolve('/api/recordings'+base+'/media');link.textContent='Open original';link.target='_blank';link.rel='noopener';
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





