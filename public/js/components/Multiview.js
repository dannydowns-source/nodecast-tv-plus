/* Independent secondary live HLS players. The main player owns DVR, codecs and
 * transcode sessions; multiview never creates a second VideoPlayer instance. */
(function () {
    'use strict';
    const key = channel => JSON.stringify([String(channel.sourceId), String(channel.streamId ?? channel.id)]);
    const count = value => Number.isInteger(value) && value >= 0 ? value : null;

    function admission(account, own, manualLimit = 0) {
        if (account && (account.active === false || account.expired || account.authorized === false)) {
            return 'Provider account is not active.';
        }
        const max = count(account?.maxConnections);
        const active = count(account?.activeConnections);
        // A zero limit is not treated as unlimited; provider conventions vary.
        if (max > 0 && active !== null) {
            return Math.max(active, own) >= max ? 'Provider connection limit reached.' : null;
        }
        const confirmed = count(manualLimit);
        if (!confirmed) return 'Connection availability is unknown. Confirm your subscription limit first.';
        const cap = max > 0 ? Math.min(max, confirmed) : confirmed;
        return Math.max(active ?? 0, own) >= cap ? 'Confirmed connection limit reached.' : null;
    }

    function createTileWatchdog(fail, schedule = setTimeout, cancel = clearTimeout) {
        let timer = null, generation = 0;
        return {
            arm() {
                if (timer !== null) return;
                const current = ++generation;
                timer = schedule(() => {
                    if (current !== generation) return;
                    timer = null; generation++; fail();
                }, 25000);
            },
            clear() {
                generation++;
                if (timer !== null) cancel(timer);
                timer = null;
            },
            progress() {
                this.clear();
                this.arm();
            }
        };
    }

    class MultiviewSession {
        constructor({ primary, checkAccount, resolve, create, changed = () => {} }) {
            Object.assign(this, { primary, checkAccount, resolve, create, changed });
            this.tiles = new Map();
            this.generation = 0;
            this.externalUsage = new Map();
            this.pending = false;
        }

        async add(channel, manualLimit = 0) {
            const main = this.primary();
            if (!main) throw new Error('Start an ordinary live channel first.');
            if (this.pending) throw new Error('Another channel is opening.');
            if (this.tiles.size >= 3) throw new Error('Multiview supports up to four channels.');
            if (key(main) === key(channel) || this.tiles.has(key(channel))) throw new Error('Channel is already playing.');
            const generation = this.generation;
            const current = () => generation === this.generation && this.primary() === main;
            this.pending = true;
            try {
                const account = await this.checkAccount(channel);
                if (!current()) return null;
                const sameSource = c => String(c.sourceId) === String(channel.sourceId);
                const own = Number(sameSource(main)) + [...this.tiles.values()].filter(t => sameSource(t.channel)).length;
                const sourceKey = String(channel.sourceId);
                // Reserve observed external usage during this multiview session;
                // providers can report newly opened streams with a delay.
                const external = Math.max(this.externalUsage.get(sourceKey) || 0,
                    Math.max(0, (count(account?.activeConnections) ?? 0) - own));
                const effectiveAccount = account && count(account.activeConnections) !== null
                    ? { ...account, activeConnections: Math.max(account.activeConnections, own + external) }
                    : account;
                const denied = admission(effectiveAccount, own, manualLimit);
                if (denied) {
                    const error=new Error(denied);
                    if ((count(effectiveAccount?.maxConnections)===1||manualLimit===1)&&
                        /connection limit reached/i.test(denied))error.code='single_connection_limit';
                    throw error;
                }
                const url = await this.resolve(channel);
                if (!current()) return null;
                const tile = this.create(channel, url);
                this.externalUsage.set(sourceKey, external);
                this.tiles.set(key(channel), tile);
                this.changed();
                return tile;
            } finally {
                if (generation === this.generation) this.pending = false;
            }
        }

        remove(tile) {
            if (this.tiles.get(key(tile.channel)) !== tile) return;
            this.tiles.delete(key(tile.channel));
            tile.dispose();
            this.changed();
        }

        cancelPending() {
            this.generation++;
            this.pending = false;
        }

        close() {
            this.cancelPending();
            this.externalUsage.clear();
            const tiles = [...this.tiles.values()];
            this.tiles.clear();
            for (const tile of tiles) { try { tile.dispose(); } catch { /* continue releasing remaining tiles */ } }
            this.changed();
        }
    }

    class Multiview {
        constructor(app) {
            this.app = app;
            this.main = app.player.video;
            this.primaryContainer = document.getElementById('video-container');
            this.section = this.primaryContainer?.parentElement;
            this.trigger = document.getElementById('multiview-open');
            this.toolbar = document.getElementById('multiview-toolbar');
            this.dialog = document.getElementById('multiview-picker');
            this.status = document.getElementById('multiview-status');
            this.results = document.getElementById('multiview-results');
            this.source = document.getElementById('multiview-source');
            this.query = document.getElementById('multiview-query');
            this.limit = document.getElementById('multiview-limit');
            this.more = document.getElementById('multiview-more');
            this.pickerStatus = document.getElementById('multiview-picker-status');
            this.searchGeneration = 0;
            this.layout = 'right';
            this.audio = null;
            this.session = new MultiviewSession({
                primary: () => this.primary(),
                checkAccount: async channel => {
                    if (channel.sourceType !== 'xtream' || this.app.currentUser?.role !== 'admin') return null;
                    try { return (await API.sources.getAccount(channel.sourceId, { refresh: true })).account; }
                    catch { return null; }
                },
                resolve: async channel => {
                    let url;
                    try {
                        url = channel.sourceType === 'xtream'
                            ? (await API.proxy.xtream.getStreamUrl(channel.sourceId, channel.streamId, 'live', 'm3u8')).url
                            : channel.url;
                    } catch { throw new Error('Unable to resolve secondary stream.'); }
                    if (typeof url !== 'string' || !url) throw new Error('Secondary stream URL unavailable.');
                    const parsed = new URL(url, location.href);
                    if (!['http:', 'https:'].includes(parsed.protocol) || !/\.m3u8$/i.test(parsed.pathname)) {
                        throw new Error('Only live HLS playlists are supported in secondary tiles.');
                    }
                    // Respect the existing proxy preference and mixed-content restrictions.
                    return this.app.player.settings.forceProxy || (parsed.hostname === 'pluto.tv' || parsed.hostname.endsWith('.pluto.tv')) ||
                        (location.protocol === 'https:' && parsed.protocol === 'http:')
                        ? this.app.player.getProxiedUrl(url) : url;
                },
                create: (channel, url) => this.createTile(channel, url),
                changed: () => this.render()
            });
            if (!this.trigger || !this.section || !this.dialog) return;
            this.trigger.addEventListener('click', () => this.openPicker());
            document.getElementById('multiview-add').onclick = () => this.openPicker();
            document.getElementById('multiview-close').onclick = () => this.close();
            document.getElementById('multiview-main-audio').onclick = () => this.selectAudio(null);
            document.getElementById('multiview-layout').onclick = () => {
                this.layout = this.layout === 'right' ? 'equal' : 'right'; this.render();
            };
            document.getElementById('multiview-search').onclick = () => this.search();
            document.getElementById('multiview-cancel').onclick = () => { this.session.cancelPending(); this.dialog.close(); };
            this.source.onchange = () => { this.limit.value = '0'; this.search(); };
            this.query.addEventListener('keydown', e => {
                if (e.key === 'Enter') { e.preventDefault(); this.search(); }
            });
            this.more.onclick = () => this.search(this.nextCursor);
            this.dialog.addEventListener('close', () => { this.searchGeneration++; this.session.cancelPending(); });
            // Secondary controls must not trigger the document-level main-player
            // keyboard shortcuts (space, arrows, channel up/down).
            for (const region of [this.dialog, this.toolbar, this.section]) {
                region.addEventListener('keydown', e => {
                    if (!e.target.closest('#multiview-picker, #multiview-bar, .multiview-tile')) return;
                    if (e.key === 'Select' && e.target.closest('button')) {
                        e.preventDefault(); e.target.click();
                    }
                    e.stopPropagation();
                });
            }
            this.main.addEventListener('emptied', () => {if(!this.burstSyncOperation)this.close();});
            this.main.addEventListener('enterpictureinpicture', () => this.close());
            this.main.addEventListener('volumechange', () => {
                // The main mute button can reclaim audio; never mix two streams.
                if (this.audio && !this.main.muted) this.selectAudio(null, false);
            });
            document.getElementById('player-dvr-toggle')?.addEventListener('click', () => this.close(), true);
            window.addEventListener('pagehide', () => this.close());
            window.addEventListener('channelChanged', () => this.close());
        }

        // Browsing the catalogue does not open a stream. Automatic DVR is
        // normal live playback, so it must not prevent access to the picker.
        activePrimary() {
            const player = this.app.player;
            const channel = player.currentChannel;
            return this.app.currentPage === 'live' && channel && channel.type !== 'archive' &&
                !player.archiveClient && this.main.readyState >= 2 && !this.main.ended ? channel : null;
        }

        // Ordinary secondary admission is deliberately separate: DVR owns its
        // upstream connection and cannot be handed off by a browser tile.
        primary() {
            return this.app.player.timeshiftControls?.client ? null : this.activePrimary();
        }

        pickerInstruction() {
            return this.app.player.timeshiftControls?.client
                ? 'Live DVR is active. You can browse channels; BurstSync playback is not yet available. Main playback is unchanged.'
                : 'Choose a channel.';
        }

        canSelect(channel) {
            const main = this.activePrimary();
            return !this.burstSyncOperation && !!main && key(channel) !== key(main) && !this.session.tiles.has(key(channel));
        }

        async checkBurstSyncPair(channel, button) {
            const main = this.activePrimary();
            const generation = this.searchGeneration;
            const request = this.preflightRequest = (this.preflightRequest || 0) + 1;
            const current = () => this.dialog.open && button.isConnected &&
                this.activePrimary() === main && this.searchGeneration === generation &&
                this.preflightRequest === request;
            if (!main || !current()) return;
            const prefix = this.primary() ? 'Single connection limit reached. ' : 'Live DVR is active. ';
            const generic = prefix + 'BurstSync playback is not yet available; main playback is unchanged.';
            this.pickerStatus.textContent = 'Checking channel pair without interrupting live playback…';
            try {
                if (typeof API.burstSync?.preflight !== 'function') throw new Error('No preflight');
                const pair = [main, channel].map(c => ({
                    sourceId: Number(c.sourceId), itemId: String(c.streamId ?? c.id)
                }));
                const result = await API.burstSync.preflight(pair);
                if (!current()) return;
                // A reviewed adapter may offer an attempt, never a proof.
                // The authenticated admission endpoint alone can release DVR.
                if(result?.canAttempt===true&&!this.primary()&&!this.session.tiles.size&&
                    typeof window.BurstSyncPanel==='function'){
                    await this.startBurstSync(main,channel);
                    return;
                }
                const found=result?.discovery;
                const tiles=found?.mode==='passive'&&Array.isArray(found.channels)&&found.channels.length===2?found.channels:null;
                if(result?.reason==='channel_pair_unavailable')
                    this.pickerStatus.textContent=prefix+'This pair cannot be verified for BurstSync; main playback is unchanged.';
                else if(tiles){
                    const advertised=tiles.filter(t=>t.archive==='advertised').length;
                    const observed=tiles.filter(t=>t.localReplay?.state==='observed').length;
                    this.pickerStatus.textContent=prefix+'CapabilityIQ: '+advertised+'/2 channels advertise catch-up; '+
                        observed+'/2 have completed local replay observations. Provider release and exact timestamps are unverified; main playback is unchanged.';
                }else this.pickerStatus.textContent=generic;
            } catch {
                if (current()) this.pickerStatus.textContent = generic;
            }
        }

        async startBurstSync(main,secondary) {
            if(this.burstSyncOperation||this.activePrimary()!==main||this.primary())return;
            const player=this.app.player;
            const transition=player.beginBurstSyncTransition?.();
            if(!transition)return;
            const root=document.createElement('div');
            const operation={root,transition,panel:null,resume:true,ended:false,previousDisplay:this.primaryContainer.style.display};
            this.burstSyncOperation=operation;
            const finish=async result=>{
                if(this.burstSyncOperation!==operation||operation.ended||operation.finishing)return;
                operation.finishing=true;
                let released=false;
                if(result?.dvrState==='released'&&result.canResumeSingle===true)
                    this.primaryContainer.style.display=operation.previousDisplay;
                try{released=await player.finishBurstSyncTransition(transition,result,{resume:operation.resume});}
                catch{}
                operation.finishing=false;
                if(released){
                    operation.ended=true;
                    this.primaryContainer.style.display=operation.previousDisplay;
                    root.remove();this.burstSyncOperation=null;
                    this.status.textContent=result.dvrState==='unchanged'?'BurstSync unavailable; live DVR is unchanged.':'';
                }else{
                    this.status.textContent='BurstSync connection release is unconfirmed. Ordinary playback remains blocked.';
                }
            };
            try{
                operation.panel=new window.BurstSyncPanel({root,Hls:window.Hls,
                    basePath:NodeCastUrl.resolve('/api/burstsync/local'),
                    onAdmission:result=>{
                        if(result.dvrState!=='released'||!player.acceptBurstSyncHandoff(transition))
                            throw new Error('Managed DVR handoff not confirmed');
                        this.primaryContainer.style.display='none';
                    },onEnd:result=>{void finish(result);}
                });
                this.section.append(root);
                if(this.dialog.open)this.dialog.close();
                const result=await operation.panel.open([main,secondary].map(c=>({
                    sourceId:Number(c.sourceId),itemId:String(c.streamId??c.id),name:c.name
                })),{requireDvrHandoff:true});
                if(result?.supported!==true)await operation.panel.dispose();
            }catch{
                if(operation.panel)await operation.panel.dispose();
                else await finish({dvrState:'unchanged',canResumeSingle:false});
            }
        }

        openPicker() {
            if(this.burstSyncOperation)return;
            this.status.textContent = '';
            const main = this.activePrimary();
            if (!main) { this.status.textContent = 'Start live TV before opening multiview.'; return; }
            if (this.session.pending || this.session.tiles.size >= 3) return;
            this.source.replaceChildren();
            const sources = this.app.channelList.sources.filter(s =>
                s.enabled && ['xtream', 'm3u'].includes(s.type) && API.sources.isVisibleIn(s, 'live'));
            for (const source of sources) {
                const option = document.createElement('option');
                option.value = String(source.id); option.textContent = source.name;
                this.source.append(option);
            }
            this.source.value = String(main.sourceId);
            if (!this.source.value && sources.length) this.source.selectedIndex = 0;
            this.limit.value = '0';
            this.query.value = '';
            this.dialog.showModal();
            this.search();
            this.query.focus();
        }

        async search(cursor = null) {
            const source = this.app.channelList.sources.find(s => String(s.id) === this.source.value && s.enabled);
            const generation = ++this.searchGeneration;
            this.nextCursor = null;
            this.more.hidden = true;
            if (!cursor) this.results.replaceChildren();
            if (!source) { this.pickerStatus.textContent = 'No visible live sources.'; return; }
            this.pickerStatus.textContent = 'Loading channels…';
            try {
                const page = await API.proxy.catalogue.liveChannels(source.id, {
                    query: this.query.value.trim(), cursor, limit: 50, groupCounts: false
                });
                if (generation !== this.searchGeneration || !this.dialog.open) return;
                for (const item of page.items || []) {
                    const channel = this.app.channelList._mapBoundedChannel(item, source);
                    const button = document.createElement('button');
                    button.type = 'button'; button.textContent = channel.name;
                    button.disabled = !this.canSelect(channel);
                    button.onclick = async () => {
                        if (this.session.pending || !this.dialog.open || !button.isConnected ||
                            !this.canSelect(channel)) return;
                        // Never call the ordinary resolver while DVR owns the
                        // main stream. Merely selecting a result cannot stop DVR
                        // or request a second upstream connection.
                        if (!this.primary()) {
                            button.disabled = true;
                            try { await this.checkBurstSyncPair(channel, button); }
                            finally { if (button.isConnected) button.disabled = !this.canSelect(channel); }
                            return;
                        }
                        this.pickerStatus.textContent = 'Checking provider capacity…';
                        button.disabled = true;
                        try {
                            const tile = await this.session.add(channel, Number(this.limit.value));
                            if (tile && this.dialog.open) this.dialog.close();
                        } catch (error) {
                            if (!this.dialog.open || !button.isConnected || !this.canSelect(channel)) return;
                            this.pickerStatus.textContent = error.message || 'Unable to open channel.';
                            if (error.code==='single_connection_limit' && this.dialog.open) {
                                await this.checkBurstSyncPair(channel, button);
                            }
                        } finally { if (button.isConnected) button.disabled = !this.canSelect(channel); }
                    };
                    this.results.append(button);
                }
                this.nextCursor = page.hasMore ? page.nextCursor : null;
                this.more.hidden = !this.nextCursor;
                this.pickerStatus.textContent = this.results.children.length ? this.pickerInstruction() : 'No channels found.';
            } catch {
                if (generation === this.searchGeneration) this.pickerStatus.textContent = 'Unable to load channels.';
            }
        }

        createTile(channel, url) {
            const box = document.createElement('article');
            box.className = 'multiview-tile';
            const video = document.createElement('video');
            video.playsInline = true; video.muted = true; video.preload = 'metadata';
            const title = document.createElement('strong');
            title.textContent = channel.name;
            const status = document.createElement('span');
            status.className = 'multiview-tile-status';
            status.setAttribute('role', 'status'); status.textContent = 'Connecting…';
            const controls = document.createElement('div'); controls.className = 'multiview-tile-controls';
            const button = (label, action) => {
                const el = document.createElement('button');
                el.type = 'button'; el.textContent = label; el.onclick = action; controls.append(el); return el;
            };
            let hls, disposed = false;
            const tile = { channel, box, video, dispose: () => {
                if (disposed) return;
                disposed = true; watchdog.clear();
                if (this.audio === tile) this.selectAudio(null);
                try { hls?.destroy(); }
                finally { video.pause(); video.removeAttribute('src'); video.load(); box.remove(); }
            } };
            const fail = () => {
                if (disposed) return;
                this.session.remove(tile);
                this.status.textContent = 'Secondary stream unavailable. Main playback is unchanged.';
            };
            const watchdog = createTileWatchdog(fail);
            tile.audioButton = button('Audio', () => this.selectAudio(tile));
            button('Full screen', async () => {
                try {
                    if (box.requestFullscreen) await box.requestFullscreen();
                    else { await this.promote(tile); }
                } catch { this.status.textContent = 'Full screen is unavailable; use Make main.'; }
            });
            button('Make main', () => this.promote(tile));
            button('Remove', () => this.session.remove(tile));
            box.append(video, title, status, controls);
            this.section.append(box);
            const play = () => {
                if (!disposed) Promise.resolve(video.play()).catch(fail);
            };
            video.addEventListener('playing', () => { if (!disposed) { watchdog.arm(); status.textContent = ''; } });
            video.addEventListener('waiting', () => {
                if (disposed) return;
                status.textContent = 'Buffering…';
                watchdog.arm();
            });
            let lastPosition = -1;
            video.addEventListener('timeupdate', () => {
                if (!disposed && Math.abs(video.currentTime - lastPosition) > .25) {
                    lastPosition = video.currentTime;
                    watchdog.progress(); status.textContent = '';
                }
            });
            video.addEventListener('error', fail);
            // Arm before starting so a failed manifest cannot retain a slot indefinitely.
            watchdog.arm();
            // A microtask ensures the session has registered the tile before any
            // synchronous media failure can remove it.
            Promise.resolve().then(() => {
                if (disposed) return;
                try {
                    if (typeof Hls !== 'undefined' && Hls.isSupported()) {
                        hls = new Hls({
                            enableWorker: true, lowLatencyMode: false, capLevelToPlayerSize: true,
                            maxBufferLength: 12, maxMaxBufferLength: 20, maxBufferSize: 16 * 1000 * 1000,
                            backBufferLength: 5, liveSyncDurationCount: 3
                        });
                        hls.on(Hls.Events.MANIFEST_PARSED, play);
                        hls.on(Hls.Events.ERROR, (_, data) => { if (data.fatal) fail(); });
                        hls.attachMedia(video); hls.loadSource(url);
                    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
                        video.src = url; play();
                    } else fail();
                } catch { fail(); }
            });
            return tile;
        }

        selectAudio(tile, restore = true) {
            if (tile && !this.session.tiles.has(key(tile.channel))) return;
            if (tile && !this.audio) this.previousMute = this.main.muted;
            this.audio = tile;
            for (const other of this.session.tiles.values()) {
                other.video.muted = true;
                other.audioButton.setAttribute('aria-pressed', String(other === tile));
            }
            if (tile) {
                this.main.muted = true;
                tile.video.volume = this.main.volume ?? .8;
                tile.video.muted = false;
            } else if (restore && this.previousMute !== undefined) {
                this.main.muted = this.previousMute;
            }
            if (!tile) this.previousMute = undefined;
            document.getElementById('multiview-main-audio')?.setAttribute('aria-pressed', String(!tile));
        }

        async promote(tile) {
            if (!this.session.tiles.has(key(tile.channel))) return;
            const channel = tile.channel;
            this.close();
            try { await this.app.channelList.playChannelRecord(channel); }
            catch { this.status.textContent = 'Unable to switch main channel.'; }
        }

        render() {
            if (!this.section || !this.toolbar || !this.trigger) return;
            const size = this.session.tiles.size;
            const previousSize = this.lastSize || 0;
            this.lastSize = size;
            this.section.classList.toggle('multiview-active', size > 0);
            this.section.dataset.multiviewCount = String(size + 1);
            this.section.dataset.multiviewLayout = this.layout;
            this.toolbar.hidden = !size;
            document.getElementById('multiview-add').disabled = size >= 3;
            this.trigger.setAttribute('aria-pressed', String(size > 0));
            for (const tile of this.session.tiles.values()) tile.audioButton.setAttribute('aria-pressed', String(this.audio === tile));
            // Return focus to the remaining controls when a tile is removed.
            if ((size || previousSize) && document.activeElement === document.body && this.app.currentPage === 'live') {
                (size ? document.getElementById('multiview-add') : this.trigger)?.focus();
            }
        }

        close() {
            if(this.burstSyncOperation){
                this.burstSyncOperation.resume=false;
                if(!this.burstSyncOperation.ended)void this.burstSyncOperation.panel?.dispose();
            }
            if (!this.session) return;
            if (this.dialog?.open) this.dialog.close();
            this.searchGeneration++;
            this.selectAudio(null);
            this.session.close();
            this.layout = 'right';
        }
    }
    if (typeof module !== 'undefined') module.exports = { Multiview, MultiviewSession, admission, key, createTileWatchdog };
    if (typeof window !== 'undefined') window.Multiview = Multiview;
})();
