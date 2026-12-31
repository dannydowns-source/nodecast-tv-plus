/** Chromium can retain an invalid audio decoder state across HLS ad discontinuities. */
class HlsAudioRecovery {
    constructor(hls, video, events, isCurrent, options = {}) {
        this.hls = hls;
        this.video = video;
        this.events = events;
        this.isCurrent = isCurrent;
        const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : '';
        this.chromium = options.chromium ?? /(?:Chrome|Chromium|Edg)\//.test(userAgent);
        this.now = options.now || (() => Date.now());
        this.setTimer = options.setTimer || ((action, delay) => setTimeout(action, delay));
        this.clearTimer = options.clearTimer || (handle => clearTimeout(handle));
        this.beforeRecovery = options.beforeRecovery;
        this.recoverOnDiscontinuity = options.recoverOnDiscontinuity !== false;
        this.enableStallRecovery = options.enableStallRecovery === true;
        // Only ordinary live HLS opts in; DVR and archive retain their existing policy.
        this.monitorLiveProgress = options.monitorLiveProgress === true;
        this.liveStallAttempts = 0;
        this.hasPlayed = false;
        this.lastStallRecovery = -Infinity;
        this.lastCC = null;
        this.lastRecovery = -Infinity;
        this.attempts = [];
        this.pendingBoundary = false;
        this.disposed = false;

        this.onFragment = (event, data) => {
            if (!this.active() || !data?.frag || data.frag.sn === 'initSegment' ||
                (data.frag.type && data.frag.type !== 'main')) return;
            const cc = data.frag.cc;
            if (!Number.isInteger(cc) || cc === this.lastCC) return;
            const previous = this.lastCC;
            this.lastCC = cc;
            if (previous === null || !this.chromium || !this.recoverOnDiscontinuity || this.video.seeking || this.onAttached || this.pendingResume) return;
            this.pendingBoundary = true;
            this.onPlaying();
        };
        this.onPlaying = () => {
            if (!this.active()) return;
            this.hasPlayed = true;
            if (this.monitorLiveProgress && this.progressPosition === undefined) this.progressPosition = this.video.currentTime;
            this.cancelStall();
            this.cancelResume();
            if (this.monitorLiveProgress) this.onWaiting();
            if (!this.pendingBoundary || this.video.paused || this.video.ended) return;
            this.pendingBoundary = false;
            this.requestRecovery('audio discontinuity');
        };
        this.onDestroy = () => this.dispose();
        this.onManifest = () => {
            if (!this.active()) return;
            this.lastCC = null;
            this.pendingBoundary = false;
            this.cancelRecovery();
            this.cancelResume();
            this.cancelStall();
            this.hasPlayed = false;
            this.liveStallAttempts = 0;
            this.progressPosition = undefined;
            if (this.monitorLiveProgress) this.lastStallRecovery = -Infinity;
        };
        this.onWaiting = () => {
            if (!this.enableStallRecovery || !this.active() || !this.hasPlayed || this.video.paused || this.video.ended
                || this.video.seeking || this.onAttached || this.pendingResume || this.stallTimer !== undefined
                || (this.monitorLiveProgress && (this.liveStallAttempts >= 3 || this.video.playbackRate === 0))) return;
            const position = this.video.currentTime;
            this.stallPosition = position;
            this.stallTimer = this.setTimer(() => {
                this.stallTimer = undefined;
                if (!this.active() || this.video.paused || this.video.ended || this.video.seeking
                    || this.onAttached || this.pendingResume || !Number.isFinite(position)
                    || (this.monitorLiveProgress && this.video.playbackRate === 0)) return;
                if (Math.abs(this.video.currentTime - position) > 0.25) {
                    if (this.monitorLiveProgress) this.onTimeUpdate();
                    return;
                }
                if (this.now() - this.lastStallRecovery < 20000) return;
                if (this.monitorLiveProgress) this.liveStallAttempts++;
                this.lastStallRecovery = this.now();
                const buffered = this.video.buffered;
                let ahead = 0;
                for (let i = 0; i < (buffered?.length || 0); i++) {
                    if (position >= buffered.start(i) && position < buffered.end(i)) {
                        ahead = buffered.end(i) - position;
                        break;
                    }
                }
                // If the decoder has data but cannot advance, refresh it.
                // Otherwise restart HLS loading at the same presentation
                // position, preserving any intentional DVR rewind.
                if (ahead >= 2) this.requestRecovery('prolonged playback stall');
                else {
                    try { this.hls.startLoad?.(position); }
                    catch (error) { console.warn('[HLS] Could not restart stalled loading:', error.name); }
                }
                // A browser may only emit one waiting event for a sustained freeze.
                // Schedule at most three attempts, 20 seconds apart, until progress.
                if (this.monitorLiveProgress) this.onWaiting();
            }, this.monitorLiveProgress ? Math.max(12000, 20000 - (this.now() - this.lastStallRecovery)) : 12000);
        };
        this.onTimeUpdate = () => {
            if (this.monitorLiveProgress) {
                const position = this.video.currentTime;
                if (Number.isFinite(position) && (this.progressPosition === undefined || Math.abs(position - this.progressPosition) > 0.25)) {
                    this.progressPosition = position;
                    this.liveStallAttempts = 0;
                    this.cancelStall();
                    this.onWaiting();
                }
            } else if (this.stallTimer !== undefined && Math.abs(this.video.currentTime - this.stallPosition) > 0.25) this.cancelStall();
        };
        this.onPauseOrSeek = () => {
            this.cancelStall();
            // Respect pause/seek before a queued live decoder refresh begins.
            if (this.monitorLiveProgress && !this.onAttached && this.timer !== undefined) {
                this.cancelRecovery();
            }
        };
        this.onSeeked = () => {
            if (!this.monitorLiveProgress || !this.active()) return;
            this.progressPosition = this.video.currentTime;
            this.liveStallAttempts = 0;
            this.onWaiting();
        };
        hls.on(events.FRAG_CHANGED, this.onFragment);
        hls.on(events.DESTROYING, this.onDestroy);
        hls.on(events.MANIFEST_LOADING, this.onManifest);
        video.addEventListener?.('playing', this.onPlaying);
        video.addEventListener?.('waiting', this.onWaiting);
        video.addEventListener?.('stalled', this.onWaiting);
        video.addEventListener?.('timeupdate', this.onTimeUpdate);
        video.addEventListener?.('pause', this.onPauseOrSeek);
        video.addEventListener?.('seeking', this.onPauseOrSeek);
        if (this.monitorLiveProgress) video.addEventListener?.('seeked', this.onSeeked);
    }

