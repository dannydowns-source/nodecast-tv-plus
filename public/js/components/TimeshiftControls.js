/**
 * Opt-in live DVR mode. Keep ordinary live playback as the default, and use
 * the media element's real seekable ranges rather than assuming server wall
 * clock times map directly to the HLS presentation timeline.
 */
class TimeshiftControls {
    constructor(player, elements, options = {}) {
        this.player = player;
        this.video = player.video;
        this.elements = elements;
        this.createClient = options.createClient || (onStatus => new window.TimeshiftClient({ onStatus }));
        this.warmupMs = options.warmupMs || 30000;
        this.client = null;
        this.ready = false;
        this.status = null;
        this.cancelWarmup = null;
        elements.toggle.addEventListener('click', event => {
            event.stopPropagation();
            if (!player.currentChannel || !player.sourceUrl) return;
            void player.play(player.currentChannel, player.sourceUrl, { timeshift: !this.client });
        });
        this.dragging = false;
        elements.seek.addEventListener('pointerdown', () => { this.dragging = true; });
        elements.seek.addEventListener('pointercancel', () => { this.dragging = false; this.render(); });
        elements.seek.addEventListener('change', () => {
            this.dragging = false;
            this.seek(Number(elements.seek.value));
        });
        elements.seek.addEventListener('blur', () => { this.dragging = false; this.render(); });
        elements.goLive.addEventListener('click', event => {
            event.stopPropagation();
            this.goLive();
        });
        for (const event of ['progress', 'durationchange', 'timeupdate', 'loadedmetadata', 'play', 'pause', 'seeked']) {
            this.video.addEventListener(event, () => this.render());
        }
        this.render();
    }

    static supports(channel) {
        return channel?.type !== 'archive' && channel?.sourceId != null && channel?.streamId != null && String(channel.streamId) !== '';
    }

    async start(channel, onFailure) {
        this.stop();
        let settle;
        let timeout;
        let settled = false;
        const warmup = new Promise(resolve => { settle = resolve; });
        const finish = result => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            settle(result);
        };
        const client = this.createClient(status => {
            if (this.client !== client) return;
            this.status = status;
            const terminal = ['unavailable', 'failed', 'stopped', 'interrupted'].includes(status.state)
                || (status.phase === 'error' && [401, 403, 404].includes(status.error?.status));
            if (terminal) {
                if (this.ready) onFailure();
                else finish(null);
            } else if (status.state === 'live' && status.segmentCount >= 3) {
                finish(client.getPlaylistUrl());
            }
            this.render();
        });
        this.client = client;
        this.cancelWarmup = () => finish(null);
        this.status = { state: 'warming_up' };
        this.render();
        timeout = setTimeout(() => finish(null), this.warmupMs);
        void client.attach(channel.sourceId, channel.streamId).catch(() => finish(null));
        const url = await warmup;
        if (this.client !== client) return null;
        this.cancelWarmup = null;
        if (!url) {
            this.stop();
            return null;
        }
        this.ready = true;
        this.render();
        return url;
    }

    stop() {
        const client = this.client;
        this.client = null;
        this.cancelWarmup?.();
        this.cancelWarmup = null;
        this.ready = false;
        this.status = null;
        this.dragging = false;
        if (client) void client.close();
        this.render();
    }

    // The live edge is the HLS recommended sync position where available,
    // otherwise the native seekable end with a small safety margin.
    range() {
        const ranges = this.video.seekable;
        const archive = this.player.currentChannel?.type === 'archive';
        if ((!this.ready && !archive) || !ranges?.length) return null;
        const start = ranges.start(0);
        const end = ranges.end(ranges.length - 1);
        if (archive) return Number.isFinite(start) && Number.isFinite(end) && end > start ? {start,live:end} : null;
        const sync = this.player.hls?.liveSyncPosition;
        const live = Math.min(end, Math.max(start, Number.isFinite(sync) ? sync : end - 1));
        return Number.isFinite(start) && Number.isFinite(end) && live > start ? { start, live } : null;
    }

    seek(fraction) {
        const range = this.range();
        if (!range || !Number.isFinite(fraction)) return;
        let target = range.start + (range.live - range.start) * Math.min(1, Math.max(0, fraction / 1000));
        // Clamp across discontinuities/gaps to an actual available range.
        const ranges = this.video.seekable;
        for (let i = 0; i < ranges.length; i++) {
            if (target < ranges.start(i)) {
                target = ranges.start(i);
                break;
            }
            if (target <= ranges.end(i)) break;
        }
        this.video.currentTime = target;
        this.render();
    }

    goLive() {
        if (!this.range()) return;
        this.seek(1000);
        this.video.play().catch(() => {});
    }

    render() {
        const { toggle, seek, goLive, status, row, disk, diskMeter, diskLabel } = this.elements;
        const active = Boolean(this.client);
        toggle.textContent = active ? 'Disable DVR' : 'Enable DVR';
        toggle.setAttribute('aria-pressed', String(active));
        toggle.disabled = !TimeshiftControls.supports(this.player.currentChannel);
        const archive = this.player.currentChannel?.type === 'archive';
        row.classList.toggle('hidden', !active && !archive);
        goLive.classList.toggle('hidden', archive);
        if (disk && diskMeter && diskLabel) {
            const freePercent = this.status?.disk?.availablePercent;
            const available = active && Number.isFinite(freePercent) && freePercent >= 0 && freePercent <= 100;
            disk.classList.toggle('hidden', !available);
            if (available) {
                diskMeter.value = freePercent;
                // Avoid rounding a nearly full drive to a misleading 1%.
                diskLabel.textContent = (Math.floor(freePercent * 10) / 10) + '% disk free';
            }
        }
        const quality = this.player.qualityChanging;
        if (quality) toggle.disabled = true;
        const range = this.range();
        seek.disabled = !range;
        goLive.disabled = !range;
        if (archive) {
            status.textContent = range ? 'Replay · '+Math.floor(this.video.currentTime/60)+':'+String(Math.floor(this.video.currentTime%60)).padStart(2,'0') : 'Replay · seeking unavailable';
            if(range && !this.dragging) seek.value=String(Math.round(1000*Math.max(0,Math.min(1,(this.video.currentTime-range.start)/(range.live-range.start)))));
        } else if (!active) {
            status.textContent = '';
        } else if (!this.ready) {
            status.textContent = 'Building live buffer…';
        } else if (!range) {
            status.textContent = 'Loading DVR playback…';
        } else {
            const delay = Math.max(0, Math.round(range.live - this.video.currentTime));
            // Do not move the thumb under the user during a drag.
            if (!this.dragging) {
                seek.value = String(Math.round(1000 * Math.min(1, Math.max(0,
                    (this.video.currentTime - range.start) / (range.live - range.start)))));
            }
            const minutes = Math.floor(delay / 60);
            const seconds = String(delay % 60).padStart(2, '0');
            status.textContent = this.status?.state === 'reconnecting' ? 'Reconnecting…'
                : delay <= 3 ? 'LIVE' : '-' + minutes + ':' + seconds;
        }
    }
}
window.TimeshiftControls = TimeshiftControls;
