/**
 * Video Player Component
 * Handles HLS video playback with custom controls
 */

// Check if device is mobile
function isMobile() {
    return /Mobi|Android|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
}

class VideoPlayer {
    constructor(app) {
        this.app = app;
        this.video = document.getElementById('video-player');

        // iOS: ensure inline playback (not fullscreen by default)
        if (this.video) {
            this.video.setAttribute('playsinline', '');
            this.video.setAttribute('webkit-playsinline', '');
        }

        this.container = document.querySelector('.video-container');
        this.overlay = document.getElementById('player-overlay');
        this.nowPlaying = document.getElementById('now-playing');
        this.hls = null;
        this._playId = 0;
        this.browserPlaybackAttempt = null;
        this.browserPlaybackRenewalTimer = null;
        this._startupPlaybackId = null;
        this._playAbortController = null;
        this._pendingConnectionRequest = null;
        this._pendingLeaseRequests = 0;
        this._xtreamStreamFormats = new Map();
        this.playbackLeaseId = this.getPlaybackLeaseId();
        this.playbackLeaseHeartbeatTimer = null;
        this.currentChannel = null;
        this.overlayTimer = null;
        this.overlayDuration = 5000; // 5 seconds
        this.isUsingProxy = false;
        this.currentUrl = null;
        this.sourceUrl = null;
        this.currentStreamInfo = null;
        this.sourceStreamInfo = null;
        this.isApplyingVideoQualityCap = false;
        this.currentPlaybackStatus = null;
        this.playbackQuality = 'auto';
        this.qualityChanging = false;
        this.qualityCapWarning = null;
        this.qualityCapPending = false;
        this.settingsLoaded = false;

        window.addEventListener('pagehide', () => {
            this.finishBrowserPlayback('page_closed');
            this.releasePlaybackLease();
            void this.stopArchiveSession();
            if(!this.burstSyncTransition)this.timeshiftControls?.stop();
        });

        // Settings - start with defaults, load from server async
        this.settings = this.getDefaultSettings();

        // Load settings from server, then init
        this.loadSettingsFromServer().then(() => {
            this.init();
        });
    }

    getPlaybackLeaseId() {
        const storageKey = 'nodecast_live_playback_lease';
        try {
            const existing = sessionStorage.getItem(storageKey);
            if (existing) return existing;
            const generated = crypto.randomUUID();
            sessionStorage.setItem(storageKey, generated);
            return generated;
        } catch {
            return `${Date.now()}_${Math.random().toString(36).slice(2)}_${Math.random().toString(36).slice(2)}`;
        }
    }