    active() {
        return !this.disposed && this.isCurrent();
    }

    requestMediaError(data, mediaErrorType) {
        // hls.js already handles ordinary stalls and buffer-hole nudges.
        return data.type === mediaErrorType && (data.fatal || data.details === 'bufferAppendError') &&
            this.requestRecovery('media error', { retryAfterCooldown: Boolean(data.fatal) });
    }

    togglePendingPlayback() {
        if (!this.active()) return false;
        if (this.onAttached) {
            this.resumeAfterAttach = !this.resumeAfterAttach;
            return true;
        }
        if (this.pendingResume) {
            // An explicit user pause must win over every scheduled retry.
            this.cancelResume();
            this.video.pause();
            return true;
        }
        return false;
    }

    requestRecovery(reason, { retryAfterCooldown = false } = {}) {
        if (!this.active()) return false;
        if (this.timer !== undefined || this.onAttached || this.pendingResume) return true;
        const now = this.now();
        this.attempts = this.attempts.filter(time => now - time < 30000);
        if (this.attempts.length >= 3) return false;
        const delay = Math.max(0, 2000 - (now - this.lastRecovery));
        if (delay && !retryAfterCooldown) return false;

        // Let HLS finish dispatching the fragment/error event before detaching its media.
        this.timer = this.setTimer(() => {
            this.timer = undefined;
            if (!this.active() || this.video.ended) return;
            const position = this.video.currentTime;
            this.resumeAfterAttach = !this.video.paused;
            let restoreCaptions;
            try { restoreCaptions = this.beforeRecovery?.(); }
            catch (error) { console.warn('[HLS] Could not prepare caption recovery:', error.name); }
            this.previousStartPosition = this.hls.config.startPosition;
            if (Number.isFinite(position) && position >= 0) this.hls.config.startPosition = position;
            this.lastRecovery = this.now();
            this.attempts.push(this.lastRecovery);
            const onAttached = () => {
                if (this.onAttached !== onAttached) return;
                const resume = this.resumeAfterAttach;
                this.cancelRecovery();
                if (!this.active()) return;
                try { restoreCaptions?.(); }
                catch (error) { console.warn('[HLS] Could not restore captions:', error.name); }
                if (resume) this.resumePlayback();
                else this.video.pause();
            };
            this.onAttached = onAttached;
            this.hls.on(this.events.MEDIA_ATTACHED, onAttached);
            // A slow MediaSource reattachment must not discard play intent.
            // If MEDIA_ATTACHED is delayed/missing, attempt resume and let
            // canplay or a bounded retry finish the recovery.
            this.attachTimer = this.setTimer(onAttached, 15000);
            console.info(`[HLS] Refreshing media decoder: ${reason}`);
            try {
                this.hls.recoverMediaError();
            } catch (error) {
                const resume = this.resumeAfterAttach;
                this.cancelRecovery();
                console.warn('[HLS] Media decoder could not be refreshed:', error.name);
                if (resume && this.video.paused) this.resumePlayback();
            }
        }, delay);
        return true;
    }

