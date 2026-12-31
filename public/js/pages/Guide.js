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

    async playPreview(channel) {
        if (this.app.currentPage !== 'guide') return;
        this.mountPreview(true);
        try {
            await this.app.channelList.playChannelRecord(channel);
        } catch (error) {
            console.error('[TV Guide] Preview playback failed:', error);
        }
    }

    async playArchive(channel,archiveRequest,title) {
        if(this.app.currentPage!=='guide')return;
        this.mountPreview(true);
        await this.app.player.play({...channel,type:'archive',name:title||channel.name,archiveRequest},null,{throwOnError:true});
    }

    mountPreview(force = false) {
        const panel = this.app.epgGuide.programmePanel;
        const video = this.app.player?.video;
        if (!panel || !video || (!force && !this.app.player.currentChannel) || !video.parentNode || this.preview) return;
        if (document.fullscreenElement || video.webkitDisplayingFullscreen) return;
        const slot = document.createElement('div');
        slot.style.cssText = 'width:clamp(140px,28vw,420px);aspect-ratio:16/9;background:#000;position:relative';
        const marker = document.createComment('live video original position');
        const style = video.getAttribute('style');
        video.before(marker);
        panel.hidden = false;
        panel.style.display = 'grid';
        panel.append(slot);
        panel.style.gridTemplateColumns = 'minmax(0,1fr) auto';
        slot.style.gridColumn = '2';
        slot.style.gridRow = '1 / span 2';
        this.preview = { video, marker, slot, style };
        slot.append(video);
        const expand = document.createElement('button');
        expand.type = 'button';
        expand.className = 'btn btn-secondary';
        expand.textContent = 'Open Live TV';
        expand.style.cssText = 'position:absolute;right:8px;bottom:8px';
        expand.onclick = () => this.app.navigateTo('live');
        slot.append(expand);
        video.style.cssText = 'width:100%;height:100%;object-fit:contain;display:block';
    }

    hide() {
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

