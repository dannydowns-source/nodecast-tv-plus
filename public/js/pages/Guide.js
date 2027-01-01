/**
 * Guide Page Controller
 */

class GuidePage {
    constructor(app) {
        this.app = app;
    }

    async init() {
        // EPG guide will lazy load when shown
    }

    async show() {
        this.mountPreview();
        // Ensure channel data is loaded before rendering EPG
        // This fixes a race condition where navigating directly to the Guide page
        // before visiting Live TV would result in an empty EPG.
        const channelList = this.app.channelList;
        await channelList.loadSources();
        if (channelList.boundedMode) {
            await channelList.loadGuideChannels();
        } else if (!channelList.channels || channelList.channels.length === 0) {
            await channelList.loadChannels();
        }

        // Startup loads only now-playing titles; the guide requires the complete
        // programme window and loads it only when this page is opened.
        if (!this.app.epgGuide.fullEpgLoaded) {
            await this.app.epgGuide.loadEpg();
        } else {
            // Just re-render with existing data (updates time position)
            this.app.epgGuide.render();
        }
    }

    async activateChannel(channel) {
        if (this.app.currentPage !== 'guide' || !channel) return;
        const key = JSON.stringify([String(channel.sourceId), String(channel.id)]);
        if (this.pendingActivation?.key === key) return;
        const current = this.app.player?.currentChannel;
        const matches = current && current.type !== 'archive' && String(current.sourceId) === String(channel.sourceId) && String(current.id) === String(channel.id);
        if (this.preview && this.previewActivation === key && matches) {
            this.previewActivation = null;
            this.openFullscreen();
            return;
        }
        this.previewActivation = null;
        const activation = {key};
        this.pendingActivation = activation;
        const ok = await this.playPreview(channel);
        if (this.pendingActivation !== activation) return;
        this.pendingActivation = null;
        if (ok && this.app.currentPage === 'guide') this.previewActivation = key;
    }

    openFullscreen() {
        // navigateTo restores the same video node synchronously via hide().
        // Use the existing player fullscreen API within this user gesture.
        this.app.navigateTo('live',false,{guidePlayback:true});
        if (this.app.currentPage === 'live') this.app.player?.toggleFullscreen?.();
    }

    async playPreview(channel) {
        if (this.app.currentPage !== 'guide') return;
        this.mountPreview(true);
        try {
            await this.app.channelList.playChannelRecord(channel);
            this.app.epgGuide?.refreshPlayingRows?.();
            return true;
        } catch (error) {
            console.error('[TV Guide] Preview playback failed:', error);
            return false;
        }
    }

    async recordProgramme(channel,start,stop,title) {
        if (!(start<=Date.now() && Date.now()<stop)) throw Error('Programme is no longer on now.');
        if(this.recordPending)throw Error('A recording request is already running.');
        this.recordPending=true;
        const player=this.app.player;
        const matches=()=>{const c=player.currentChannel;return c&&c.type!=='archive'&&String(c.sourceId)===String(channel.sourceId)&&String(c.id)===String(channel.id);};
        try {
            if(!matches() && !await this.playPreview(channel))throw Error('Unable to start viewing this channel.');
            this.mountPreview(true);
            // Wait for the existing shared DVR lease; never open a second provider stream.
            const deadline=Date.now()+45000;
            while(Date.now()<deadline && this.app.currentPage==='guide' && matches()){
                if(Date.now()>=stop)throw Error('Programme has ended.');
                const capture=player.timeshiftControls?.client?.getStatus();
                if(capture?.captureId&&capture.viewerLeaseId&&capture.segmentCount>0){
                    if(!player.recordingLibrary)throw Error('Recording library unavailable.');
                    const result=await player.recordingLibrary.api('/start-shared','POST',{captureId:capture.captureId,viewerLeaseId:capture.viewerLeaseId,durationSeconds:Math.min(14400,Math.max(1,Math.ceil((stop-Date.now())/1000))),title:title||channel.name||'Live TV'});
                    if(this.app.currentPage==='guide'&&matches())this.app.navigateTo('live',false,{guidePlayback:true});
                    return result;
                }
                await new Promise(resolve=>setTimeout(resolve,500));
            }
            throw Error('Shared DVR is unavailable; no separate provider connection was opened.');
        }finally{this.recordPending=false;}
    }

    async playArchive(channel,archiveRequest,title) {
        if(this.app.currentPage!=='guide')return;
        this.previewActivation = null;
        this.pendingActivation = null;
        this.mountPreview(true);
        await this.app.player.play({...channel,type:'archive',name:title||channel.name,archiveRequest},null,{throwOnError:true});
        this.app.epgGuide?.refreshPlayingRows?.();
    }

    mountPreview(force = false) {
        const panel = this.app.epgGuide.programmePanel;
        const video = this.app.player?.video;
        if (!panel || !video || (!force && !this.app.player.currentChannel) || !video.parentNode || this.preview) return;
        if (document.fullscreenElement || video.webkitDisplayingFullscreen) return;
        const slot = document.createElement('div');
        slot.className = 'epg-preview-slot';
        const marker = document.createComment('live video original position');
        const style = video.getAttribute('style');
        video.before(marker);
        panel.hidden = false;
        panel.append(slot);
        this.preview = { video, marker, slot, style };
        slot.append(video);
        const expand = document.createElement('button');
        expand.type = 'button';
        expand.className = 'epg-preview-expand';
        expand.setAttribute('aria-label', 'Open full screen');
        const hint = document.createElement('span');
        hint.textContent = 'Open full screen';
        expand.append(hint);
        expand.onclick = () => this.openFullscreen();
        slot.append(expand);
        video.style.cssText = 'width:100%;height:100%;object-fit:contain;display:block';
    }

    hide() {
        this.previewActivation = null;
        this.pendingActivation = null;
        const preview = this.preview;
        if (!preview) return;
        const {video, marker, slot, style} = preview;
        marker.replaceWith(video);
        if (style === null) video.removeAttribute('style');
        else video.setAttribute('style', style);
        slot.remove();
        this.preview = null;
    }
}

window.GuidePage = GuidePage;