    resumePlayback() {
        this.cancelResume();
        if (!this.active() || this.video.ended) return;
        const pending = { attempts: 0 };
        this.pendingResume = pending;
        const cleanup = () => {
            this.clearTimer(pending.timer);
            this.video.removeEventListener?.('canplay', attempt);
        };
        const rejected = error => {
            if (this.pendingResume !== pending) return;
            pending.inFlight = false;
            // Do not circumvent an explicit browser autoplay refusal.
            if (!this.active() || this.video.ended || error?.name === 'NotAllowedError' || pending.attempts >= 3) {
                this.cancelResume();
                return;
            }
            this.video.addEventListener?.('canplay', attempt, { once: true });
            pending.timer = this.setTimer(attempt, this.video.readyState >= 3 ? 300 : 5000);
        };
        const attempt = () => {
            if (this.pendingResume !== pending || !this.active() || this.video.ended || pending.inFlight) return;
            cleanup();
            pending.inFlight = true;
            pending.attempts++;
            try {
                Promise.resolve(this.video.play()).then(
                    () => {
                        if (this.pendingResume !== pending) return;
                        this.cancelResume();
                        if (this.monitorLiveProgress) this.onWaiting();
                    },
                    rejected
                );
            } catch (error) {
                rejected(error);
            }
        };
        pending.cleanup = cleanup;
        attempt();
    }

    cancelResume() {
        const pending = this.pendingResume;
        this.pendingResume = null;
        pending?.cleanup();
    }

    cancelStall() {
        this.clearTimer(this.stallTimer);
        this.stallTimer = undefined;
        this.stallPosition = null;
    }

    cancelRecovery() {
        this.clearTimer(this.timer);
        this.timer = undefined;
        this.clearTimer(this.attachTimer);
        this.attachTimer = undefined;
        if (this.onAttached) {
            this.hls.off(this.events.MEDIA_ATTACHED, this.onAttached);
            this.hls.config.startPosition = this.previousStartPosition;
            this.onAttached = null;
        }
    }

    dispose() {
        if (this.disposed) return;
        this.disposed = true;
        this.cancelRecovery();
        this.cancelResume();
        this.cancelStall();
        this.hls.off(this.events.FRAG_CHANGED, this.onFragment);
        this.hls.off(this.events.DESTROYING, this.onDestroy);
        this.hls.off(this.events.MANIFEST_LOADING, this.onManifest);
        this.video.removeEventListener?.('playing', this.onPlaying);
        this.video.removeEventListener?.('waiting', this.onWaiting);
        this.video.removeEventListener?.('stalled', this.onWaiting);
        this.video.removeEventListener?.('timeupdate', this.onTimeUpdate);
        this.video.removeEventListener?.('pause', this.onPauseOrSeek);
        this.video.removeEventListener?.('seeking', this.onPauseOrSeek);
        if (this.monitorLiveProgress) this.video.removeEventListener?.('seeked', this.onSeeked);
    }
}

if (typeof window !== 'undefined') window.HlsAudioRecovery = HlsAudioRecovery;
if (typeof module !== 'undefined') module.exports = HlsAudioRecovery;