    releasePlaybackLease() {
        this.stopPlaybackLeaseHeartbeat();
        if (!this.currentSessionId && !this._pendingLeaseRequests) return;
        this.currentSessionId = null;
        const url = NodeCastUrl.resolve('/api/transcode/lease/release');
        const body = JSON.stringify({ playbackLeaseId: this.playbackLeaseId });
        if (typeof navigator.sendBeacon === 'function') {
            const accepted = navigator.sendBeacon(
                url,
                new Blob([body], { type: 'application/json' })
            );
            if (accepted) return;
        }
        fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
            keepalive: true
        }).catch(() => {});
    }

    stopPlaybackLeaseHeartbeat() {
        if (this.playbackLeaseHeartbeatTimer) {
            clearInterval(this.playbackLeaseHeartbeatTimer);
            this.playbackLeaseHeartbeatTimer = null;
        }
    }

    startPlaybackLeaseHeartbeat() {
        this.stopPlaybackLeaseHeartbeat();
        const heartbeat = () => {
            if (!this.currentSessionId) {
                this.stopPlaybackLeaseHeartbeat();
                return;
            }
            fetch(NodeCastUrl.resolve('/api/transcode/lease/heartbeat'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ playbackLeaseId: this.playbackLeaseId })
            }).catch(() => {});
        };
        heartbeat();
        this.playbackLeaseHeartbeatTimer = setInterval(heartbeat, 20000);
    }

    /**
     * Default settings
     */
    getDefaultSettings() {
        return {
            arrowKeysChangeChannel: true,
            overlayDuration: 5,
            defaultVolume: 80,
            rememberVolume: true,
            lastVolume: 80,
            autoPlayNextEpisode: false,
            forceProxy: false,
            forceTranscode: false,
            forceRemux: false,
            autoTranscode: true,
            liveBufferSeconds: 15,
            instantDvrStartupSeconds: 5,
            streamFormat: 'm3u8',
            epgRefreshInterval: '24'
        };
    }

    /**
     * Load settings from server API
     */
    async loadSettingsFromServer() {
        try {
            const serverSettings = await API.settings.get();
            this.settings = { ...this.getDefaultSettings(), ...serverSettings };
            this.settingsLoaded = true;
            console.log('[Player] Settings loaded from server');
        } catch (err) {
            console.warn('[Player] Failed to load settings from server, using defaults:', err.message);
            // Fall back to localStorage for backwards compatibility
            try {
                // Keep the legacy storage key so upstream users retain their player settings after upgrading.
                const saved = this.app?.currentUser?.role === 'admin'
                    ? localStorage.getItem('nodecast_tv_player_settings') : null;
                if (saved) {
                    this.settings = { ...this.getDefaultSettings(), ...JSON.parse(saved) };
                    console.log('[Player] Settings loaded from localStorage (fallback)');
                }
            } catch (localErr) {
                console.error('[Player] Error loading localStorage settings:', localErr);
            }
        }
    }

    viewerVolumeStorageKey() {
        const user = this.app?.currentUser;
        return user?.role === 'viewer' && user.id != null
            ? `nodecast_tv_player_volume:${user.id}` : null;
    }

    loadViewerVolume() {
        const key = this.viewerVolumeStorageKey();
        if (!key || !this.settings.rememberVolume) return;
        try {
            const saved = JSON.parse(localStorage.getItem(key));
            if (Number.isFinite(saved?.lastVolume) && saved.lastVolume >= 0 && saved.lastVolume <= 100) {
                this.settings.lastVolume = saved.lastVolume;
                this.viewerMuted = saved.muted === true;
            }
        } catch {
            // Invalid or unavailable browser storage leaves the defaults intact.
        }
    }

    /**
     * The settings the player writes back. The player saves its whole cached
     * settings object, so settings that are managed elsewhere are left out:
     * a stale cached copy (from another tab or browser) would otherwise
     * overwrite a newer saved value.
     */
    settingsForSave() {
        const payload = { ...this.settings };
        for (const key of VideoPlayer.SETTINGS_SAVED_ELSEWHERE) delete payload[key];
        return payload;
    }

    /**
     * Save settings to server API
     */
    async saveSettings() {
        if (this.app?.currentUser?.role !== 'admin') {
            const key = this.viewerVolumeStorageKey();
            if (key && this.settings.rememberVolume) {
                try {
                    localStorage.setItem(key, JSON.stringify({
                        lastVolume: this.settings.lastVolume,
                        muted: this.video.muted
                    }));
                } catch {
                    // Playback remains usable when browser storage is unavailable.
                }
            }
            return;
        }
        try {
            await API.settings.update(this.settingsForSave());
            console.log('[Player] Settings saved to server');
        } catch (err) {
            console.error('[Player] Error saving settings to server:', err);
            // Also save to localStorage as backup
            try {
                localStorage.setItem('nodecast_tv_player_settings', JSON.stringify(this.settingsForSave()));
            } catch (localErr) {
                console.error('[Player] Error saving to localStorage:', localErr);
            }
        }
    }

    /**
     * Legacy sync method for compatibility - calls async version
     */
    loadSettings() {
        return this.settings;
    }

    /**
     * Get HLS.js configuration with buffer settings optimized for stable playback
     */
    getLiveCodecSummary() {
        const info = this.sourceStreamInfo;
        if (!info) return null;
        const codec = String(info.video || '').toLowerCase();
        const video = /^(hevc|h265|h\.265|hvc1|hev1)$/.test(codec) ? 'HEVC' :
            /^(h264|h\.264|avc|avc1)$/.test(codec) ? 'H.264' :
            /^(av1|vp9|mpeg2video)$/.test(codec) ? codec.toUpperCase() : 'Unknown';
        const height = Number(info.height);
        const cap = this.settings?.maxResolution || '1080p';
        return {video, height: Number.isInteger(height) && height > 0 && height <= 16384 ? height : null,
            cap: ['auto','original','720p','1080p','2160p','4k','480p','360p'].includes(cap) ? cap : 'Other',
            serverTranscodeRecommended: info.needsTranscode === true,
            hevcCapability: video === 'HEVC' ? this.getHevcCapability(info) : null};
    }

    getHevcCapability(info) {
        const profile = info.videoProfile;
        const level = info.videoLevel;
        // Only test the known 4:2:0 Main/Main10 profiles; do not guess
        // a codec string for unknown profiles, tier or constraint flags.
        const main = profile === 'Main' && info.videoPixelFormat === 'yuv420p';
        const main10 = profile === 'Main 10' && ['yuv420p10le','yuv420p10be'].includes(info.videoPixelFormat);
        if ((!main && !main10) || ![30,60,63,90,93,120,123,150,153,156,180,183,186].includes(level)) return 'unknown';
        const codec = main ? 'hvc1.1.6.L' + level + '.B0' : 'hvc1.2.4.L' + level + '.B0';
        try {
            const mime = 'video/mp4; codecs="' + codec + '"';
            const mse = typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported?.(mime);
            const native = this.video?.canPlayType?.(mime);
            return mse || native === 'probably' ? 'reported_supported' : 'not_confirmed';
        } catch (_) { return 'unknown'; }
    }

    canAttemptDirectHevc(info, streamUrl, globalHeight, shouldUpscale) {
        // Only an explicitly supported HEVC HLS source with compatible audio
        // and no active resolution reduction or forced processing is eligible.
        return /^(hevc|h265)$/.test(String(info?.video || '').toLowerCase()) &&
            /^(aac|mp3)$/.test(String(info?.audio || '').toLowerCase()) &&
            String(info?.container || '').split(',').includes('hls') &&
            /\.m3u8(?:[?#]|$)/i.test(String(streamUrl)) &&
            Number(info.height) > 0 && (!globalHeight || Number(info.height) <= globalHeight) &&
            !shouldUpscale && !this.settings?.forceTranscode && !this.settings?.forceVideoTranscode &&
            !this.settings?.forceRemux && this.getHevcCapability(info) === 'reported_supported';
    }

    // DVR must not silently change an explicit playback preference or lower
    // a 4K source to the compatible capture's 1080p ceiling.
    selectDvrProfile(info, globalHeight) {
        const height = Number(info?.height);
        if (!Number.isFinite(height) || height <= 0 ||
            (globalHeight > 0 && height > globalHeight) ||
            this.playbackQuality !== 'auto' ||
            this.settings.upscaleEnabled || this.settings.forceTranscode ||
            this.settings.forceVideoTranscode || this.settings.forceRemux) return null;
        const codec = String(info.video || '').toLowerCase();
        if (/^(hevc|h265)$/.test(codec) &&
            this.getHevcCapability(info) === 'reported_supported') return 'hevc-fmp4';
        if (height <= 1080 && !(Number(info.width) > 1920) &&
            /^(h264|hevc|h265|mpeg2video|mpeg4|vp8|vp9|av1)$/.test(codec)) return 'compatible';
        return null;
    }

    async startAutomaticDvr(channel, streamUrl, info, profile, playId, playbackOptions) {
        let retrying = false;
        const onFailure = () => {
            if (retrying || this.burstSyncTransition || this._playId !== playId || !this.timeshiftControls?.client) return;
            retrying = true;
            // The next play waits for a confirmed release; never re-enter DVR
            // automatically on this fallback or probe the same source again.
            void this.play(channel, streamUrl, {
                ...playbackOptions, timeshift: false, preserveQuality: true,
                qualitySourceInfo: info
            }).catch(() => {});
        };
        this.updateTranscodeStatus('transcoding', 'Building live DVR buffer…');
        // Only use the early start strategy for HLS.js, where we can set a
        // bounded starting latency. Native HLS retains the conservative warmup.
        const instantStartupSeconds = typeof Hls !== 'undefined' && Hls.isSupported() ? this.getInstantDvrStartupSeconds() : null;
        let playlist;
        try {
            playlist = await this.timeshiftControls.start(channel, onFailure, { profile, ...(instantStartupSeconds === null ? {} : { instantStartupSeconds }) });
        } catch (error) {
            // The attach may already have opened an upstream connection.
            // Propagate an uncertain handoff past the normal probe fallback.
            const failure = new Error('Previous DVR connection release could not be confirmed');
            failure.code = 'DVR_HANDOFF_UNCONFIRMED';
            throw failure;
        }
        if (this._playId !== playId) return true;
        if (!playlist) return false; // Controls confirmed release before returning null.
        this.currentUrl = playlist;
        this.updateTranscodeStatus('direct', profile === 'hevc-fmp4' ? 'DVR · Native HEVC' : 'DVR · Compatible');
        try {
            this.playHls(playlist, { playId, timeshift: true, instantDvrStartupSeconds: instantStartupSeconds, onFatal: onFailure });
        } catch {
            // HLS setup can throw synchronously (unsupported MSE, for example).
            // Do not allow the normal path to start until the capture is gone.
            try { await this.timeshiftControls.stopForHandoff(); }
            catch {
                const failure = new Error('Previous DVR connection release could not be confirmed');
                failure.code = 'DVR_HANDOFF_UNCONFIRMED';
                throw failure;
            }
            this.detachHlsPlayback();
            return false;
        }
        this.updateNowPlaying(channel);
        this.showNowPlayingOverlay();
        this.fetchEpgData(channel);
        window.dispatchEvent(new CustomEvent('channelChanged', { detail: channel }));
        return true;
    }

    getInstantDvrStartupSeconds() {
        const value = this.settings?.instantDvrStartupSeconds;
        return Number.isInteger(value) && value >= 0 && value <= 30 ? value : 5;
    }

    getLiveBufferSeconds() {
        const value = this.settings?.liveBufferSeconds;
        return [10, 15, 20, 30].includes(value) ? value : 15;
    }

    getLiveBufferBudget(level, seconds) {
        const bitrate = Number(level?.bitrate);
        const target = Number(seconds);
        const base = 60 * 1000 * 1000;
        const ceiling = 120 * 1000 * 1000;
        if (!Number.isFinite(bitrate) || bitrate <= 0 || !Number.isFinite(target) || target <= 0) return base;
        // Allow 20% segment/container headroom while capping the configured byte budget.
        return Math.min(ceiling, Math.max(base, Math.ceil(bitrate * target * 1.2 / 8)));
    }

    getHlsConfig({live = true} = {}) {
        const delay = this.getLiveBufferSeconds();
        return {
            enableWorker: true,
            // Buffer settings to prevent underruns during background tab throttling
            maxBufferLength: live ? Math.max(30, delay + 10) : 30, // Forward buffering target
            maxMaxBufferLength: 60,        // Absolute max buffer 60 seconds
            maxBufferSize: 60 * 1000 * 1000, // 60MB max buffer size
            maxBufferHole: 1.0,            // Allow 1s holes in buffer (helps with discontinuities)
            // Live stream settings - stay further from live edge for stability
            // Use seconds, not segment counts, so provider segment lengths
            // do not accidentally change the user's chosen latency target.
            // HLS.js rejects mixing count-based and seconds-based settings.
            ...(live
                ? { liveSyncDuration: delay, liveMaxLatencyDuration: Math.max(45, delay + 30), maxLiveSyncPlaybackRate: 1 }
                : { liveSyncDurationCount: 3, liveMaxLatencyDurationCount: 10 }),
            liveBackBufferLength: 30,      // Keep 30s of back buffer for seeking
            // Audio discontinuity handling (fixes garbled audio during ad transitions)
            stretchShortVideoTrack: true,  // Stretch short segments to avoid gaps
            forceKeyFrameOnDiscontinuity: true, // Force keyframe sync on discontinuity
            // Audio settings - prevent glitches during stream transitions
            // Higher drift tolerance = less aggressive correction = fewer glitches
            maxAudioFramesDrift: 8,        // Allow ~185ms audio drift before correction (was 4)
            // Disable progressive/streaming mode for stability with discontinuities
            progressive: false,
            // Stall recovery settings
            nudgeOffset: 0.2,              // Larger nudge steps for recovery (default 0.1)
            nudgeMaxRetry: 6,              // More retry attempts (default 3)
            // Faster recovery from errors
            levelLoadingMaxRetry: 4,
            manifestLoadingMaxRetry: 4,
            fragLoadingMaxRetry: 6,
            // Low latency mode off for more stable audio
            lowLatencyMode: false,
            // Caption/Subtitle settings
            enableCEA708Captions: true,    // Enable CEA-708 closed captions
            enableWebVTT: true,            // Enable WebVTT subtitles
            renderTextTracksNatively: false // CaptionTracks owns removable browser tracks
        };
    }

    /**
     * Initialize custom video controls for mobile
     */
    /**
     * Initialize custom video controls
     */
    initCustomControls() {
        // Elements
        this.controlsOverlay = document.getElementById('player-controls-overlay');
        this.loadingSpinner = document.getElementById('player-loading');

        // iOS Safari: detect and compensate for floating bottom toolbar
        const updateIosUiBottom = () => {
            let uiBottom = 0;
            if (window.visualViewport) {
                const vv = window.visualViewport;
                uiBottom = Math.max(0, window.innerHeight - (vv.height + vv.offsetTop));
            }
            document.documentElement.style.setProperty('--ios-ui-bottom', uiBottom + 'px');
        };

        updateIosUiBottom();

        if (window.visualViewport) {
            window.visualViewport.addEventListener('resize', updateIosUiBottom);
            window.visualViewport.addEventListener('scroll', updateIosUiBottom);
        } else {
            window.addEventListener('resize', updateIosUiBottom);
        }

        // iOS: use custom --vh unit to avoid 100vh issues with dynamic toolbar
        const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent);
        if (isIOS && this.container) {
            const vh = window.innerHeight * 0.01;
            document.documentElement.style.setProperty('--vh', `${vh}px`);
            this.container.style.height = 'calc(var(--vh) * 100)';
        }

        // Apply safe area + iOS toolbar padding to controls overlay
        if (this.controlsOverlay) {
            this.controlsOverlay.style.paddingBottom = 'calc(env(safe-area-inset-bottom, 0px) + var(--ios-ui-bottom, 0px) + 12px)';
        }

        const btnPlay = document.getElementById('btn-play');
        const btnMute = document.getElementById('btn-mute');
        const btnFullscreen = document.getElementById('btn-fullscreen');
        const volumeSlider = document.getElementById('player-volume');
        const channelNameEl = document.getElementById('player-channel-name');

        if (!this.controlsOverlay) return;
        if (window.TimeshiftControls && document.getElementById('player-dvr-toggle')) {
            this.timeshiftControls = new window.TimeshiftControls(this, {
                toggle: document.getElementById('player-dvr-toggle'),
                seek: document.getElementById('player-dvr-seek'),
                goLive: document.getElementById('player-dvr-live'),
                status: document.getElementById('player-dvr-status'),
                row: document.getElementById('player-dvr-row'),
                disk: document.getElementById('player-dvr-disk'),
                diskMeter: document.getElementById('player-dvr-disk-meter'),
                diskLabel: document.getElementById('player-dvr-disk-label')
            });
        }

        const recordingsButton = document.getElementById('player-recordings');
        if (window.RecordingLibrary && recordingsButton) this.recordingLibrary = new window.RecordingLibrary(this, recordingsButton);

        // Disable native controls
        this.video.controls = false;

        // Initial State: Hide all overlay elements until content is loaded
        this.loadingSpinner?.classList.remove('show');
        this.controlsOverlay?.classList.add('hidden');

        // Play/Pause toggle
        const togglePlay = () => {
            if (this.audioRecovery?.togglePendingPlayback()) return;
            if (this.video.paused) {
                this.video.play();
            } else {
                this.video.pause();
            }
        };

        btnPlay?.addEventListener('click', (e) => {
            e.stopPropagation();
            togglePlay();
        });

        // Center play button (large button shown when paused)
        const centerPlayBtn = document.getElementById('player-center-play');
        centerPlayBtn?.addEventListener('click', (e) => {
            e.stopPropagation();
            togglePlay();
        });

        // Click on video to toggle play/pause
        this.video?.addEventListener('click', (e) => {
            e.stopPropagation();
            togglePlay();
        });

        // Update play/pause UI
        const updatePlayUI = () => {
            const isPaused = this.video.paused;
            const hasVideo = this.video.src && this.video.src !== '' && this.video.readyState > 0;

            // Bottom bar button
            const iconPlay = btnPlay?.querySelector('.icon-play');
            const iconPause = btnPlay?.querySelector('.icon-pause');

            if (iconPlay && iconPause) {
                iconPlay.classList.toggle('hidden', !isPaused);
                iconPause.classList.toggle('hidden', isPaused);
            }

            // Center play button - show only when paused AND video is loaded
            if (centerPlayBtn) {
                centerPlayBtn.classList.toggle('show', isPaused && hasVideo);
            }
        };

        this.video.addEventListener('play', updatePlayUI);
        this.video.addEventListener('pause', updatePlayUI);
        this.video.addEventListener('playing', () => {
            this.loadingSpinner?.classList.remove('show');
            this.recordBrowserPlaybackStarted(this._playId);
        });
        this.video.addEventListener('error', () => {
            this.reportBrowserPlaybackEvent('browser_playback_failed', 'media_error', this._playId);
        });

        // Loading spinner
        this.video.addEventListener('waiting', () => {
            this.loadingSpinner?.classList.add('show');
        });

        this.video.addEventListener('canplay', () => {
            this.loadingSpinner?.classList.remove('show');
        });

        // Mute/Volume
        const updateVolumeUI = () => {
            const isMuted = this.video.muted || this.video.volume === 0;
            const iconVol = btnMute?.querySelector('.icon-vol');
            const iconMuted = btnMute?.querySelector('.icon-muted');

            if (iconVol && iconMuted) {
                iconVol.classList.toggle('hidden', isMuted);
                iconMuted.classList.toggle('hidden', !isMuted);
            }

            if (btnMute) {
                btnMute.title = isMuted ? 'Unmute' : 'Mute';
                btnMute.setAttribute('aria-label', btnMute.title);
            }

            if (volumeSlider) {
                volumeSlider.value = this.video.muted ? 0 : Math.round(this.video.volume * 100);
            }
        };

        btnMute?.addEventListener('click', (e) => {
            e.stopPropagation();
            if (this.video.muted) {
                this.video.muted = false;
                this.video.volume = (parseInt(volumeSlider?.value || 80) / 100) || 0.8;
            } else {
                this.video.muted = true;
            }
            updateVolumeUI();
        });

        volumeSlider?.addEventListener('input', (e) => {
            e.stopPropagation();
            const val = parseInt(e.target.value);
            this.video.volume = val / 100;
            this.video.muted = val === 0;
            updateVolumeUI();
        });

        this.video.addEventListener('volumechange', updateVolumeUI);

        // Captions
        this.captionsBtn = document.getElementById('player-captions-btn');
        this.captionsMenu = document.getElementById('player-captions-menu');
        this.captionsList = document.getElementById('player-captions-list');
        this.captionsMenuOpen = false;

        this.captionsBtn?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggleCaptionsMenu();
        });

        // Session-only playback quality
        this.qualityBtn = document.getElementById('player-quality-btn');
        this.qualityMenu = document.getElementById('player-quality-menu');
        this.qualityBtn?.addEventListener('click', (e) => {
            e.stopPropagation();
            const willOpen = this.qualityBtn?.getAttribute('aria-expanded') !== 'true';
            this.qualityMenu?.classList.toggle('hidden', !willOpen);
            this.qualityBtn?.setAttribute('aria-expanded', String(Boolean(willOpen)));
        });
        this.qualityMenu?.querySelectorAll('.quality-option').forEach(option => {
            option.addEventListener('click', async (e) => {
                e.stopPropagation();
                await this.changePlaybackQuality(option.dataset.quality);
            });
        });

        // Close captions menu when clicking outside
        document.addEventListener('click', (e) => {
            if (this.captionsMenuOpen &&
                !this.captionsMenu.contains(e.target) &&
                !this.captionsBtn.contains(e.target)) {
                this.closeCaptionsMenu();
            }
            if (this.qualityMenu && !this.qualityMenu.classList.contains('hidden') &&
                !this.qualityMenu.contains(e.target) && e.target !== this.qualityBtn) {
                this.closeQualityMenu();
            }
        });

        // Explicit programme information in the expanded player tools.
        document.getElementById('player-programme-info')?.addEventListener('click', (e) => {
            e.stopPropagation();
            if (this.nowPlaying.classList.contains('hidden')) {
                this.controlsOverlay.playerChromeCollapse?.();
                this.showNowPlayingOverlay();
            } else this.hideNowPlayingOverlay();
        });

        // Fullscreen
        btnFullscreen?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggleFullscreen();
        });

        // Picture-in-Picture
        const btnPip = document.getElementById('btn-pip');
        btnPip?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.togglePictureInPicture();
        });

        // Overflow Menu
        const btnOverflow = document.getElementById('btn-overflow');
        const overflowMenu = document.getElementById('player-overflow-menu');

        btnOverflow?.addEventListener('click', (e) => {
            e.stopPropagation();
            overflowMenu?.classList.toggle('hidden');
        });

        // Copy Stream URL
        const btnCopyUrl = document.getElementById('btn-copy-url');
        btnCopyUrl?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.copyStreamUrl();
            overflowMenu?.classList.add('hidden');
        });

        // Close overflow menu when clicking outside
        document.addEventListener('click', (e) => {
            if (overflowMenu && !overflowMenu.classList.contains('hidden') &&
                !overflowMenu.contains(e.target) && e.target !== btnOverflow) {
                overflowMenu.classList.add('hidden');
            }
        });

        this.container.addEventListener('dblclick', () => this.toggleFullscreen());

        // Overlay Auto-hide Logic
        let overlayTimeout;
        const sidebarExpandBtn = document.getElementById('sidebar-expand-btn');

        const showOverlay = () => {
            this.controlsOverlay.classList.remove('hidden');
            this.container.style.cursor = 'default';
            sidebarExpandBtn?.classList.add('visible');
            resetOverlayTimer();
        };

        const hideOverlay = () => {
            if (!this.video.paused && !this.timeshiftControls?.dragging && !this.controlsOverlay.contains(document.activeElement)) {
                this.controlsOverlay.classList.add('hidden');
                this.container.style.cursor = 'none';
                sidebarExpandBtn?.classList.remove('visible');
            }
        };

        const resetOverlayTimer = () => {
            clearTimeout(overlayTimeout);
            if (!this.video.paused) {
                overlayTimeout = setTimeout(hideOverlay, 3000);
            }
        };

        this.container.addEventListener('mousemove', showOverlay);
        this.container.addEventListener('click', (e) => {
            showOverlay();
            // Only toggle play if clicking directly on video or container (not controls)
            if (e.target === this.video || e.target === this.container || e.target.classList.contains('watch-overlay')) {
                togglePlay();
            }
        });
        this.container.addEventListener('touchstart', showOverlay);
        this.controlsOverlay.addEventListener('focusin', showOverlay);
        this.controlsOverlay.addEventListener('focusout', resetOverlayTimer);

        this.video.addEventListener('play', resetOverlayTimer);
        this.video.addEventListener('pause', showOverlay);

        // Update Title when channel changes
        window.addEventListener('channelChanged', (e) => {
            if (channelNameEl && e.detail) {
                channelNameEl.textContent = e.detail.name || e.detail.tvgName || 'Live TV';
            }
            showOverlay();
        });

        // Initial state
        updatePlayUI();
        updateVolumeUI();
    }

    /**
     * Toggle fullscreen mode (cross-browser including Safari)
     */
    toggleFullscreen() {
        const isFullscreen = document.fullscreenElement || document.webkitFullscreenElement;

        if (isFullscreen) {
            if (document.exitFullscreen) {
                document.exitFullscreen();
            } else if (document.webkitExitFullscreen) {
                document.webkitExitFullscreen();
            }
        } else {
            const element = this.container;
            if (document.fullscreenEnabled !== false &&
                (document.fullscreenEnabled === true || !this.video?.webkitEnterFullscreen) && element.requestFullscreen) {
                element.requestFullscreen().catch(err => console.error('Fullscreen error:', err));
            } else if (document.webkitFullscreenEnabled !== false &&
                (document.webkitFullscreenEnabled === true || !this.video?.webkitEnterFullscreen) && element.webkitRequestFullscreen) {
                element.webkitRequestFullscreen();
            } else if (this.video.webkitEnterFullscreen) {
                // iOS Safari: use native video fullscreen
                this.video.webkitEnterFullscreen();
            }
        }
    }

    /**
     * Toggle Picture-in-Picture mode (cross-browser including Safari)
     */
    async togglePictureInPicture() {
        try {
            // Standard PiP API (Chrome, Edge, Firefox)
            if (document.pictureInPictureElement) {
                await document.exitPictureInPicture();
            } else if (document.pictureInPictureEnabled && this.video.readyState >= 2) {
                await this.video.requestPictureInPicture();
            }
            // Safari fallback using webkitPresentationMode
            else if (typeof this.video.webkitSetPresentationMode === 'function') {
                const mode = this.video.webkitPresentationMode;
                this.video.webkitSetPresentationMode(mode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
            }
        } catch (err) {
            if (err.name !== 'NotAllowedError') {
                console.error('Picture-in-Picture error:', err);
            }
        }
    }

    /**
     * Copy current stream URL to clipboard
     */
    copyStreamUrl() {
        if (!this.currentUrl) {
            console.warn('[Player] No stream URL to copy');
            return;
        }

        let streamUrl = this.currentUrl;

        // If it's a relative URL, make it absolute
        if (streamUrl.startsWith('/')) {
            streamUrl = NodeCastUrl.absolute(streamUrl);
        }

        const showPromptFallback = () => {
            prompt('Copy this URL:', streamUrl);
        };

        // navigator.clipboard is only available in secure contexts (HTTPS/localhost)
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(streamUrl).then(() => {
                // Show brief feedback
                const btn = document.getElementById('btn-copy-url');
                if (btn) {
                    const originalText = btn.textContent;
                    btn.textContent = '✓ Copied!';
                    setTimeout(() => {
                        btn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="icon"><path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg> Copy Stream URL`;
                    }, 1500);
                }
                console.log('[Player] Stream URL copied:', streamUrl);
            }).catch(() => {
                showPromptFallback();
            });
        } else {
            // Fallback for insecure contexts (HTTP)
            showPromptFallback();
        }
    }


    /**
     * Toggle captions menu visibility
     */
    toggleCaptionsMenu() {
        if (!this.captionsMenu) return;

        this.captionsMenuOpen = !this.captionsMenuOpen;

        if (this.captionsMenuOpen) {
            this.updateCaptionsTracks();
            this.captionsMenu.classList.remove('hidden');
        } else {
            this.captionsMenu.classList.add('hidden');
        }
    }

    /**
     * Close captions menu
     */
    closeCaptionsMenu() {
        if (!this.captionsMenu) return;
        this.captionsMenuOpen = false;
        this.captionsMenu.classList.add('hidden');
    }

    /**
     * Update available caption tracks in the menu
     */
    getCaptionTracks() {
        if (!this.captionTracks) this.captionTracks = new CaptionTracks(this.video, () => this.updateCaptionsTracks());
        return this.captionTracks;
    }

    updateCaptionsTracks() {
        if (!this.captionsList) return;
        this.getCaptionTracks().render(this.captionsList, () => this.closeCaptionsMenu());
    }

    selectCaptionTrack(index) {
        const tracks = this.getCaptionTracks();
        if (index < 0) tracks.off();
        else tracks.choices()[index]?.select();
        this.updateCaptionsTracks();
        this.closeCaptionsMenu();
    }

    init() {
        // Apply default/remembered volume
        this.loadViewerVolume();
        const volume = this.settings.rememberVolume ? this.settings.lastVolume : this.settings.defaultVolume;
        this.video.volume = volume / 100;
        if (this.viewerVolumeStorageKey() && this.settings.rememberVolume) {
            this.video.muted = this.viewerMuted === true;
        }

        // Save volume changes
        this.video.addEventListener('volumechange', () => {
            if (this.settings.rememberVolume) {
                this.settings.lastVolume = Math.round(this.video.volume * 100);
                this.saveSettings();
            }
        });

        // Setup custom video controls
        this.initCustomControls();

        // Detect video resolution when metadata loads (works for all streams)
        this.video.addEventListener('loadedmetadata', () => {
            if (this.video.videoHeight > 0) {
                this.currentStreamInfo = {
                    width: this.video.videoWidth,
                    height: this.video.videoHeight
                };
                this.updateQualityBadge();
                this.updatePendingQualityCapWarning(this.video.videoHeight);
            }
        });

        // Keyboard controls
        document.addEventListener('keydown', (e) => this.handleKeyboard(e));

        // Click on video shows overlay
        this.video.addEventListener('click', () => this.showNowPlayingOverlay());
    }

    /**
     * Show the now playing overlay briefly
     */
    showNowPlayingOverlay() {
        this.refreshProgrammeProgress();
        if (!this.currentChannel) return;

        // Clear existing timer
        if (this.overlayTimer) {
            clearTimeout(this.overlayTimer);
        }

        // Show overlay
        this.nowPlaying.classList.remove('hidden');
        document.getElementById('player-programme-info')?.setAttribute('aria-expanded', 'true');

        // Hide after duration
        this.overlayTimer = setTimeout(() => {
            this.hideNowPlayingOverlay();
        }, this.settings.overlayDuration * 1000);
    }

    /**
     * Hide the now playing overlay
     */
    hideNowPlayingOverlay() {
        if (this.overlayTimer) {
            clearTimeout(this.overlayTimer);
        }
        this.nowPlaying.classList.add('hidden');
        document.getElementById('player-programme-info')?.setAttribute('aria-expanded', 'false');
    }

    /**
     * Start a HLS transcode session
     */
    async requestPlaybackResource(url, options = {}) {
        const request = fetch(NodeCastUrl.resolve(url), options);
        this._pendingConnectionRequest = request;
        try {
            return await request;
        } finally {
            if (this._pendingConnectionRequest === request) {
                this._pendingConnectionRequest = null;
            }
        }
    }

    async startTranscodeSession(url, options = {}, signal = null) {
        this._pendingLeaseRequests += 1;
        try {
            return await this.createTranscodeSession(url, options, signal);
        } finally {
            this._pendingLeaseRequests -= 1;
        }
    }

    async createTranscodeSession(url, options = {}, signal = null) {
        console.log('[Player] Starting HLS transcode session...', options);
        const playId = this._playId;
        const res = await this.requestPlaybackResource('/api/transcode/session', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                url,
                ...options,
                livePlayback: true,
                playbackLeaseId: this.playbackLeaseId
            }),
            signal
        });
        if (!res.ok) {
            const detail = await res.json().catch(() => ({}));
            throw new Error(detail.reason || detail.error || 'Failed to start session');
        }
        const session = await res.json();
        if (signal?.aborted || this._playId !== playId) {
            await fetch(NodeCastUrl.resolve(`/api/transcode/${session.sessionId}`), {
                method: 'DELETE'
            }).catch(() => {});
            throw new DOMException('Playback request was replaced', 'AbortError');
        }
        this.currentSessionId = session.sessionId;
        this.linkManagedPlaybackTrace(session.diagnosticTraceId, playId);
        this.startPlaybackLeaseHeartbeat();
        return NodeCastUrl.resolve(session.playlistUrl);
    }

    async startQualityPlayback(channel, streamUrl, resolution, streamInfo, signal, playId) {
        const label = PlaybackQuality.getLabel(resolution);
        console.log(`[Player] Applying session quality cap: ${label}`);
        this.updateTranscodeStatus('transcoding', 'Transcoding (Video)');
        const playlistUrl = await this.startTranscodeSession(streamUrl, {
            videoMode: 'encode',
            maxResolution: resolution,
            videoCodec: streamInfo?.video,
            audioCodec: streamInfo?.audio,
            audioChannels: streamInfo?.audioChannels,
            videoHeight: Number(streamInfo?.height) || undefined
        }, signal);
        if (this._playId !== playId) return false;

        this.isApplyingVideoQualityCap = true;
        this.currentUrl = playlistUrl;
        this.playHls(playlistUrl, { playId });
        this.updateNowPlaying(channel);
        this.showNowPlayingOverlay();
        this.fetchEpgData(channel);
        window.dispatchEvent(new CustomEvent('channelChanged', { detail: channel }));
        return true;
    }

    isQualityCapRestrictive(resolution, streamInfo) {
        if (resolution === 'auto') return false;

        const requestedHeight = PlaybackQuality.getHeight(resolution);
        const sourceHeight = Number(streamInfo?.height) || 0;
        return !(requestedHeight > 0 && sourceHeight > 0 && sourceHeight <= requestedHeight);
    }

    /**
     * Prefer a channel format that succeeded after an automatic Xtream fallback.
     * This cache is intentionally session-only so a temporary provider failure
     * does not permanently override the configured global preference.
     */
    getPreferredXtreamStreamFormat(sourceId, streamId, configuredFormat = 'm3u8') {
        const key = `${String(sourceId)}:${String(streamId)}`;
        return this._xtreamStreamFormats.get(key) || configuredFormat;
    }

    rememberXtreamStreamFormat(sourceId, streamId, format) {
        if (
            sourceId === undefined ||
            sourceId === null ||
            streamId === undefined ||
            streamId === null ||
            !format
        ) {
            return;
        }
        const key = `${String(sourceId)}:${String(streamId)}`;
        this._xtreamStreamFormats.set(key, format);
    }

    /**
     * Some Xtream providers do not expose the HLS form of a live stream even
     * when HLS is the configured default. Retry the same channel once as raw
     * MPEG-TS, which the smart probe can then route through remux/transcode.
     */
    async getXtreamTransportFallback(channel, streamUrl, alreadyAttempted = false) {
        if (
            alreadyAttempted ||
            channel?.sourceType !== 'xtream' ||
            channel?.sourceId === undefined ||
            channel?.sourceId === null ||
            channel?.streamId === undefined ||
            channel?.streamId === null ||
            typeof streamUrl !== 'string' ||
            !streamUrl.toLowerCase().includes('.m3u8')
        ) {
            return null;
        }

        try {
            const result = await API.proxy.xtream.getStreamUrl(
                channel.sourceId,
                channel.streamId,
                'live',
                'ts'
            );
            return result?.url && result.url !== streamUrl ? result.url : null;
        } catch (error) {
            console.warn('[Player] Unable to prepare the Xtream MPEG-TS fallback:', error.message);
            return null;
        }
    }

    /**
     * Release the HLS.js instance and its audio recovery helper.
     */
    detachHlsPlayback() {
        this.audioRecovery?.dispose();
        this.audioRecovery = null;
        if (this.hls) {
            this.hls.destroy();
            this.hls = null;
        }
    }

    /**
     * Stop and cleanup current transcode session
     */
    async stopTranscodeSession() {
        this.stopPlaybackLeaseHeartbeat();
        if (this.currentSessionId) {
            const sessionId = this.currentSessionId;
            this.currentSessionId = null;
            // The session's playlist disappears as soon as the server deletes
            // it. Release HLS.js first so a live playlist refresh cannot reach
            // the session while the deletion is in flight.
            this.detachHlsPlayback();
            console.log('[Player] Stopping transcode session:', sessionId);
            try {
                await fetch(NodeCastUrl.resolve(`/api/transcode/${sessionId}`), { method: 'DELETE' });
            } catch (err) {
                console.error('Failed to stop session:', err);
            }
        }
    }

    /**
     * Start media playback while respecting browser autoplay policy. Startup
     * playback gets one muted retry because Firefox and other browsers may
     * reject unattended playback with sound. User-initiated playback keeps
     * the existing audible behavior.
     */
    async startVideoPlayback(playId = this._playId) {
        if (this._playId !== playId) return;
        try {
            await this.video.play();
            this.recordBrowserPlaybackStarted(playId);
            if (this._startupPlaybackId === playId) this._startupPlaybackId = null;
        } catch (err) {
            const canRetryMuted = err.name === 'NotAllowedError'
                && this._startupPlaybackId === playId
                && this._playId === playId
                && !this.video.muted;
            if (!canRetryMuted) throw err;

            this.video.muted = true;
            try {
                await this.video.play();
                this.recordBrowserPlaybackStarted(playId);
                this._startupPlaybackId = null;
                const muteButton = document.getElementById('btn-mute');
                if (muteButton) {
                    muteButton.title = 'Unmute — the browser blocked startup playback with sound';
                    muteButton.setAttribute('aria-label', muteButton.title);
                }
                console.info('[Player] Startup playback began muted because the browser blocked autoplay with sound.');
            } catch (mutedError) {
                this.video.muted = false;
                throw mutedError;
            }
        }
    }

    // Best-effort diagnostics only. Playback never waits for this request and
    // provider URLs, channel details, and browser errors are never sent.
    reportBrowserPlaybackPath(reason, playId) {
        if (this._playId !== playId) return;
        this.stopBrowserPlaybackRenewal();
        const attempt = { playId, tracePromise: null, queue: Promise.resolve(), started: false, closed: false };
        this.browserPlaybackAttempt = attempt;
        try {
            attempt.tracePromise = fetch(NodeCastUrl.resolve('/api/diagnostics/playback-path'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ reason })
            }).then(response => response.ok ? response.json() : null)
                .then(data => typeof data?.traceId === 'string' ? data.traceId : null)
                .catch(() => null);
        } catch {
            // Even an unavailable diagnostics endpoint must not affect playback.
            attempt.tracePromise = Promise.resolve(null);
        }
    }

    linkManagedPlaybackTrace(traceId, playId) {
        if (this._playId !== playId || typeof traceId !== 'string') return;
        this.stopBrowserPlaybackRenewal();
        this.browserPlaybackAttempt = {
            playId, tracePromise: Promise.resolve(traceId), queue: Promise.resolve(),
            started: false, closed: false
        };
    }

    reportBrowserPlaybackEvent(event, reason, playId = this._playId) {
        const attempt = this.browserPlaybackAttempt;
        if (!attempt || attempt.closed || attempt.playId !== playId || this._playId !== playId) return;
        attempt.queue = attempt.queue.then(async () => {
            const traceId = await attempt.tracePromise;
            if (!traceId) return;
            await fetch(NodeCastUrl.resolve(`/api/diagnostics/playback/${encodeURIComponent(traceId)}/events`), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ event, reason }),
                keepalive: reason === 'page_closed'
            });
        }).catch(() => {});
    }

    recordBrowserPlaybackStarted(playId) {
        const attempt = this.browserPlaybackAttempt;
        if (!attempt || attempt.started || attempt.playId !== playId || this._playId !== playId) return;
        attempt.started = true;
        this.reportBrowserPlaybackEvent('browser_playback_started', 'media_playing', playId);
        this.startBrowserPlaybackRenewal(playId);
    }

    startBrowserPlaybackRenewal(playId) {
        this.stopBrowserPlaybackRenewal();
        this.browserPlaybackRenewalTimer = setInterval(() => {
            const attempt = this.browserPlaybackAttempt;
            if (!attempt || attempt.closed || !attempt.started || attempt.playId !== playId || this._playId !== playId) {
                this.stopBrowserPlaybackRenewal();
                return;
            }
            attempt.queue = attempt.queue.then(async () => {
                const traceId = await attempt.tracePromise;
                if (!traceId) return;
                await fetch(NodeCastUrl.resolve(`/api/diagnostics/playback/${encodeURIComponent(traceId)}/renew`), {
                    method: 'POST'
                });
            }).catch(() => {});
        }, 10 * 60 * 1000);
    }

    stopBrowserPlaybackRenewal() {
        clearInterval(this.browserPlaybackRenewalTimer);
        this.browserPlaybackRenewalTimer = null;
    }

    reportBrowserPlaybackFailure(error, playId = this._playId) {
        if (error?.name === 'AbortError') return;
        this.reportBrowserPlaybackEvent('browser_playback_failed',
            error?.name === 'NotAllowedError' ? 'start_blocked' : 'start_failed', playId);
    }

    finishBrowserPlayback(reason = 'browser_stopped') {
        const attempt = this.browserPlaybackAttempt;
        if (!attempt || attempt.closed) return;
        this.stopBrowserPlaybackRenewal();
        this.reportBrowserPlaybackEvent('browser_playback_stopped', reason, attempt.playId);
        attempt.closed = true;
        this.browserPlaybackAttempt = null;
    }

    /**
     * Play a channel
     */
    isCurrentHlsEvent(playId, activeHls) {
        return this._playId === playId && this.hls === activeHls;
    }

    recordVariantFallback(status) {
        const allowed = ['blocked', 'busy', 'exhausted', 'no_alternative', 'requested', 'failed', 'cancelled', 'dispatched'];
        if (!allowed.includes(status)) return;
        const events = this.variantFallbackEvents || (this.variantFallbackEvents = []);
        events.push({status, at: Date.now()});
        if (events.length > 32) events.splice(0, events.length - 32);
    }

    getVariantFallbackEvents() {
        return (this.variantFallbackEvents || []).filter(e=>Date.now()-e.at <= 3600000).map(e=>({...e}));
    }

    canTryAlternativeStream(channel, playId) {
        const multi = window.app?.multiview?.session;
        return this._playId === playId && this.currentChannel === channel &&
            channel.type !== 'archive' && !this.qualityChanging &&
            !this.timeshiftControls?.client && !this.video.paused &&
            !multi?.pending && !multi?.tiles?.size &&
            !!document.getElementById('live-auto-variant-fallback')?.checked;
    }

    async tryAlternativeStream(channel, playId) {
        const eligible = () => this.canTryAlternativeStream(channel, playId);
        if (!eligible()) { this.recordVariantFallback('blocked'); return; }
        if (this.variantFallbackPending) { this.recordVariantFallback('busy'); return; }
        const list = window.app?.channelList;
        if (!list || !window.ChannelVariants) return;
        const catalogue = (list.guideChannels || []).filter(c => !list.isHidden('channel', c.sourceId, c.streamId || c.id));
        const key = ChannelVariants.key(channel);
        if (this.variantFallbackKey !== key) { this.variantFallbackKey = key; this.variantAttempted = new Set(); }
        this.variantAttempted.add(String(channel.id));
        // At most two alternate streams per playback chain.
        if (this.variantAttempted.size >= 3) { this.recordVariantFallback('exhausted'); return; }
        const next = ChannelVariants.alternatives(channel, catalogue, this.variantAttempted)[0];
        if (!next) { this.recordVariantFallback('no_alternative'); return; }
        this.variantAttempted.add(String(next.id));
        const pending = {};
        this.variantFallbackPending = pending;
        this.recordVariantFallback('requested');
        try {
            await list.playChannelRecord(next, { variantFallback: true, throwOnError: true, fallbackGuard: eligible });
            this.recordVariantFallback(this.currentChannel === next ? 'dispatched' : 'cancelled');
        } catch (error) {
            this.recordVariantFallback('failed');
            console.warn('[Player] Alternative stream failed');
        } finally {
            if (this.variantFallbackPending === pending) this.variantFallbackPending = null;
        }
    }

    beginBurstSyncTransition() {
        const client=this.timeshiftControls?.client;
        if(this.burstSyncTransition||!client||!this.timeshiftControls.ready||
            !this.currentChannel||!this.sourceUrl)return null;
        const transition={client,channel:this.currentChannel,streamUrl:this.sourceUrl,released:false};
        this.burstSyncTransition=transition;this.timeshiftControls.render();
        return transition;
    }

    acceptBurstSyncHandoff(transition) {
        if(this.burstSyncTransition!==transition)return false;
        if(transition.released)return true;
        if(!this.timeshiftControls.acceptServerRelease(transition.client))return false;
        transition.released=true;
        // No second provider detach, and no automatic fallback while the
        // server holds exclusive BurstSync ownership.
        this.stop({burstSyncInternal:true});
        return true;
    }

    async finishBurstSyncTransition(transition,result,{resume=false}={}) {
        if(this.burstSyncTransition!==transition)return false;
        if(result?.dvrState==='unchanged'&&!transition.released){
            this.burstSyncTransition=null;this.timeshiftControls.render();return true;
        }
        if(result?.dvrState!=='released'||!this.acceptBurstSyncHandoff(transition)||
            result.canResumeSingle!==true)return false;
        this.burstSyncTransition=null;this.timeshiftControls.render();
        if(resume&&this.app.currentPage==='live'&&this.currentChannel===transition.channel)
            await this.play(transition.channel,transition.streamUrl,{timeshift:true}).catch(()=>{});
        return true;
    }

    async play(channel, streamUrl, {
        preserveQuality = false,
        skipProbe = false,
        throwOnError = false,
        qualitySourceInfo = null,
        forceDirectFallback = false,
        xtreamFormatFallbackAttempted = false,
        xtreamFallbackFormat = null,
        startupPlayback = false,
        timeshift = true,
        variantFallback = false,
        hevcDirectAttempted = false
    } = {}) {
        if(this.burstSyncTransition){
            this.updateTranscodeStatus('error','Waiting for confirmed BurstSync connection release');
            if(throwOnError)throw new Error('BurstSync connection release is unconfirmed');
            return;
        }
        if (!variantFallback) {
            this.variantFallbackKey = null;
            this.variantAttempted = new Set();
            this.variantFallbackPending = null;
        }
        this.finishBrowserPlayback('browser_replaced');
        const dvrHandoff = this.timeshiftControls?.stopForHandoff();
        dvrHandoff?.catch(() => {});
        const playId = ++this._playId;
        this._startupPlaybackId = startupPlayback ? playId : null;
        const previousPendingRequest = this._pendingConnectionRequest;
        this._playAbortController?.abort();
        const playAbortController = new AbortController();
        this._playAbortController = playAbortController;
        if (!preserveQuality) {
            this.sourceStreamInfo = null;
        }
        this.currentChannel = channel;
        this.sourceUrl = streamUrl;
        this.isUsingProxy = false;
        this.qualityCapWarning = null;
        this.qualityCapPending = false;
        if (!preserveQuality) {
            this.playbackQuality = 'auto';
            this.updateQualityMenu();
        }

        try {
            try { await dvrHandoff; }
            catch {
                const error = new Error('Previous DVR connection release could not be confirmed');
                error.code = 'DVR_HANDOFF_UNCONFIRMED';
                throw error;
            }
            if (this._playId !== playId) return;
            // Wait for an aborted probe/session request to settle before opening
            // another provider connection.
            if (previousPendingRequest) {
                await previousPendingRequest.catch(() => {});
            }
            if (this._playId !== playId) return;

            // Stop any WatchPage playback (movies/series) before starting Live TV
            window.app?.pages?.watch?.stop?.();

            // Provider accounts often allow only one active stream. Ensure the
            // previous FFmpeg session is gone before beginning the next one.
            await this.stopArchiveSession();
            if (this._playId !== playId) return;
            await this.stopTranscodeSession();
            if (this._playId !== playId) return;
            this.stop({ keepPlaybackRequest: true, skipSessionCleanup: true });
            this.isApplyingVideoQualityCap = false;
            this.updateTranscodeStatus('hidden');

            // Hide "select a channel" overlay
            this.overlay.classList.add('hidden');

            // Show custom controls overlay
            this.controlsOverlay?.classList.remove('hidden');
            this.loadingSpinner?.classList.add('show');

            // Determine if HLS or direct stream
            this.currentUrl = streamUrl;
            this.timeshiftControls?.render();

            if (channel?.type === 'archive') {
                // Server-side conversion only: no provider URL or live probe.
                const fail = () => {
                    if (this._playId !== playId) return;
                    this.stop();
                    this.showError('Replay is unavailable or conversion failed');
                };
                const client = this.archiveClient = new window.ArchiveClient({ onFailure: fail });
                this.updateTranscodeStatus('transcoding', 'Preparing replay…');
                try {
                    const playlist = await client.start(channel.sourceId, channel.streamId ?? channel.id, channel.archiveRequest);
                    if (this._playId !== playId || !playlist) return;
                    this.currentUrl = playlist;
                    this.updateNowPlaying(channel);
                    this.showNowPlayingOverlay();
                    this.updateTranscodeStatus('direct', 'Provider replay');
                    this.playHls(playlist, { playId, archive: true, onFatal: fail });
                } catch (error) {
                    if (this._playId !== playId) return;
                    fail();
                    if (throwOnError) throw error;
                }
                return;
            }

            const dvrEligible = timeshift && !forceDirectFallback && !skipProbe &&
                this.timeshiftControls && window.TimeshiftControls.supports(channel) &&
                this.playbackQuality === 'auto' && !this.settings.forceTranscode &&
                !this.settings.forceVideoTranscode && !this.settings.forceRemux &&
                !this.settings.upscaleEnabled &&
                (channel.sourceType !== 'xtream' || /\.m3u8(?:[?#]|$)/i.test(streamUrl));

            // A manual switch already has the original source information from
            // the active stream. Reuse it rather than opening another provider
            // connection, and give single-connection providers time to release
            // the previous browser request.
            if (!forceDirectFallback && this.playbackQuality !== 'auto' && qualitySourceInfo) {
                await new Promise(resolve => setTimeout(resolve, 900));
                if (this._playId !== playId) return;
            }

            // CHECK: Auto Transcode (Smart) - probe first, then decide
            if (!forceDirectFallback && (this.settings.autoTranscode || dvrEligible) && !skipProbe) {
                console.log('[Player] Probing stream for playback profile...');
                try {
                    let info = qualitySourceInfo ? { ...qualitySourceInfo } : null;
                    if (info) {
                        console.log('[Player] Reusing original stream information for quality change');
                    } else {
                        const probeRes = await this.requestPlaybackResource(
                            `/api/probe?url=${encodeURIComponent(streamUrl)}`
                        );
                        info = await probeRes.json();
                        if (!probeRes.ok || info.error) {
                            throw new Error(info.error || `Probe request failed (${probeRes.status})`);
                        }
                    }
                    if (this._playId !== playId) return;
                    console.log(`[Player] Probe result: video=${info.video}, audio=${info.audio}, ${info.width}x${info.height}, compatible=${info.compatible}`);

                    if (xtreamFallbackFormat) {
                        this.rememberXtreamStreamFormat(
                            channel?.sourceId,
                            channel?.streamId,
                            xtreamFallbackFormat
                        );
                    }

                    // Keep the original probe result separate from the rendered
                    // output resolution. The latter changes while a cap is active.
                    this.sourceStreamInfo = { ...info };
                    this.currentStreamInfo = info;
                    this.updateQualityBadge();

                    const globalResolution = this.settings.maxResolution || '1080p';
                    const globalHeight = PlaybackQuality.getHeight(globalResolution);
                    if (dvrEligible) {
                        const profile = this.selectDvrProfile(info, globalHeight);
                        if (profile && await this.startAutomaticDvr(channel, streamUrl, info, profile, playId, {
                            variantFallback, xtreamFormatFallbackAttempted, xtreamFallbackFormat,
                            startupPlayback, hevcDirectAttempted
                        })) return;
                        if (this._playId !== playId) return;
                        this.updateTranscodeStatus('warning', 'DVR unavailable — using live playback');
                    }

                    // Probing for DVR must not turn smart transcoding on when disabled.
                    if (this.settings.autoTranscode) {
                        if (this.playbackQuality === 'auto' && globalHeight > 0 && !(info.height > 0)) {
                            this.qualityCapPending = true;
                        }
                        if (this.playbackQuality === 'auto' && globalHeight > 0 && info.height > globalHeight) {
                            try {
                                await this.startQualityPlayback(
                                    channel,
                                    streamUrl,
                                    globalResolution,
                                    info,
                                    playAbortController.signal,
                                    playId
                                );
                                return;
                            } catch (qualityError) {
                                const label = PlaybackQuality.getLabel(globalResolution);
                                const originalLabel = this.getQualityLabel(info.height) || 'original quality';
                                console.warn(`[Player] ${label} global quality cap unavailable; continuing direct playback:`, qualityError.message);
                                this.qualityCapWarning = `${label} limit unavailable · Playing original at ${originalLabel}`;
                            }
                        }

                        this.getCaptionTracks().setProbe(info, streamUrl);

                        const shouldUpscale = this.settings.upscaleEnabled && this.playbackQuality === 'auto';
                        if (this.isQualityCapRestrictive(this.playbackQuality, info)) {
                            await this.startQualityPlayback(
                                channel,
                                streamUrl,
                                this.playbackQuality,
                                info,
                                playAbortController.signal,
                                playId
                            );
                            return;
                        } else if (!hevcDirectAttempted && channel.type !== 'archive' &&
                            this.canAttemptDirectHevc(info, streamUrl, globalHeight, shouldUpscale)) {
                            const needsProxy = this.settings.forceProxy || streamUrl.includes('pluto.tv');
                            this.isUsingProxy = needsProxy;
                            const directUrl = needsProxy ? this.getProxiedUrl(streamUrl) : streamUrl;
                            this.currentUrl = directUrl;
                            this.updateTranscodeStatus('direct', 'Direct HEVC (experimental)');
                            let retrying = false;
                            const onFatal = () => {
                                if (retrying || this._playId !== playId) return;
                                retrying = true;
                                void this.play(channel, streamUrl, {
                                    preserveQuality: true, qualitySourceInfo: info,
                                    timeshift: false, hevcDirectAttempted: true, variantFallback,
                                    xtreamFormatFallbackAttempted, startupPlayback
                                }).catch(() => {});
                            };
                            this.playHls(directUrl, { playId, onFatal });
                            this.updateNowPlaying(channel);
                            this.showNowPlayingOverlay();
                            this.fetchEpgData(channel);
                            window.dispatchEvent(new CustomEvent('channelChanged', { detail: channel }));
                            return;
                        } else if (info.needsTranscode || shouldUpscale) {
                            // Incompatible audio (AC3/EAC3/DTS) or Upscaling enabled - use transcode session
                            console.log(`[Player] Auto: Using HLS transcode session (${shouldUpscale ? 'Upscaling' : 'Incompatible audio/video'})`);

                            // Heuristic: If video is h264, it's likely compatible, so only copy video (audio transcode only)
                            // BUT: If upscaling is enabled, we MUST encode.
                            const videoMode = (info.video && info.video.includes('h264') && !shouldUpscale) ? 'copy' : 'encode';
                            const statusText = videoMode === 'copy' ? 'Transcoding (Audio)' : (shouldUpscale ? 'Upscaling' : 'Transcoding (Video)');
                            const statusMode = shouldUpscale ? 'upscaling' : 'transcoding';

                            this.updateTranscodeStatus(statusMode, statusText);
                            const playlistUrl = await this.startTranscodeSession(streamUrl, {
                                videoMode,
                                videoCodec: info.video,
                                audioCodec: info.audio,
                                audioChannels: info.audioChannels,
                                videoHeight: info.height
                            }, playAbortController.signal);
                            if (this._playId !== playId) return;
                            this.currentUrl = playlistUrl; // Update currentUrl for HLS reload

                            this.playHls(playlistUrl, { playId });

                            this.updateNowPlaying(channel);
                            this.showNowPlayingOverlay();
                            this.fetchEpgData(channel);
                            window.dispatchEvent(new CustomEvent('channelChanged', { detail: channel }));
                            return;
                        } else if (info.needsRemux) {
                            // Firefox can render the fragmented-MP4 video while
                            // silently dropping its remuxed AAC audio. Use the HLS
                            // session path there, copying video and normalizing audio.
                            if (NodeCastUrl.prefersHlsRemuxFallback()) {
                                console.log('[Player] Auto: Using compatible HLS remux');
                                this.updateTranscodeStatus('remuxing', 'Remux (Compatible)');
                                const playlistUrl = await this.startTranscodeSession(streamUrl, {
                                    videoMode: 'copy',
                                    videoCodec: info.video,
                                    audioCodec: info.audio,
                                    audioChannels: info.audioChannels,
                                    forceAudioTranscode: true
                                }, playAbortController.signal);
                                if (this._playId !== playId) return;
                                this.currentUrl = playlistUrl;
                                this.playHls(playlistUrl, { playId });
                                this.updateNowPlaying(channel);
                                this.showNowPlayingOverlay();
                                this.fetchEpgData(channel);
                                window.dispatchEvent(new CustomEvent('channelChanged', { detail: channel }));
                                return;
                            }

                            // Other browsers retain the lower-overhead direct remux.
                            console.log('[Player] Auto: Using remux (.ts container)');
                            this.updateTranscodeStatus('remuxing', 'Remux (Auto)');
                            this.reportBrowserPlaybackPath('auto_remux', playId);
                            const remuxUrl = this.getRemuxUrl(streamUrl, info);
                            this.currentUrl = remuxUrl;
                            this.getCaptionTracks().useNative();
                            this.video.src = remuxUrl;
                            this.startVideoPlayback(playId).catch(e => {
                                this.reportBrowserPlaybackFailure(e, playId);
                                if (e.name !== 'AbortError') console.log('[Player] Autoplay prevented:', e);
                            });
                            this.updateNowPlaying(channel);
                            this.showNowPlayingOverlay();
                            this.fetchEpgData(channel);
                            window.dispatchEvent(new CustomEvent('channelChanged', { detail: channel }));
                            return;
                        }
                        // Compatible - fall through to normal HLS.js path
                        console.log('[Player] Auto: Using HLS.js (compatible)');
                    }
                } catch (err) {
                    if (err.code === 'DVR_HANDOFF_UNCONFIRMED') throw err;
                    if (err.name === 'AbortError' || this._playId !== playId) return;

                    const fallbackUrl = await this.getXtreamTransportFallback(
                        channel,
                        streamUrl,
                        xtreamFormatFallbackAttempted
                    );
                    if (fallbackUrl && this._playId === playId) {
                        console.warn('[Player] Xtream HLS unavailable. Retrying this source as MPEG-TS.');
                        return this.play(channel, fallbackUrl, {
                            preserveQuality,
                            throwOnError,
                            timeshift,
                            xtreamFormatFallbackAttempted: true,
                            xtreamFallbackFormat: 'ts',
                            startupPlayback
                        });
                    }

                    console.warn('[Player] Probe failed, using normal playback:', err.message);
                    this.qualityCapPending = this.playbackQuality === 'auto';
                    // Continue with normal playback on probe failure
                }
            }

            // Without smart probing, enforce a manual cap when its source height
            // is unknown or known to exceed the requested limit. A known
            // non-restrictive cap can retain the source's normal playback path.
            if (
                !forceDirectFallback
                && this.isQualityCapRestrictive(this.playbackQuality, qualitySourceInfo)
            ) {
                await this.startQualityPlayback(
                    channel,
                    streamUrl,
                    this.playbackQuality,
                    null,
                    playAbortController.signal,
                    playId
                );
                return;
            }

            // CHECK: Force Video Transcode (Full) or Upscaling
            if (!forceDirectFallback && (this.settings.forceVideoTranscode || this.settings.upscaleEnabled)) {
                const statusText = this.settings.upscaleEnabled ? 'Upscaling' : 'Transcoding (Video)';
                const statusMode = this.settings.upscaleEnabled ? 'upscaling' : 'transcoding';
                console.log(`[Player] ${statusText} enabled. Starting session (encode)...`);
                this.updateTranscodeStatus(statusMode, statusText);
                const playlistUrl = await this.startTranscodeSession(
                    streamUrl,
                    { videoMode: 'encode' },
                    playAbortController.signal
                );
                if (this._playId !== playId) return;
                this.currentUrl = playlistUrl;

                // Load HLS
                this.updateNowPlaying(channel, 'Transcoding (Video)');
                // ... (rest is same logic flow, simplified by just falling through to playHls call if I refactored)
                // But for minimize drift, I'll copy the block logic for HLS playback init
                // Actually, I can just fall through if I set looksLikeHls = true?
                // No, play logic is sequential.
                if (Hls.isSupported()) {
                    // Start HLS
                    // ... this repeats code. I should probably just set currentUrl and let HLS block handle?
                    // But HLS block is lower down.
                    // I will just execute the HLS init here as before.

                    this.playHls(playlistUrl, { playId });
                    return; // Exit
                }
            }

            // CHECK: Force Audio Transcode (Copy Video) - legacy forceTranscode setting
            if (!forceDirectFallback && this.settings.forceTranscode) {
                console.log('[Player] Force Audio Transcode enabled. Starting session (copy)...');
                this.updateTranscodeStatus('transcoding', 'Transcoding (Audio)');

                // Probe to get video codec for HEVC tag handling
                let videoCodec = 'unknown';
                try {
                    const probeRes = await this.requestPlaybackResource(
                        `/api/probe?url=${encodeURIComponent(streamUrl)}`
                    );
                    const info = await probeRes.json();
                    if (this._playId !== playId) return;
                    videoCodec = info.video;
                } catch (e) {
                    if (e.name === 'AbortError' || this._playId !== playId) return;
                    console.warn('Probe failed for force audio, assuming h264');
                }

                const playlistUrl = await this.startTranscodeSession(
                    streamUrl,
                    { videoMode: 'copy', videoCodec },
                    playAbortController.signal
                );
                if (this._playId !== playId) return;
                this.currentUrl = playlistUrl;

                console.log('[Player] Playing transcoded HLS stream:', playlistUrl);
                this.playHls(playlistUrl, { playId });

                // Update UI and dispatch events
                this.updateNowPlaying(channel);
                this.showNowPlayingOverlay();
                this.fetchEpgData(channel);
                window.dispatchEvent(new CustomEvent('channelChanged', { detail: channel }));
                return; // Exit early
            }

            // Proactively use proxy for:
            // 1. User enabled "Force Proxy" in settings
            // 2. Known CORS-restricted domains (like Pluto TV)
            // Note: Xtream sources are NOT auto-proxied because many providers IP-lock streams
            const proxyRequiredDomains = ['pluto.tv'];
            const needsProxy = this.settings.forceProxy || proxyRequiredDomains.some(domain => streamUrl.includes(domain));

            this.isUsingProxy = needsProxy;
            const finalUrl = needsProxy ? this.getProxiedUrl(streamUrl) : streamUrl;

            // Detect if this is likely an HLS stream (has .m3u8 in URL)
            const looksLikeHls = finalUrl.includes('.m3u8') || finalUrl.includes('m3u8');

            // Check if this looks like a raw stream (no HLS manifest, no common video extensions)
            // This includes .ts files AND extension-less URLs that might be TS streams
            const isRawTs = finalUrl.includes('.ts') && !finalUrl.includes('.m3u8');
            const isExtensionless = !finalUrl.includes('.m3u8') &&
                !finalUrl.includes('.mp4') &&
                !finalUrl.includes('.mkv') &&
                !finalUrl.includes('.avi') &&
                !finalUrl.includes('.ts');

            // Force Remux: Route through FFmpeg for container conversion
            // Applies to: 1) .ts streams when detected, or 2) ALL non-HLS streams when enabled
            if (!forceDirectFallback && this.settings.forceRemux && (isRawTs || isExtensionless)) {
                console.log('[Player] Force Remux enabled. Routing through FFmpeg remux...');
                console.log('[Player] Stream type:', isRawTs ? 'Raw TS' : 'Extension-less (assumed TS)');

                if (NodeCastUrl.prefersHlsRemuxFallback()) {
                    this.updateTranscodeStatus('remuxing', 'Remux (Compatible)');
                    const playlistUrl = await this.startTranscodeSession(
                        streamUrl,
                        {
                            videoMode: 'copy',
                            videoCodec: this.currentStreamInfo?.video || 'h264',
                            audioCodec: this.currentStreamInfo?.audio,
                            audioChannels: this.currentStreamInfo?.audioChannels,
                            forceAudioTranscode: true
                        },
                        playAbortController.signal
                    );
                    if (this._playId !== playId) return;
                    this.currentUrl = playlistUrl;
                    this.playHls(playlistUrl, { playId });
                    this.updateNowPlaying(channel);
                    this.showNowPlayingOverlay();
                    this.fetchEpgData(channel);
                    window.dispatchEvent(new CustomEvent('channelChanged', { detail: channel }));
                    return;
                }

                this.updateTranscodeStatus('remuxing', 'Remux (Force)');
                this.reportBrowserPlaybackPath('forced_remux', playId);
                const remuxUrl = this.getRemuxUrl(streamUrl);
                this.getCaptionTracks().useNative();
                this.video.src = remuxUrl;
                this.startVideoPlayback(playId).catch(e => {
                    this.reportBrowserPlaybackFailure(e, playId);
                    if (e.name !== 'AbortError') console.log('[Player] Autoplay prevented:', e);
                });

                // Update UI and dispatch events
                this.updateNowPlaying(channel);
                this.showNowPlayingOverlay();
                this.fetchEpgData(channel);
                window.dispatchEvent(new CustomEvent('channelChanged', { detail: channel }));
                return;
            }

            // If raw TS detected without Force Remux enabled, show error
            if (isRawTs && !this.settings.forceRemux) {
                console.warn('[Player] Raw MPEG-TS stream detected. Browsers cannot play .ts files directly.');
                this.showError(
                    'This stream uses raw MPEG-TS format (.ts) which browsers cannot play directly.<br><br>' +
                    '<strong>To fix this:</strong><br>' +
                    '1. Enable <strong>"Force Remux"</strong> in Settings → Streaming<br>' +
                    '2. Or configure your source to output HLS (.m3u8) format'
                );
                return;
            }

            // Priority 1: Use HLS.js for HLS streams on browsers that support it
            if (looksLikeHls && Hls.isSupported()) {
                this.updateTranscodeStatus('direct', 'Direct HLS');
                this.reportBrowserPlaybackPath(needsProxy ? 'proxied_hls' : 'direct_hls', playId);

                const activeHls = this.createActiveHls(playId);
                this.hls.loadSource(finalUrl);
                this.hls.attachMedia(this.video);

                this.hls.on(Hls.Events.MANIFEST_PARSED, () => {
                    if (!this.isCurrentHlsEvent(playId, activeHls)) return;
                    this.startVideoPlayback(playId).catch(e => {
                        this.reportBrowserPlaybackFailure(e, playId);
                        if (e.name !== 'AbortError') console.log('Autoplay prevented:', e);
                    });
                });

                this.hls.on(Hls.Events.LEVEL_SWITCHED, (event, data) => {
                    if (!this.isCurrentHlsEvent(playId, activeHls)) return;
                    const height = Number(this.hls?.levels?.[data.level]?.height) || 0;
                    if (height > 0) {
                        this.currentStreamInfo = { ...this.currentStreamInfo, height };
                        this.updateQualityBadge();
                        this.updatePendingQualityCapWarning(height);
                    }
                });

                // Re-attach error handler for the new Hls instance
                this.hls.on(Hls.Events.ERROR, (event, data) => {
                    if (this._playId !== playId || this.hls !== activeHls) return;
                    if (data.fatal) {
                        const isCorsLikely = data.type === Hls.ErrorTypes.NETWORK_ERROR ||
                            (data.type === Hls.ErrorTypes.MEDIA_ERROR && data.details === 'fragParsingError');

                        // Don't proxy if it's already a local API URL
                        const isLocalApi = NodeCastUrl.isApi(this.currentUrl);

                        if (isCorsLikely && !this.isUsingProxy && !isLocalApi) {
                            console.log('CORS/Network error detected, retrying via proxy...', data.details);
                            this.isUsingProxy = true;
                            this.reportBrowserPlaybackEvent('browser_proxy_retry', 'proxy_retry', playId);
                            this.reportBrowserPlaybackEvent('browser_path_selected', 'proxied_hls', playId);
                            this.hls.loadSource(this.getProxiedUrl(this.currentUrl));
                            this.hls.startLoad();
                        } else {
                            if (this.audioRecovery.requestMediaError(data, Hls.ErrorTypes.MEDIA_ERROR)) return;
                            this.reportBrowserPlaybackEvent('browser_playback_failed', 'hls_failed', playId);
                            console.error('Fatal HLS error:', data);
                            void this.tryAlternativeStream(channel, playId);
                        }
                    } else {
                        this.audioRecovery.requestMediaError(data, Hls.ErrorTypes.MEDIA_ERROR);
                    }
                });
            } else if (looksLikeHls && (
                this.video.canPlayType('application/vnd.apple.mpegurl') === 'probably' ||
                this.video.canPlayType('application/vnd.apple.mpegurl') === 'maybe')) {
                // Priority 2: Native HLS support (Safari on iOS/macOS where HLS.js may not work)
                this.updateTranscodeStatus('direct', 'Direct Native');
                this.reportBrowserPlaybackPath(needsProxy ? 'proxied_hls' : 'native_hls', playId);
                this.getCaptionTracks().useNative();
                this.video.src = finalUrl;
                this.startVideoPlayback(playId).catch(e => {
                    if (e.name === 'AbortError') return; // Ignore interruption by new load
                    if (this._playId !== playId) return;
                    console.log('Autoplay prevented, trying proxy if CORS error:', e);
                    if (!this.isUsingProxy) {
                        this.isUsingProxy = true;
                        this.reportBrowserPlaybackEvent('browser_proxy_retry', 'proxy_retry', playId);
                        this.reportBrowserPlaybackEvent('browser_path_selected', 'proxied_hls', playId);
                        this.video.src = this.getProxiedUrl(streamUrl);
                        this.startVideoPlayback(playId).catch(err => {
                            this.reportBrowserPlaybackFailure(err, playId);
                            if (err.name !== 'AbortError') console.error('Proxy play failed:', err);
                        });
                    } else {
                        this.reportBrowserPlaybackFailure(e, playId);
                    }
                });
            } else {
                // Priority 3: Try direct playback for non-HLS streams
                this.updateTranscodeStatus('direct', 'Direct Play');
                this.reportBrowserPlaybackPath('direct_media', playId);
                this.getCaptionTracks().useNative();
                this.video.src = finalUrl;
                this.startVideoPlayback(playId).catch(e => {
                    this.reportBrowserPlaybackFailure(e, playId);
                    if (e.name !== 'AbortError') console.log('Autoplay prevented:', e);
                });
            }

            // Update now playing info
            if (this.qualityCapWarning) {
                this.updateTranscodeStatus('warning', this.qualityCapWarning);
            }
            this.updateNowPlaying(channel);

            // Show the now playing overlay
            this.showNowPlayingOverlay();

            // Fetch EPG data for this channel
            this.fetchEpgData(channel);

            // Dispatch event
            window.dispatchEvent(new CustomEvent('channelChanged', { detail: channel }));

        } catch (err) {
            if (err.name === 'AbortError' || this._playId !== playId) return;
            if (throwOnError) throw err;
            console.error('Error playing channel:', err);
            this.showError(err.code === 'DVR_HANDOFF_UNCONFIRMED' ? 'Previous DVR connection release could not be confirmed. Retry after the connection clears.' : 'Failed to play channel');
        }
    }

    canPlayNativeHls() {
        const support = this.video?.canPlayType?.('application/vnd.apple.mpegurl');
        return support === 'probably' || support === 'maybe';
    }

    createActiveHls(playId, timeshift = false, archive = false, instantDvrStartupSeconds = null) {
        this.audioRecovery?.dispose();
        const config = this.getHlsConfig({ live: !archive });
        if (timeshift || archive) {
            // Never force a DVR viewer who has intentionally rewound to jump
            // back to the buffered live edge.
            if (timeshift) {
                config.liveMaxLatencyDuration = Infinity;
                if (Number.isInteger(instantDvrStartupSeconds) && instantDvrStartupSeconds >= 0 && instantDvrStartupSeconds <= 30) {
                    config.liveSyncDuration = Math.min(this.getLiveBufferSeconds(), Math.max(4, instantDvrStartupSeconds));
                }
            }
            else config.liveMaxLatencyDurationCount = Infinity;
            config.maxLiveSyncPlaybackRate = 1;
        }
        if (archive) config.startPosition = 0;
        const hls = this.hls = new Hls(config);
        if (!timeshift && !archive) {
            // HLS.js uses the byte budget as well as the time target. Increase
            // the budget for the selected high-bitrate rendition, not every 4K
            // channel indiscriminately. Cap the budget and leave the user's live latency target unchanged.
            const adaptBuffer = (event, data) => {
                if (this.hls !== hls || this._playId !== playId) return;
                const level = hls.levels?.[data?.level];
                hls.config.maxBufferSize = this.getLiveBufferBudget(level, config.maxBufferLength);
            };
            hls.on(Hls.Events.LEVEL_SWITCHING, adaptBuffer);
        }
        const captions = this.getCaptionTracks();
        captions.bindHls(hls, Hls.Events);
        this.audioRecovery = new HlsAudioRecovery(hls, this.video, Hls.Events,
            () => this.hls === hls && this._playId === playId,
            {
                beforeRecovery: () => captions.prepareMediaRecovery(),
                // DVR is already packaged as HLS; its timestamp
                // discontinuities do not require speculative decoder resets.
                recoverOnDiscontinuity: !timeshift,
                enableStallRecovery: !archive,
                monitorLiveProgress: !timeshift && !archive
            });
        return hls;
    }

    /**
     * Helper to play HLS stream (reduces duplication)
     */
    playHls(url, { playId = this._playId, timeshift = false, archive = false, instantDvrStartupSeconds = null, onFatal = null } = {}) {
        this.audioRecovery?.dispose();
        this.audioRecovery = null;
        if (this.hls) {
            this.hls.destroy();
            this.hls = null;
        }

        // iOS before 17.1 has no Media Source Extensions, so HLS.js cannot run,
        // but WebKit plays HLS playlists natively.
        if (!Hls.isSupported() && this.canPlayNativeHls()) {
            this.getCaptionTracks().useNative();
            if (onFatal) {
                this.video.addEventListener('error', () => {
                    if (this._playId === playId) onFatal();
                }, { once: true, signal: this._playAbortController?.signal });
            }
            this.video.src = url;
            this.startVideoPlayback(playId).catch(e => {
                this.reportBrowserPlaybackFailure(e, playId);
                if (e.name !== 'AbortError') console.log('Autoplay prevented:', e);
            });
            return;
        }

        if (!Hls.isSupported() && onFatal) { onFatal(); return; }
        const activeHls = this.createActiveHls(playId, timeshift, archive, instantDvrStartupSeconds);
        this.hls.loadSource(url);
        this.hls.attachMedia(this.video);

        this.hls.on(Hls.Events.MANIFEST_PARSED, () => {
            if (!this.isCurrentHlsEvent(playId, activeHls)) return;
            if (!this.currentSessionId && this.playbackQuality !== 'auto') {
                this.applyAdaptiveQuality(this.playbackQuality);
            }
            this.startVideoPlayback(playId).catch(e => {
                this.reportBrowserPlaybackFailure(e, playId);
                if (e.name !== 'AbortError') console.log('Autoplay prevented:', e);
            });
        });

        this.hls.on(Hls.Events.LEVEL_SWITCHED, (event, data) => {
            if (!this.isCurrentHlsEvent(playId, activeHls)) return;
            const height = Number(this.hls?.levels?.[data.level]?.height) || 0;
            if (height > 0) {
                this.currentStreamInfo = { ...this.currentStreamInfo, height };
                this.updateQualityBadge();
            }
        });

        this.hls.on(Hls.Events.ERROR, (event, data) => {
            if (this.hls !== activeHls || this._playId !== playId) return;
            if (this.audioRecovery.requestMediaError(data, Hls.ErrorTypes.MEDIA_ERROR)) return;
            if (data.fatal) {
                // Simple error handling for forced HLS/transcode modes
                this.reportBrowserPlaybackEvent('browser_playback_failed', 'hls_failed', playId);
                if (onFatal) {
                    onFatal();
                    return;
                }
                console.error('Fatal HLS error in transcode mode:', data);
                this.hls.destroy();
            }
        });
    }

    async updateTranscodeStatus(mode, text) {
        const el = document.getElementById('player-transcode-status');
        if (!el) return;

        if (mode !== 'hidden' && mode !== 'warning') {
            this.currentPlaybackStatus = { mode, text: text || mode };
        }

        el.className = 'transcode-status'; // Reset classes

        if (mode === 'hidden') {
            el.classList.add('hidden');
            return;
        }

        el.textContent = text || mode;
        el.classList.add(mode);

        // Ensure it's visible
        el.classList.remove('hidden');
    }

    /**
     * Get quality label from video height
     */
    getQualityLabel(height) {
        if (height >= 2160) return '4K';
        if (height >= 1440) return '1440p';
        if (height >= 1080) return '1080p';
        if (height >= 720) return '720p';
        if (height >= 480) return '480p';
        if (height > 0) return `${height}p`;
        return null;
    }

    /**
     * Explain when browser-detected playback exceeds a global cap that the
     * provider prevented the server from checking or enforcing.
     */
    updatePendingQualityCapWarning(height) {
        if (this.playbackQuality !== 'auto' || !this.settings.autoTranscode) return;

        const globalResolution = this.settings.maxResolution || '1080p';
        const globalHeight = PlaybackQuality.getHeight(globalResolution);
        if (!globalHeight || height <= globalHeight) {
            this.qualityCapPending = false;
            return;
        }
        if (!this.qualityCapPending && !this.qualityCapWarning) return;

        const limitLabel = PlaybackQuality.getLabel(globalResolution);
        const originalLabel = this.getQualityLabel(height) || 'original quality';
        this.qualityCapWarning = `${limitLabel} limit unavailable · Playing original at ${originalLabel}`;
        this.qualityCapPending = false;
        this.updateTranscodeStatus('warning', this.qualityCapWarning);
    }

    /**
     * Update quality badge display
     */
    updateQualityBadge() {
        const badge = document.getElementById('player-quality-badge');
        if (!badge) return;

        if (this.currentStreamInfo?.height > 0) {
            badge.textContent = this.getQualityLabel(this.currentStreamInfo.height);
            badge.classList.remove('hidden');
        } else {
            badge.classList.add('hidden');
        }
    }

    closeQualityMenu() {
        this.qualityMenu?.classList.add('hidden');
        this.qualityBtn?.setAttribute('aria-expanded', 'false');
    }

    updateQualityMenu() {
        if (this.qualityBtn) {
            this.qualityBtn.textContent = PlaybackQuality.getLabel(this.playbackQuality);
        }
        this.qualityMenu?.querySelectorAll('.quality-option').forEach(option => {
            option.classList.toggle('active', option.dataset.quality === this.playbackQuality);
        });
    }

    applyAdaptiveQuality(value) {
        if (!this.hls || this.currentSessionId || !Array.isArray(this.hls.levels)) return false;
        if (value === 'auto') {
            this.hls.autoLevelCapping = -1;
            this.hls.currentLevel = -1;
            this.hls.nextLevel = -1;
            return true;
        }

        const level = PlaybackQuality.findAdaptiveLevel(this.hls.levels, value);
        if (level < 0) return false;
        this.hls.autoLevelCapping = level;
        this.hls.currentLevel = -1;
        this.hls.nextLevel = level;
        return true;
    }

    async changePlaybackQuality(value) {
        if (this.currentChannel?.type === 'archive' || this.timeshiftControls?.client) {
            this.closeQualityMenu();
            return;
        }
        if (!PlaybackQuality.isValid(value) || value === this.playbackQuality || !this.sourceUrl || this.qualityChanging) {
            this.closeQualityMenu();
            return;
        }

        const previousQuality = this.playbackQuality;
        const sourceInfo = this.sourceStreamInfo
            ? { ...this.sourceStreamInfo }
            : (this.currentStreamInfo ? { ...this.currentStreamInfo } : null);
        const hasActivePlayback = Boolean(this.video?.currentSrc) && this.video.readyState > 0;
        const previousUsedQualityCap = this.isApplyingVideoQualityCap;
        const previousWasUnprobedDirect = hasActivePlayback
            && !previousUsedQualityCap
            && !this.sourceStreamInfo;
        const canKeepOriginal = hasActivePlayback
            && !previousUsedQualityCap
            && !this.isQualityCapRestrictive(value, sourceInfo);
        const canSwitchAdaptively = this.applyAdaptiveQuality(value);
        this.playbackQuality = value;
        this.updateQualityMenu();
        this.closeQualityMenu();

        if (canSwitchAdaptively || canKeepOriginal) {
            this.qualityCapWarning = null;
            this.overlay?.classList.add('hidden');
            if (this.currentPlaybackStatus) {
                this.updateTranscodeStatus(
                    this.currentPlaybackStatus.mode,
                    this.currentPlaybackStatus.text
                );
            }
            return;
        }

        this.qualityChanging = true;
        try {
            await this.play(this.currentChannel, this.sourceUrl, {
                preserveQuality: true,
                throwOnError: true,
                qualitySourceInfo: sourceInfo
            });
        } catch (err) {
            const failedLabel = PlaybackQuality.getLabel(value);
            console.warn(`[Player] ${failedLabel} quality switch failed; restoring previous playback:`, err.message);
            this.playbackQuality = previousQuality;
            this.updateQualityMenu();
            await new Promise(resolve => setTimeout(resolve, 900));
            await this.play(this.currentChannel, this.sourceUrl, {
                preserveQuality: true,
                skipProbe: previousWasUnprobedDirect,
                qualitySourceInfo: sourceInfo,
                forceDirectFallback: previousWasUnprobedDirect
            });
            const restoredLabel = previousQuality === 'auto'
                ? 'Auto'
                : `Up to ${PlaybackQuality.getLabel(previousQuality)}`;
            this.updateTranscodeStatus('warning', `${failedLabel} unavailable · Restored ${restoredLabel}`);
        } finally {
            this.qualityChanging = false;
        }
    }

    /**
     * Fetch EPG data for current channel
     */
    async fetchEpgData(channel) {
        const request = this.epgRequestId = (this.epgRequestId || 0) + 1;
        const active = () => this.epgRequestId === request && this.currentChannel === channel;
        const publish = data => { if (active()) this.updateNowPlaying(channel, data); };
        if (!channel) { publish(null); return; }
        const now = Date.now();
        const valid = p => p && String(p.title || '').trim() && Number.isFinite(new Date(p.start).getTime());
        const normalize = p => ({ title: p.title, start: new Date(p.start), stop: new Date(p.stop), description: p.description || '' });
        const upcomingFrom = rows => (rows || []).filter(p => valid(p) && new Date(p.start).getTime() > now)
            .sort((a,b) => new Date(a.start) - new Date(b.start)).filter((p,i,all)=>!i || new Date(p.start).getTime()!==new Date(all[i-1].start).getTime())
            .slice(0, 5).map(normalize);
        const currentFrom = rows => (rows || []).filter(p => valid(p) && new Date(p.start).getTime() <= now && new Date(p.stop).getTime() > now)
            .sort((a,b)=>new Date(b.start)-new Date(a.start))[0];
        const epgGuide = window.app?.epgGuide;
        const list = window.app?.channelList;
        const lookup = c => epgGuide?.getCurrentProgram(c.tvgId, c.name);
        const catalogue = (list?.guideChannels || []).filter(c => !list.isHidden('channel', c.sourceId, c.streamId || c.id));
        let current = window.ChannelVariants && catalogue.length ? ChannelVariants.sharedEpg(channel, catalogue, lookup) : lookup(channel);
        let upcoming = [];
        if (epgGuide?.fullEpgLoaded) {
            const epgChannel = epgGuide._findEpgChannel?.(channel.tvgId || channel.epg_id, channel.name, epgGuide.channelMap);
            const rows = epgChannel ? epgGuide.getProgrammesForChannel(epgChannel.id) : [];
            current ||= currentFrom(rows);
            upcoming = upcomingFrom(rows);
        }
        if (current || upcoming.length) publish({ current: current ? normalize(current) : null, upcoming });
        // The startup feed contains current programmes only. Use the existing
        // bounded local catalogue endpoint for the selected channel; never load
        // the entire guide or start another provider stream for this information.
        if ((!current || !upcoming.length) && channel.sourceId != null && (channel.streamId ?? channel.id) != null) {
            try {
                const data = await API.request('GET', '/proxy/native-guide/' + encodeURIComponent(channel.sourceId) + '/' + encodeURIComponent(channel.streamId ?? channel.id));
                if (!active()) return;
                current ||= currentFrom(data?.programmes);
                if (!upcoming.length) upcoming = upcomingFrom(data?.programmes);
            } catch (err) { console.debug('Local programme lookup unavailable'); }
        }
        if (!active()) return;
        if ((!current || !upcoming.length) && channel.sourceType === 'xtream' && channel.streamId) {
            try {
                const data = await API.proxy.xtream.shortEpg(channel.sourceId, channel.streamId);
                if (!active()) return;
                const rows = (data?.epg_listings || []).map(p => ({ title: this.decodeBase64(p.title), start: Number(p.start_timestamp)*1000, stop: Number(p.stop_timestamp)*1000, description: this.decodeBase64(p.description) }));
                current ||= currentFrom(rows);
                if (!upcoming.length) upcoming = upcomingFrom(rows);
            } catch (err) { console.debug('Provider programme lookup unavailable'); }
        }
        publish(current || upcoming.length ? { current: current ? normalize(current) : null, upcoming } : null);
    }

    /**
     * Get proxied URL for a stream
     */
    getProxiedUrl(url) {
        return NodeCastUrl.resolve(`/api/proxy/stream?url=${encodeURIComponent(url)}`);
    }

    /**
     * Get transcoded URL for a stream (audio transcoding for browser compatibility)
     */
    getTranscodeUrl(url) {
        return NodeCastUrl.resolve(`/api/transcode?url=${encodeURIComponent(url)}`);
    }

    /**
     * Get remuxed URL for a stream (container conversion only, no re-encoding)
     * Used for raw .ts streams that browsers can't play directly
     */
    getRemuxUrl(url, streamInfo = this.currentStreamInfo) {
        return NodeCastUrl.remux(url, streamInfo);
    }

    /**
     * Decode base64 EPG data
     */
    decodeBase64(str) {
        if (!str) return '';
        try {
            return decodeURIComponent(escape(atob(str)));
        } catch {
            return str;
        }
    }

    /**
     * Stop playback
     */
    async stopArchiveSession() {
        const client = this.archiveClient;
        if (client) {
            this.archiveClient = null;
            this.detachHlsPlayback();
            this.video.pause();
            this.video.removeAttribute('src');
            this.video.load();
            const pending = client.close();
            this.archiveRelease = pending;
            await pending;
            if (this.archiveRelease === pending) this.archiveRelease = null;
        } else if (this.archiveRelease) {
            await this.archiveRelease;
        }
    }

    stop({ keepPlaybackRequest = false, skipSessionCleanup = false, burstSyncInternal=false } = {}) {
        if(this.burstSyncTransition&&!burstSyncInternal){this.app?.multiview?.close();return;}
        this.timeshiftControls?.stop();
        this.audioRecovery?.dispose();
        this.audioRecovery = null;
        this.captionTracks?.reset();
        this.finishBrowserPlayback(keepPlaybackRequest ? 'browser_replaced' : 'browser_stopped');
        if (!keepPlaybackRequest) {
            this._playId += 1;
            this._playAbortController?.abort();
            this._playAbortController = null;
        }

        // Stop any running transcode session first
        if (!skipSessionCleanup) {
            void this.stopArchiveSession();
            void this.stopTranscodeSession();
        }

        if (this.hls) {
            this.hls.destroy();
            this.hls = null;
        }
        this.video.pause();
        this.video.src = '';
        this.video.load();

        // Reset UI to idle state
        this.overlay.classList.remove('hidden'); // Show "Select a channel"
        this.controlsOverlay?.classList.add('hidden'); // Hide controls
        this.loadingSpinner?.classList.remove('show');
        this.hideNowPlayingOverlay();
        const programmeSummary = document.getElementById('player-programme-summary');
        if (programmeSummary) { programmeSummary.textContent = ''; programmeSummary.hidden = true; }

        // Hide quality badge
        this.currentStreamInfo = null;
        this.isApplyingVideoQualityCap = false;
        if (!keepPlaybackRequest) {
            this.sourceStreamInfo = null;
            this.currentPlaybackStatus = null;
        }
        const badge = document.getElementById('player-quality-badge');
        if (badge) badge.classList.add('hidden');
    }

    /**
     * Update now playing display
     */
    refreshProgrammeProgress() {
        const state = this.programmeProgress;
        if (!state) return;
        const now = Date.now();
        state.progress.value = Math.max(0, Math.min(state.end - state.start, now - state.start));
        state.remaining.textContent = now >= state.end ? 'Programme ended' : Math.ceil((state.end - now) / 60000) + ' min remaining';
        if (now >= state.end) clearInterval(this.programmeProgressTimer);
    }

    updateNowPlaying(channel, epgData = null) {
        const channelName = this.nowPlaying.querySelector('.channel-name');
        const programTitle = this.nowPlaying.querySelector('.program-title');
        const programTime = this.nowPlaying.querySelector('.program-time');
        const upNextList = document.getElementById('up-next-list');

        channelName.textContent = channel?.name || channel?.tvgName || 'Unknown Channel';
        const headerName = document.getElementById('player-channel-name');
        if (headerName) headerName.textContent = channelName.textContent;
        let details = this.nowPlaying.querySelector('.program-details');
        if (!details) {
            details = document.createElement('div');
            details.className = 'program-details';
            details.style.cssText = 'min-width:0;max-width:100%;font-size:0.875rem;color:var(--color-text-secondary);overflow-wrap:anywhere';
            programTime.after(details);
        }
        details.replaceChildren();
        this.programmeProgress = null;
        clearInterval(this.programmeProgressTimer);
        if (epgData?.current) {
            const current = epgData.current;
            const start = new Date(current.start).getTime();
            const end = new Date(current.stop).getTime();
            const now = Date.now();
            if (Number.isFinite(start) && Number.isFinite(end) && end > start && now >= start && now < end) {
                const progress = document.createElement('progress');
                progress.max = end - start;
                progress.value = now - start;
                progress.setAttribute('aria-label', 'Programme progress');
                progress.style.cssText = 'width:100%;height:6px;accent-color:#a49aff;display:block;margin:6px 0';
                const remaining = document.createElement('span');
                this.programmeProgress = { start, end, progress, remaining };
                this.refreshProgrammeProgress();
                this.programmeProgressTimer = setInterval(() => this.refreshProgrammeProgress(), 15000);
                details.append(progress, remaining);
            }
            const description = document.createElement('p');
            description.textContent = String(current.description || '').trim() || 'Programme description unavailable.';
            description.style.cssText = 'margin-top:6px;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;line-height:1.4';
            details.append(description);
        } else {
            details.textContent = 'Programme information unavailable.';
        }

        if (epgData && epgData.current) {
            programTitle.textContent = epgData.current.title;
            const start = new Date(epgData.current.start).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            const end = new Date(epgData.current.stop).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            programTime.textContent = `${start} - ${end}`;
        } else {
            programTitle.textContent = '';
            programTime.textContent = '';
        }

        const programmeSummary = document.getElementById('player-programme-summary');
        if (programmeSummary) {
            programmeSummary.textContent = epgData?.current?.title || '';
            programmeSummary.hidden = !programmeSummary.textContent;
        }

        // Update up next
        upNextList.innerHTML = '';
        if (epgData?.upcoming?.length) {
            epgData.upcoming.slice(0, 3).forEach(prog => {
                const li = document.createElement('li');
                const time = new Date(prog.start).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                li.textContent = `${time} - ${prog.title}`;
                upNextList.appendChild(li);
            });
        } else {
            const li = document.createElement('li');
            li.textContent = 'Upcoming programme information unavailable.';
            upNextList.appendChild(li);
        }
    }

    /**
     * Show error overlay
     */
    showError(message) {
        this.overlay.classList.remove('hidden');
        this.overlay.querySelector('.overlay-content').innerHTML = `<p style="color: var(--color-error);">${message}</p>`;
    }

    /**
     * Handle keyboard shortcuts
     */
    handleKeyboard(e) {
        // Remote navigation and focused controls own their keys. Do not also
        // change playback when a control or another page handled the input.
        if (e.defaultPrevented || (this.app?.currentPage && this.app.currentPage !== 'live') ||
            e.target?.closest?.('input, textarea, select, button, a, [contenteditable], [role="button"], dialog') ||
            document.querySelector('dialog[open]')) return;

        switch (e.key) {
            case ' ':
            case 'k':
                e.preventDefault();
                if (!this.audioRecovery?.togglePendingPlayback()) {
                    this.video.paused ? this.video.play() : this.video.pause();
                }
                break;
            case 'f':
                e.preventDefault();
                this.toggleFullscreen();
                break;
            case 'm':
                e.preventDefault();
                this.video.muted = !this.video.muted;
                break;
            case 'ArrowUp':
                if (!this.settings.arrowKeysChangeChannel) {
                    e.preventDefault();
                    this.video.volume = Math.min(1, this.video.volume + 0.1);
                }
                // If arrowKeysChangeChannel is true, let HomePage handle it
                break;
            case 'ArrowDown':
                if (!this.settings.arrowKeysChangeChannel) {
                    e.preventDefault();
                    this.video.volume = Math.max(0, this.video.volume - 0.1);
                }
                // If arrowKeysChangeChannel is true, let HomePage handle it
                break;
            case 'ArrowLeft':
                e.preventDefault();
                // Volume down when arrow keys are for channels
                if (this.settings.arrowKeysChangeChannel) {
                    this.video.volume = Math.max(0, this.video.volume - 0.1);
                }
                break;
            case 'ArrowRight':
                e.preventDefault();
                // Volume up when arrow keys are for channels
                if (this.settings.arrowKeysChangeChannel) {
                    this.video.volume = Math.min(1, this.video.volume + 0.1);
                }
                break;
            case 'PageUp':
            case 'ChannelUp':
                e.preventDefault();
                this.channelUp();
                break;
            case 'PageDown':
            case 'ChannelDown':
                e.preventDefault();
                this.channelDown();
                break;
            case 'i':
                // Show/hide info overlay
                e.preventDefault();
                if (this.nowPlaying.classList.contains('hidden')) {
                    this.showNowPlayingOverlay();
                } else {
                    this.hideNowPlayingOverlay();
                }
                break;
        }
    }

    /**
     * Go to previous channel
     */
    channelUp() {
        if (!window.app?.channelList) return;
        const channels = window.app.channelList.getVisibleChannels();
        if (channels.length === 0) return;

        const currentIdx = this.currentChannel
            ? channels.findIndex(c => c.id === this.currentChannel.id)
            : -1;

        const prevIdx = currentIdx <= 0 ? channels.length - 1 : currentIdx - 1;
        window.app.channelList.selectChannel({ channelId: channels[prevIdx].id });
    }

    /**
     * Go to next channel
     */
    channelDown() {
        if (!window.app?.channelList) return;
        const channels = window.app.channelList.getVisibleChannels();
        if (channels.length === 0) return;

        const currentIdx = this.currentChannel
            ? channels.findIndex(c => c.id === this.currentChannel.id)
            : -1;

        const nextIdx = currentIdx >= channels.length - 1 ? 0 : currentIdx + 1;
        window.app.channelList.selectChannel({ channelId: channels[nextIdx].id });
    }

}

// Saved by dedicated settings controls, never by cached player volume updates.
VideoPlayer.SETTINGS_SAVED_ELSEWHERE = Object.freeze(['authLogRetentionDays', 'authLogMaxEntries', 'liveBufferSeconds', 'instantDvrStartupSeconds']);

// Export
window.VideoPlayer = VideoPlayer;
