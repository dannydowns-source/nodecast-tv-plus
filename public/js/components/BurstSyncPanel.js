/* Staged two-tile control centre. Mount only when a verified admission service is available. */
(function(root,factory){
    if(typeof module==='object'&&module.exports)module.exports=factory(require('./BurstSyncClient').BurstSyncClient);
    else root.BurstSyncPanel=factory(root.BurstSyncClient).BurstSyncPanel;
})(typeof globalThis!=='undefined'?globalThis:this,function(Client){
'use strict';
function element(tag,className,text){
    const node=document.createElement(tag);if(className)node.className=className;
    if(text!==undefined)node.textContent=text;return node;
}
class BurstSyncPanel{
    constructor({root,Hls,basePath,onEnd=()=>{},onAdmission=()=>{}}){
        if(!root||typeof Client!=='function')throw new Error('Local control centre is unavailable');
        this.root=root;root.classList.add('burstsync-panel');
        this.status=element('div','burstsync-status','Select two channels');
        this.status.setAttribute('role','status');
        this.metrics=element('div','burstsync-metrics');
        this.grid=element('div','burstsync-grid');this.grid.dataset.layout='pip';
        this.tiles=[0,1].map(i=>{
            const tile=element('section','burstsync-tile');tile.dataset.tile=String(i);
            const title=element('div','burstsync-title','Channel '+(i+1));
            const video=element('video');video.playsInline=true;video.preload='auto';
            const bar=element('div','burstsync-controls');
            const pause=this.#button('Pause '+(i+1),()=>this.client.control({action:'pause',tile:String(i),paused:!this.latest?.tiles[i].paused}));
            const audio=this.#button('Audio '+(i+1),()=>this.client.control({action:'audio',tile:String(i)}));
            const main=this.#button('Main '+(i+1),()=>this.client.control({action:'main',tile:String(i)}));
            const record=this.#button('Save clip '+(i+1),async()=>{
                this.notice.textContent='Saving local clip…';
                record.disabled=true;
                try{
                    const clip=await this.client.recordClip(String(i));
                    this.notice.textContent='Saved '+clip.durationSeconds+'s to Recordings';
                }catch{this.notice.textContent='Clip unavailable — playback continues';}
            });
            const buffer=element('span','burstsync-buffer','0s');
            bar.append(pause,audio,main,record,buffer);tile.append(title,video,bar);this.grid.append(tile);
            return {tile,title,video,pause,audio,main,record,buffer};
        });
        const toolbar=element('div','burstsync-toolbar');
        this.layout=this.#button('Side by side',()=>this.client.control({action:'layout',layout:this.latest?.layout==='pip'?'side-by-side':'pip'}));
        this.stop=this.#button('Stop',()=>this.latest?.canRetryRelease?this.client.retryRelease():this.client.stop('requested'));
        this.notice=element('div','burstsync-notice');this.notice.setAttribute('role','status');
        this.savePreset=this.#button('Save layout',async()=>{
            try{await this.client.savePreset();this.notice.textContent='Layout saved';}
            catch{this.notice.textContent='Could not save layout';}
        });
        this.applyPreset=this.#button('Restore layout',async()=>{
            try{await this.client.applyPreset();this.notice.textContent='Layout restored';}
            catch{this.notice.textContent='No saved layout available';}
        });
        toolbar.append(this.layout,this.savePreset,this.applyPreset,this.stop);
        root.replaceChildren(this.status,this.metrics,this.grid,toolbar,this.notice);
        this.client=new Client({videos:this.tiles.map(t=>t.video),Hls,basePath,
            onStatus:s=>this.render(s),onAdmission,onEnd:s=>{this.render(s);try{onEnd(s);}catch{}}});
        this.render({state:'idle',layout:'pip'});
    }
    #button(label,action){
        const button=element('button','',label);button.type='button';
        button.addEventListener('click',()=>Promise.resolve().then(action).catch(()=>{}));return button;
    }
    open(channels,options){
        if(!Array.isArray(channels)||channels.length!==2)throw new Error('Select two channels');
        channels.forEach((c,i)=>{this.tiles[i].title.textContent=String(c.name||'Channel '+(i+1));});
        this.render({state:'prefill',layout:'pip'});
        return this.client.admit(channels,options);
    }
    render(s){
        this.latest=s;
        const playing=s.state==='playing',state=s.supported===false?'unavailable':s.state;
        const label=({idle:'Select two channels',prefill:'Preparing both channel buffers',ready:'Starting both players',
            playing:'Dual playback',stopped:s.canResumeSingle?'Stopped — single playback may resume':'Stopped — awaiting connection release',
            closing:'Awaiting connection release',unavailable:'Provider not verified for BurstSync'})[state]||'Local playback unavailable';
        if(this.status.textContent!==label)this.status.textContent=label;
        this.grid.dataset.layout=s.layout==='side-by-side'?'side-by-side':'pip';
        this.grid.dataset.main=s.mainTile==='1'?'1':'0';
        this.layout.textContent=s.layout==='side-by-side'?'Picture in picture':'Side by side';
        this.layout.disabled=this.savePreset.disabled=this.applyPreset.disabled=!playing;this.stop.textContent=s.canRetryRelease?'Retry release':'Stop';this.stop.disabled=!s.canRetryRelease&&['idle','stopped','unavailable','closing'].includes(state);
        for(let i=0;i<2;i++){
            const t=this.tiles[i],info=s.tiles?.[i];
            t.pause.disabled=t.audio.disabled=t.main.disabled=!playing;
            t.record.hidden=!s.canRecord;t.record.disabled=!playing||!s.canRecord;
            t.pause.textContent=(info?.paused?'Resume ':'Pause ')+(i+1);
            t.audio.setAttribute('aria-pressed',String(info?.muted===false));
            t.main.setAttribute('aria-pressed',String(s.mainTile===String(i)));
            t.buffer.textContent=Math.floor((info?.bufferedMs||0)/1000)+'s';
        }
        const parts=[];
        if(Number.isFinite(s.captureRate))parts.push('Capture '+s.captureRate.toFixed(2)+'×');
        if(Number.isFinite(s.presentation?.driftMs))parts.push('Drift '+(Math.abs(s.presentation.driftMs)/1000).toFixed(2)+'s');
        if(s.connection)parts.push('Connection: '+s.connection);
        this.metrics.textContent=parts.join(' · ');
    }
    dispose(){return this.client.stop('panel_closed');}
}
return {BurstSyncPanel};
});
