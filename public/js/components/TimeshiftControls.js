/**
 * Automatic live DVR with a safe ordinary-playback fallback. Use
 * the media element's real seekable ranges rather than assuming server wall
 * clock times map directly to the HLS presentation timeline.
 */
class TimeshiftControls {
    constructor(player, elements, options = {}) {
        this.player = player;
        this.video = player.video;
        this.elements = elements;
        this.createClient = options.createClient || (onStatus => new window.TimeshiftClient({ onStatus }));
        this.warmupMs = options.warmupMs || 60000;
        this.windowSeconds = 120 * 60;
        this.client = null;
        this.ready = false;
        this.bufferPrepared = false;
        this.instantStartupSeconds = null;
        this.status = null;
        this.cancelWarmup = null;
        this.startGeneration = 0;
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

    async start(channel, onFailure, options = {}) {
        const generation = ++this.startGeneration;
        await this.stopForHandoff(false);
        if (generation !== this.startGeneration) return null;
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
        // Wait for the requested live delay plus one segment of headroom,
        // not just three segments. Otherwise the player can start at the
        // oldest edge of an undersized playlist and immediately underrun.
        const requiredMs = ((this.player.getLiveBufferSeconds?.() || 15) + 4) * 1000;
        const instant = Number.isInteger(options.instantStartupSeconds) && options.instantStartupSeconds >= 0 && options.instantStartupSeconds <= 30;
        // Two completed segments and measured duration are the minimum for early
        // playback. Never guess an instant-ready duration from a segment count.
        const startMs = instant ? Math.max(8000, (options.instantStartupSeconds + 4) * 1000) : requiredMs;
        this.instantStartupSeconds = instant ? options.instantStartupSeconds : null;
        this.bufferPrepared = false;
        const { instantStartupSeconds, ...captureOptions } = options;
        const client = this.createClient(status => {
            if (this.client !== client) return;
            this.status = status;
            const terminal = ['unavailable', 'failed', 'stopped', 'interrupted'].includes(status.state)
                || (status.phase === 'error' && [401, 403, 404].includes(status.error?.status));
            if (terminal) {
                if (this.ready) { if(!this.player.burstSyncTransition)onFailure(); }
                else finish(null);
            } else if (status.state === 'live') {
                const measured = Number.isFinite(status.bufferDurationMs) && status.bufferDurationMs >= 0;
                const availableMs = measured ? status.bufferDurationMs : (instant ? 0 : status.segmentCount * 4000);
                if (status.segmentCount >= 3 && availableMs >= requiredMs) this.bufferPrepared = true;
                if (status.segmentCount >= (instant ? 2 : 3) && availableMs >= startMs) finish(client.getPlaylistUrl());
            }
            this.render();
        });
        this.client = client;
        this.cancelWarmup = () => finish(null);
        this.status = { state: 'warming_up' };
        this.render();
        timeout = setTimeout(() => finish(null), this.warmupMs);
        void client.attach(channel.sourceId, channel.streamId, captureOptions).catch(() => finish(null));
        const url = await warmup;
        if (this.client !== client) return null;
        this.cancelWarmup = null;
        if (!url) {
            await this.stopForHandoff();
            return null;
        }
        this.ready = true;
        this.render();
        return url;
    }

    acceptServerRelease(client) {
        if(this.client!==client||!client?.forgetReleasedCapture?.())return false;
        ++this.startGeneration;this.client=null;this.cancelWarmup?.();this.cancelWarmup=null;
        this.ready=false;this.bufferPrepared=false;this.instantStartupSeconds=null;
        this.status=null;this.dragging=false;this.handoff=Promise.resolve(true);
        this.render();return true;
    }

    async stopForHandoff(invalidate = true) {
        if (invalidate) ++this.startGeneration;
        const client = this.client;
        if (client) {
            this.client = null;
            this.cancelWarmup?.();
            this.cancelWarmup = null;
            this.ready = false;
            this.bufferPrepared = false;
            this.instantStartupSeconds = null;
            this.status = null;
            this.dragging = false;
            this.handoff = client.closeForHandoff();
            this.render();
        }
        if (this.handoff) await this.handoff;
    }

    stop() {
        // Stop / page navigation must retain the strict acknowledgement too:
        // a later play may follow immediately, before the provider releases.
        const handoff = this.stopForHandoff();
        handoff.catch(() => {});
        return handoff;
    }

    // The live edge is the HLS recommended sync position where available,
    // otherwise the native seekable end with a small safety margin.
    range() {
        const ranges = this.video.seekable;
        const archive = this.player.currentChannel?.type === 'archive';
        if ((!this.ready && !archive) || !ranges?.length) return null;
        let first = ranges.start(0);
        let end = ranges.end(ranges.length - 1);
        // MSE implementations may report a broad seekable range even after
        // the HLS manifest has evicted old segments. Intersect the range
        // with the active playlist when its media-time boundaries are known.
        if (!archive) {
            const hls = this.player.hls;
            const fragments = (hls?.levels?.[hls.currentLevel]?.details
                || hls?.levels?.[hls.loadLevel]?.details)?.fragments;
            if (fragments?.length) {
                const start = fragments[0].start;
                const last = fragments[fragments.length - 1];
                const edge = last.start + last.duration;
                if (Number.isFinite(start) && Number.isFinite(edge) && edge > start) {
                    first = Math.max(first, start);
                    end = Math.min(end, edge);
                }
            }
        }
        if (!Number.isFinite(first) || !Number.isFinite(end) || end <= first) return null;
        const sync = this.player.hls?.liveSyncPosition;
        const live = archive ? end : Math.min(end, Math.max(first, Number.isFinite(sync) ? sync : end - (this.player.getLiveBufferSeconds?.() || 15)));
        const start = archive ? first : live - this.windowSeconds;
        // Keep the scale fixed at 120 minutes even when only a few minutes
        // exist, and paint only actual seekable intervals (including gaps).
        const available = [];
        for (let i = 0; i < ranges.length; i++) {
            const from = Math.max(start, first, ranges.start(i));
            const to = Math.min(live, ranges.end(i));
            if (Number.isFinite(from) && Number.isFinite(to) && to > from) available.push([from, to]);
        }
        return live > start && available.length ? { start, live, available } : null;
    }

    // CSS gradient boundaries are percentage positions in the same timeline
    // used by seeking, not elapsed wall time or downloaded-byte estimates.
    paintAvailable(range, archive) {
        const seek = this.elements.seek;
        const unavailable = 'rgba(255, 255, 255, 0.30)';
        const ready = '#34d399';
        if (!range || archive) {
            seek.style.background = unavailable;
            return;
        }
        const stops = [];
        let cursor = 0;
        for (const [from, to] of range.available) {
            const a = (from - range.start) / (range.live - range.start) * 100;
            const b = (to - range.start) / (range.live - range.start) * 100;
            if (a > cursor) stops.push(unavailable + ' ' + cursor + '% ' + a + '%');
            stops.push(ready + ' ' + a + '% ' + b + '%');
            cursor = b;
        }
        if (cursor < 100) stops.push(unavailable + ' ' + cursor + '% 100%');
        seek.style.background = stops.length === 1 ? ready : 'linear-gradient(to right, ' + stops.join(', ') + ')';
    }

    seek(fraction) {
        const range = this.range();
        if (!range || !Number.isFinite(fraction)) return;
        const requested = range.start + (range.live - range.start) * Math.min(1, Math.max(0, fraction / 1000));
        let target = range.available[range.available.length - 1][1];
        // Clicking grey space snaps to the next playable interval; never
        // request media that has not been captured or has been evicted.
        for (const [from, to] of range.available) {
            if (requested <= to) {
                target = Math.max(from, requested);
                break;
            }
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
        if (quality || this.player.burstSyncTransition) toggle.disabled = true;
        const range = this.range();
        seek.disabled = !range;
        this.paintAvailable(range, archive);
        let availableDuration = '';
        if (range && !archive) {
            const seconds = Math.floor(range.available.reduce((sum, [from, to]) => sum + to - from, 0));
            availableDuration = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
            seek.title = availableDuration + ' available to rewind (green)';
            seek.setAttribute('aria-label', 'Live DVR timeline, ' + availableDuration + ' available to rewind');
        } else {
            seek.title = archive ? 'Seek within replay' : 'Waiting for DVR buffer';
            seek.setAttribute('aria-label', seek.title);
        }
        goLive.disabled = !range;
        if (archive) {
            status.textContent = range ? 'Replay · '+Math.floor(this.video.currentTime/60)+':'+String(Math.floor(this.video.currentTime%60)).padStart(2,'0') : 'Replay · seeking unavailable';
            if(range && !this.dragging) seek.value=String(Math.round(1000*Math.max(0,Math.min(1,(this.video.currentTime-range.start)/(range.live-range.start)))));
        } else if (!active) {
            status.textContent = '';
        } else if (!this.ready) {
            status.textContent = this.instantStartupSeconds !== null ? 'Starting live TV · DVR preparing…' : 'Building live buffer…';
        } else if (!range) {
            status.textContent = this.instantStartupSeconds !== null && !this.bufferPrepared ? 'DVR preparing…' : 'Loading DVR playback…';
        } else {
            const delay = Math.max(0, Math.round(range.live - this.video.currentTime));
            // Do not move the thumb under the user during a drag.
            if (!this.dragging) {
                seek.value = String(Math.round(1000 * Math.min(1, Math.max(0,
                    (this.video.currentTime - range.start) / (range.live - range.start)))));
            }
            const minutes = Math.floor(delay / 60);
            const seconds = String(delay % 60).padStart(2, '0');
            const position = this.status?.state === 'reconnecting' ? 'Reconnecting…'
                : delay <= 3 ? 'LIVE' : '-' + minutes + ':' + seconds;
            status.textContent = position + ' · ' + availableDuration + ' available' + (this.instantStartupSeconds !== null && !this.bufferPrepared ? ' · DVR preparing' : '');
        }
    }
}
window.TimeshiftControls = TimeshiftControls;
