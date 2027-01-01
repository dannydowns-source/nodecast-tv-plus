/**
 * EPG Guide Component
 * Cable TV-style program guide grid
 */

class EpgGuide {
    static get WINDOW_MINUTES() { return 120; }

    calculateGuideScale(viewportWidth, channelWidth = 250) {
        // Keep programme text usable on small displays; allow horizontal scrolling there.
        return Math.max(6.67, (Number(viewportWidth) - Number(channelWidth) - 20) / EpgGuide.WINDOW_MINUTES || 0);
    }

    static guideTheme(value) {
        return ['system', 'midnight', 'slate', 'contrast'].includes(value) ? value : 'system';
    }

    static isSportsGroup(value) {
        // The current guide response does not carry reliable programme genres.
        // Only label a provider's explicitly sports-named group, not an individual event.
        return /\bsports?\b/i.test(String(value || ''));
    }

    readGuidePreference(key) {
        try { return localStorage.getItem(key); } catch { return null; }
    }

    saveGuidePreference(key, value) {
        try { localStorage.setItem(key, value); } catch { /* storage may be disabled */ }
    }

    setGuideTheme(value) {
        const theme = EpgGuide.guideTheme(value);
        if (this.guidePage) this.guidePage.dataset.guideTheme = theme;
        if (this.themeSelect) this.themeSelect.value = theme;
        this.saveGuidePreference('nodecast.guideTheme', theme);
    }

    setCategorySidebar(expanded, rerender = true) {
        this.categoryExpanded = Boolean(expanded);
        if (!this.categorySidebar || !this.categoryToggle) return;
        if (!expanded && this.categorySidebar.contains(document.activeElement)) this.categoryToggle.focus();
        this.categorySidebar.hidden = !expanded;
        this.categoryToggle.setAttribute('aria-expanded', String(Boolean(expanded)));
        if (this.groupSelect) this.groupSelect.hidden = Boolean(expanded);
        const filter = document.getElementById?.('guide-group-filter'); if(filter)filter.hidden=Boolean(expanded);
        this.saveGuidePreference('nodecast.guideCategoriesExpanded', String(Boolean(expanded)));
        if (rerender && this.fullEpgLoaded) this.render();
    }

    setGuideCategory(value) {
        if (value === this.selectedGroup) return;
        this.selectedGroup = value;
        // Choosing a group must not retain the old group's virtual scroll offset.
        if (this.scrollContainer) this.scrollContainer.scrollTop = 0;
        this.selection = null;
        this.render();
    }

    syncCategorySidebar(groups, hasFavorites) {
        const key = JSON.stringify([groups, hasFavorites]);
        if (this.categoryList && this.categoryListKey !== key) {
            const options = (hasFavorites ? [new Option('Favorites', 'Favorites')] : []);
            options.push(new Option('All Groups', ''));
            for (const group of groups) options.push(new Option(group, group));
            this.categoryList.replaceChildren();
            for (const option of options) this.categoryList.add(option);
            this.categoryListKey = key;
        }
        if (this.categoryList) this.categoryList.value = this.selectedGroup;
    }

    constructor() {
        this.container = document.getElementById('epg-grid');
        this.dateDisplay = document.getElementById('guide-date');
        this.prevBtn = document.getElementById('guide-prev');
        this.nextBtn = document.getElementById('guide-next');
        this.groupSelect = document.getElementById('epg-group-select');
        this.sourceSelect = document.getElementById('epg-source-select');
        this.guidePage = document.getElementById('page-guide');
        this.categoryToggle = document.getElementById('guide-categories-toggle');
        this.categorySidebar = document.getElementById('guide-category-sidebar');
        this.categoryList = document.getElementById('guide-category-list');
        this.themeSelect = document.getElementById('guide-theme');
        this.selectedSource = '';
        this.groupVariants = this.readGuidePreference('nodecast.guideGrouping') === 'true';
        this.showChannelNumbers = this.readGuidePreference('nodecast.guideChannelNumbers') !== 'false';
        if (this.guidePage) this.guidePage.dataset.channelNumbers=String(this.showChannelNumbers);
        document.getElementById('guide-settings-open')?.addEventListener('click',()=>this.openGuideSettings());
        const groupingToggle = document.getElementById('epg-group-variants');
        if (groupingToggle) groupingToggle.checked = this.groupVariants;
        document.getElementById('epg-group-variants')?.addEventListener('change', event => { this.groupVariants = event.target.checked; this.saveGuidePreference('nodecast.guideGrouping', String(this.groupVariants)); this.render(); });
        this.searchInput = document.getElementById('epg-search');
        if (this.searchInput) {
            this.searchInput.placeholder = 'Search channels or programmes';
            this.searchInput.setAttribute('aria-label', 'Search channels or programmes in the current guide window');
        }

        this.channels = [];
        this.programmes = [];
        this.nowChannels = [];
        this.nowByChannel = new Map();
        this.programmesByChannel = new Map();
        this.channelMap = new Map();
        this.nowChannelMap = new Map();
        this.fullEpgLoaded = false;
        this.currentDate = new Date();
        this.timeOffset = 0; // Hours offset from now
        this.pixelsPerMinute = 6.67; // Width scaling (30min = 200px)
        this.favorites = new Set(); // Set<"sourceId:channelId">
        this.selectedGroup = 'Favorites'; // Default to Favorites
        this.isLoading = false;
        this.loadError = null;

        // Virtual scrolling properties
        this.filteredChannels = [];
        this.rowHeight = 44; // Height of each channel row in pixels
        this.bufferRows = 5; // Extra rows to render above/below viewport
        this.startTime = null;
        this.endTime = null;
        this.epgContainer = null;
        this.epgSpacer = null;
        this.scrollContainer = null;
        this.visibleRows = new Map(); // Map<index, rowElement>
        this._scrollHandler = null;
        this._lastVisibleStart = -1;
        this._lastVisibleEnd = -1;

        this.init();
    }

    /**
     * Get proxied image URL to avoid mixed content errors on HTTPS
     * Only proxies HTTP URLs when on HTTPS page
     */
    getProxiedImageUrl(url) {
        if (!url || url.length === 0) return 'img/placeholder.png';
        // Only proxy if we're on HTTPS and the image is HTTP
        if (window.location.protocol === 'https:' && url.startsWith('http://')) {
            return NodeCastUrl.resolve(`/api/proxy/image?url=${encodeURIComponent(url)}`);
        }
        return url;
    }

    init() {
        this.prevBtn.addEventListener('click', () => this.navigate(-EpgGuide.WINDOW_MINUTES / 60));
        this.nextBtn.addEventListener('click', () => this.navigate(EpgGuide.WINDOW_MINUTES / 60));
        document.getElementById('guide-prev-day')?.addEventListener('click',()=>this.navigate(-24));
        document.getElementById('guide-next-day')?.addEventListener('click',()=>this.navigate(24));
        document.getElementById('guide-today')?.addEventListener('click',()=>this.navigate(-this.timeOffset));

        this.sourceSelect?.addEventListener('change', () => {
            this.selectedSource = this.sourceSelect.value;
            this.selectedGroup = '';
            this.render();
        });

        // Group filter change
        this.groupSelect?.addEventListener('change', () => this.setGuideCategory(this.groupSelect.value));
        this.categoryList?.addEventListener('change', () => this.setGuideCategory(this.categoryList.value));
        this.categoryToggle?.addEventListener('click', () => {
            const open = !this.categoryExpanded;
            this.setCategorySidebar(open);
            if (open) this.categoryList?.focus();
        });
        this.categoryList?.addEventListener('keydown', e => {
            if (e.key === 'Escape' || e.key === 'ArrowLeft') {
                e.preventDefault();
                this.setCategorySidebar(false);
                this.categoryToggle?.focus();
            } else if (e.key === 'ArrowRight' || e.key === 'Enter') {
                e.preventDefault();
                if (this.filteredChannels.length && this.startTime) this.focusGuideRow(0, this.startTime.getTime());
            }
        });
        const savedCategories = this.readGuidePreference('nodecast.guideCategoriesExpanded');
        this.setCategorySidebar(savedCategories === null ? Boolean(window.matchMedia?.('(min-width: 1100px)').matches) : savedCategories === 'true', false);
        this.themeSelect?.addEventListener('change', () => this.setGuideTheme(this.themeSelect.value));
        this.setGuideTheme(this.readGuidePreference('nodecast.guideTheme'));

        // Search input
        if (this.searchInput) {
            this.searchInput.addEventListener('input', this.debounce(() => {
                if (this.scrollContainer) this.scrollContainer.scrollTop = 0;
                this.selection = null;
                this.render();
            }, 300));
        }

        // Update current time indicator every minute
        setInterval(() => this.updateNowIndicator(), 60000);

        document.addEventListener('visibilitychange', () => {
            if (!document.hidden && this._backgroundRefreshTimer) {
                this.refreshNowPlayingIfVisible().catch(err => {
                    console.error('[EPG] Visibility refresh failed:', err);
                });
            }
        });

        document.querySelector('.guide-header')?.addEventListener('keydown', e => {
            if(e.key==='Select'&&e.target.matches('button:not([disabled])')){e.preventDefault();if(!e.repeat)e.target.click();return;}
            if (e.key !== 'ArrowDown' || !e.target.matches('button')) return;
            if (!this.filteredChannels.length) return;
            e.preventDefault();
            const index = Math.max(0, this.filteredChannels.findIndex(({sourceChannel:c}) =>
                String(c.id)===this.selection?.id && String(c.sourceId)===this.selection?.sourceId));
            this.focusGuideRow(index,this.selection?.time || this.startTime.getTime());
        });
        this.initResizer();
        this.initProgrammePanel();
        this.programmePanel.addEventListener('keydown', e => {
            const controls = [...this.programmePanel.querySelectorAll('summary,button:not([disabled]),select:not([disabled])')]
                .filter(el => !el.closest('details:not([open])') || el.tagName === 'SUMMARY');
            const index = controls.indexOf(e.target);
            if (index < 0 || e.target.tagName === 'SELECT') return;
            if(e.key==='Select'&&e.target.tagName==='BUTTON'){e.preventDefault();if(!e.repeat)e.target.click();return;}
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault(); controls[index+(e.key==='ArrowLeft'?-1:1)]?.focus();
            }
            if (e.key === 'ArrowUp') { e.preventDefault(); document.getElementById('guide-today')?.focus(); }
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                const row = this.filteredChannels.findIndex(({sourceChannel:c}) => String(c.id)===this.selection?.id && String(c.sourceId)===this.selection?.sourceId);
                this.focusGuideRow(Math.max(0,row),this.selection?.time || this.startTime.getTime());
            }
        });
    }

    /**
     * Initialize sidebar resizer
     */
    initResizer() {
        let isResizing = false;
        let startX, startWidth;

        document.addEventListener('mousedown', (e) => {
            if (e.target.classList.contains('resize-handle')) {
                isResizing = true;
                startX = e.clientX;
                const sidebar = document.querySelector('.epg-channel-info');
                startWidth = sidebar.getBoundingClientRect().width;
                e.target.classList.add('active');
                document.body.style.cursor = 'col-resize';
                e.preventDefault(); // Prevent text selection
            }
        });

        document.addEventListener('mousemove', (e) => {
            if (!isResizing) return;

            const diff = e.clientX - startX;
            const newWidth = Math.max(150, Math.min(500, startWidth + diff)); // Min 150px, Max 500px

            document.documentElement.style.setProperty('--epg-sidebar-width', `${newWidth}px`);
            this.syncHeaderCornerWidth();
            this.updateNowIndicator(); // Update line position
        });

        document.addEventListener('mouseup', () => {
            if (isResizing) {
                isResizing = false;
                document.querySelectorAll('.resize-handle').forEach(h => h.classList.remove('active'));
                document.body.style.cursor = '';
            }
        });
    }

    /**
     * Navigate time
     */
    async navigate(hours) {
        this.timeOffset = Math.max(-30*24,Math.min(24,this.timeOffset+hours));
        const start=this.guideStart();
        const generation=this.guideGeneration=(this.guideGeneration||0)+1;
        try {await this.fetchEpgData(false,start,generation);if(generation===this.guideGeneration)this.render();}
        catch {if(generation===this.guideGeneration){this.timeOffset=this.renderedOffset||0;this.dateDisplay.textContent='Guide unavailable — retry';}}
    }
    guideStart(){return Math.floor(Date.now()/3600000)*3600000+this.timeOffset*3600000;}


    /**
     * Start background EPG display refresh timer
     * This only refreshes the UI from cached server data.
     * The actual sync runs on the server independently.
     */
    startBackgroundRefresh() {
        // Clear any existing timer
        this.stopBackgroundRefresh();

        // Refresh display from cache every 5 minutes to pick up server-side sync results
        const refreshIntervalMs = 5 * 60 * 1000; // 5 minutes

        console.log('[EPG] Starting display refresh timer: every 5 minutes');

        this._backgroundRefreshTimer = setInterval(() => {
            this.refreshNowPlayingIfVisible().catch(err => {
                console.error('[EPG] Display refresh failed:', err);
            });
        }, refreshIntervalMs);
    }

    async refreshNowPlayingIfVisible() {
        if (document.hidden) return false;

        console.log('[EPG] Refreshing now-playing data from cache');
        await this.fetchNowPlaying();
        if (window.app?.channelList) {
            window.app.channelList.clearProgramInfoCache();
            window.app.channelList.updateVisibleEpgInfo?.();
        }
        return true;
    }

    /**
     * Stop background EPG refresh timer
     */
    stopBackgroundRefresh() {
        if (this._backgroundRefreshTimer) {
            clearInterval(this._backgroundRefreshTimer);
            this._backgroundRefreshTimer = null;
            console.log('[EPG] Background refresh timer stopped');
        }
    }

    /**
     * Get last refresh time for display
     */
    getLastRefreshTime() {
        return this.lastRefreshTime || null;
    }

    /**
     * Load EPG data (server-side caching)
     */
    async loadEpg(forceRefresh = false) {
        this.isLoading = true;
        this.loadError = null;
        try {
            this.container.innerHTML = '<div class="loading"></div>';
            await this.fetchEpgData(forceRefresh);
            this.fullEpgLoaded = true;
            this.lastRefreshTime = new Date();
            this.isLoading = false;
            this.render();

            if (!this._backgroundRefreshTimer) {
                this.startBackgroundRefresh();
            }
        } catch (err) {
            this.isLoading = false;
            this.loadError = 'Unable to load EPG data';
            console.error('Error loading EPG:', err);
            this.container.innerHTML = `
        <div class="empty-state">
          <p>Error loading EPG</p>
          <p class="hint">${escapeHtml(err.message)}</p>
        </div>
      `;
        }
    }

    /**
     * Fetch EPG data from sources
     */
    async fetchEpgData(_forceRefresh, start=this.guideStart(), generation=this.guideGeneration=(this.guideGeneration||0)+1) {
        const data = await this._fetchFromSources('full',start);
        if(generation!==this.guideGeneration)return;
        this.channels = data.channels;
        this.programmes = data.programmes;
        this.channelMap = this._indexChannels(this.channels);
        this.programmesByChannel = new Map();

        for (const programme of this.programmes) {
            const channelProgrammes = this.programmesByChannel.get(programme.channelId) || [];
            channelProgrammes.push(programme);
            this.programmesByChannel.set(programme.channelId, channelProgrammes);
        }
        for (const channelProgrammes of this.programmesByChannel.values()) {
            channelProgrammes.sort((a, b) => new Date(a.start) - new Date(b.start));
        }

        await this._loadFavorites();
    }

    async fetchNowPlaying() {
        const data = await this._fetchFromSources('now');
        this.nowChannels = data.channels;
        this.nowChannelMap = this._indexChannels(this.nowChannels);
        this.nowByChannel = new Map(data.programmes.map(programme => [programme.channelId, programme]));

        if (!this.fullEpgLoaded) {
            this.channels = this.nowChannels;
            this.channelMap = this.nowChannelMap;
        }

        await this._loadFavorites();
    }

    async _fetchFromSources(mode,start) {
        const allSources = await API.sources.getAll();
        const sources = allSources.filter(source =>
            (source.type === 'epg' || source.type === 'xtream')
            && source.enabled
            && API.sources.isVisibleIn(source, 'live')
        );

        if (sources.length === 0) {
            return { channels: [], programmes: [] };
        }

        const results = await Promise.allSettled(sources.map(source =>
            mode === 'now'
                ? API.proxy.epg.getNow(source.id)
                : API.proxy.epg.get(source.id,start)
        ));
        const successful = results.filter(result => result.status === 'fulfilled');

        results.forEach((result, index) => {
            if (result.status === 'rejected') {
                console.warn(`Failed to load ${mode} EPG for source ${sources[index].name}:`, result.reason);
            }
        });

        if (successful.length === 0) {
            throw new Error('Failed to load EPG data from any source');
        }

        return successful.reduce((merged, result) => {
            for (const channel of result.value.channels || []) {
                merged.channels.push(channel);
            }
            for (const programme of result.value.programmes || []) {
                merged.programmes.push(programme);
            }
            return merged;
        }, { channels: [], programmes: [] });
    }

    _indexChannels(channels) {
        const index = new Map();
        channels.forEach(channel => {
            index.set(channel.id, channel);
            if (channel.name) {
                index.set(channel.name.toLowerCase(), channel);
            }
        });
        return index;
    }

    async _loadFavorites() {
        const favorites = await API.favorites.getAll();
        this.favorites = new Set(favorites.filter(f => !f.item_type || f.item_type === 'channel').map(f => `${f.source_id}:${f.item_id || f.channel_id}`));
    }

    /**
     * Get current program for a channel
     * @param {string} tvgId - The EPG channel ID (tvg-id)
     * @param {string} channelName - The channel name (for fallback)
     * @returns {object|null} Program object with title, start, stop
     */
    getCurrentProgram(tvgId, channelName) {
        const nowTime = Date.now();
        const nowChannel = this._findEpgChannel(tvgId, channelName, this.nowChannelMap);
        const currentNow = nowChannel ? this.nowByChannel.get(nowChannel.id) : null;
        const cached = currentNow
            && nowTime >= new Date(currentNow.start).getTime()
            && nowTime < new Date(currentNow.stop).getTime() ? currentNow : null;
        if (cached && String(cached.description || '').trim()) return cached;

        const epgChannel = this._findEpgChannel(tvgId, channelName, this.channelMap);
        const current = epgChannel && (this.programmesByChannel.get(epgChannel.id) || []).find(programme => {
            const start = new Date(programme.start).getTime();
            const stop = new Date(programme.stop).getTime();
            return nowTime >= start && nowTime < stop;
        });
        return current || cached || null;
    }

    _findEpgChannel(tvgId, channelName, channelMap) {
        if (tvgId && channelMap?.has(tvgId)) {
            return channelMap.get(tvgId);
        }
        if (channelName && channelMap) {
            return channelMap.get(channelName.toLowerCase()) || channelMap.get(channelName.replace(/(?:[●•◉⏪↶◦○·]|\.)\s*$/u,'').trim().toLowerCase()) || null;
        }
        return null;
    }

    getProgrammesForChannel(channelId) {
        return this.programmesByChannel.get(channelId) || [];
    }

    invalidateFullGuide() {
        this._windowProgrammeCache = new Map();
        this.fullEpgLoaded = false;
        this.programmes = [];
        this.programmesByChannel = new Map();
    }

    /**
     * Update filtered channels based on search or group
     */
    updateFilteredChannels() {
        const searchTerm = this.searchInput ? this.searchInput.value.toLowerCase().trim() : '';
        const searchStart = this.guideStart();

        const matched = this.allMatchedChannels.filter(m => {
            const ch = m.sourceChannel;
            if (this.selectedSource && String(ch.sourceId) !== this.selectedSource) return false;
            if (this.selectedGroup === 'Favorites' && !this.favorites.has(`${ch.sourceId}:${ch.id}`)) return false;
            if (this.selectedGroup && !['Favorites', 'All'].includes(this.selectedGroup)
                && (ch.groupTitle || 'Uncategorized') !== this.selectedGroup) return false;
            return !searchTerm || String(ch.name || '').toLowerCase().includes(searchTerm)
                || Boolean(m.epgChannel && this.getProgrammesForChannel(m.epgChannel.id).some(p =>
                    Date.parse(p.start) < searchStart + EpgGuide.WINDOW_MINUTES * 60000
                    && Date.parse(p.stop) > searchStart
                    && [p.title, p.description].some(value => String(value || '').toLowerCase().includes(searchTerm))));
        });
        this.filteredChannels = this.groupVariants ? ChannelVariants.group(matched) : matched;
    }

    /**
     * Render the EPG grid
     */
    render() {
        if (this.isLoading) {
            this.container.innerHTML = '<div class="loading"></div>';
            return;
        }
        if (this.loadError) {
            this.container.innerHTML = `<div class="empty-state"><p>Error loading EPG</p><p class="hint">${escapeHtml(this.loadError)}</p></div>`;
            return;
        }

        // Get channel list instance
        const channelList = window.app?.channelList;
        if (!channelList) return;

        // Get channels and filter out hidden ones (always enforce hidden in EPG)
        // Note: We only check individual channel visibility, not group visibility
        // A group is implicitly visible if it has any visible children
        const guideChannels = channelList.guideChannels || channelList.channels || [];
        const playableChannels = guideChannels.filter(ch => {
            // Use streamId (raw ID) for hidden check since that's what SourceManager stores
            const rawChannelId = ch.streamId || ch.id;
            const isChannelHidden = channelList.isHidden('channel', ch.sourceId, rawChannelId);
            return !isChannelHidden;
        });



        if (playableChannels.length === 0) {
            this.detachGuideScroll();
            this._guideResizeObserver?.disconnect();
            this.settingsChannel=null;
            this.programmePanel.hidden = !window.app?.pages?.guide?.preview;
            this.container.innerHTML = `
                <div class="empty-state">
                    <p>No visible channels available</p>
                    <p class="hint">Check your content settings or add a source</p>
                </div>
            `;
            return;
        }

        // Match ALL playable channels with optional EPG data
        const allChannels = playableChannels.map(sourceChannel => {
            const epgChannel = this._findEpgChannel(
                sourceChannel.tvgId,
                sourceChannel.name,
                this.channelMap
            );
            return { epgChannel, sourceChannel };
        });

        const sourceIds = [...new Set(allChannels.map(m => String(m.sourceChannel.sourceId)))];
        if (this.selectedSource && !sourceIds.includes(this.selectedSource)) this.selectedSource = '';
        if (this.sourceSelect) {
            this.sourceSelect.replaceChildren(new Option('All Sources', ''));
            for (const id of sourceIds) {
                const source = channelList.sources?.find(s => String(s.id) === id);
                this.sourceSelect.add(new Option(source?.name || 'Source ' + id, id));
            }
            this.sourceSelect.value = this.selectedSource;
        }
        const scopedChannels = allChannels.filter(m => !this.selectedSource || String(m.sourceChannel.sourceId) === this.selectedSource);
        const groups = [...new Set(scopedChannels.map(m => m.sourceChannel.groupTitle || 'Uncategorized'))].sort();
        if (this.selectedGroup && !['Favorites', 'All'].includes(this.selectedGroup) && !groups.includes(this.selectedGroup)) this.selectedGroup = '';

        // Add Favorites at the top if there are any
        const hasFavorites = scopedChannels.some(m => this.favorites.has(`${m.sourceChannel.sourceId}:${m.sourceChannel.id}`));

        // Only rebuild dropdown if groups have changed (performance optimization)
        const groupsKey = JSON.stringify([groups, hasFavorites]);
        if (this.groupSelect && this._lastGroupsKey !== groupsKey) {
            this._lastGroupsKey = groupsKey;
            const currentValue = this.selectedGroup;
            let optionsHtml = '';

            if (hasFavorites) {
                optionsHtml += `<option value="Favorites" ${currentValue === 'Favorites' ? 'selected' : ''}>Favorites</option>`;
            }

            optionsHtml += `<option value="" ${currentValue === '' ? 'selected' : ''}>All Groups</option>`;
            optionsHtml += groups.map(g => `<option value="${escapeHtml(g)}" ${g === currentValue ? 'selected' : ''}>${escapeHtml(g)}</option>`).join('');

            this.groupSelect.innerHTML = optionsHtml;
        } else if (this.groupSelect) {
            // Just update the selected value without rebuilding
            this.groupSelect.value = this.selectedGroup;
        }

        // Handle case where we defaulted to Favorites but user has none
        if (this.selectedGroup === 'Favorites' && !hasFavorites) {
            this.selectedGroup = ''; // Fallback to 'All Groups'
            if (this.groupSelect) this.groupSelect.value = '';
        }

        this.syncCategorySidebar(groups, hasFavorites);

        // Store all channels (matched with EPG data) for filtering
        this.allMatchedChannels = allChannels;
        this.updateFilteredChannels();

        const oldFocus = this.container.contains(document.activeElement);
        const oldSelection = this.selection;
        const oldScrollTop = this.scrollContainer?.scrollTop || 0;
        this.detachGuideScroll();
        const oldScrollLeft = this.scrollContainer?.scrollLeft || 0;
        const sameWindow = this.renderedOffset === this.timeOffset;

        // Calculate time range and store for batch rendering
        this.startTime = new Date(this.guideStart());
        this.endTime = new Date(this.startTime.getTime() + EpgGuide.WINDOW_MINUTES * 60000);
        this.pixelsPerMinute = this.calculateGuideScale(this.container.clientWidth, this.container.querySelector('.epg-channel-info')?.offsetWidth || 250);
        this.renderedOffset=this.timeOffset;
        this._windowProgrammeCache = new Map();

        // Update date display
        this.updateDateDisplay(this.startTime);

        // Generate time slots
        const timeSlots = this.generateTimeSlots(this.startTime, this.endTime);

        // Calculate total height for virtual scrolling
        const totalHeight = this.filteredChannels.length * this.rowHeight;

        this._guideResizeObserver?.disconnect();
        // Build HTML structure - header is INSIDE scroll container for natural sync
        this.container.innerHTML = `
      <div class="epg-container" style="position: relative;">
        <div class="epg-scroll-container" >
          <div class="epg-time-header">
            <div class="epg-header-corner"></div>
            <div class="epg-time-slots">
              ${timeSlots.map(slot => `
                <div class="epg-time-slot" style="width: ${30 * this.pixelsPerMinute}px;">
                  ${slot.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </div>
              `).join('')}
            </div>
          </div>
          <div class="epg-spacer" style="height: ${totalHeight}px; position: relative;">
            <div class="epg-channel-rows" style="position: absolute; top: 0; left: 0; right: 0;"></div>
          </div>
        </div>
      </div>
    `;

        // Get references for virtual scrolling
        this.scrollContainer = this.container.querySelector('.epg-scroll-container');
        this.epgSpacer = this.container.querySelector('.epg-spacer');
        this.epgContainer = this.container.querySelector('.epg-channel-rows');

        // Clear visible rows cache
        this.visibleRows.clear();
        this._lastVisibleStart = -1;
        this._lastVisibleEnd = -1;



        // Get reference to time slots container for horizontal scroll sync
        this.timeSlotsContainer = this.container.querySelector('.epg-time-slots');

        // Set up scroll handler for virtual scrolling (debounced for performance)
        const viewport = this.scrollContainer;
        this._scrollHandler = () => {
            if (this._guideScrollFrame != null) return;
            this._guideScrollFrame = requestAnimationFrame(() => {
                this._guideScrollFrame = null;
                if (this.scrollContainer === viewport) this.updateVisibleRows();
            });
        };
        viewport.addEventListener('scroll', this._scrollHandler, { passive: true });
        if (typeof ResizeObserver !== 'undefined') {
            this._guideResizeObserver = new ResizeObserver(() => this.updateVisibleRows());
            this._guideResizeObserver.observe(this.scrollContainer);
        }

        // No need for horizontal scroll sync anymore - header is inside scroll container

        // Initial render of visible rows
        this.scrollContainer.scrollTop = oldScrollTop;
        this.scrollContainer.scrollLeft = sameWindow ? oldScrollLeft : 0;
        this.updateVisibleRows();

        // Sync header corner width with actual sidebar width (handles CSS overrides)
        this.syncHeaderCornerWidth();

        // Add now indicator and set up periodic refresh
        this.updateNowIndicator();
        const selectedIndex = oldSelection ? this.filteredChannels.findIndex(({sourceChannel:c}) =>
            String(c.id) === oldSelection.id && String(c.sourceId) === oldSelection.sourceId) : -1;
        const firstIndex = Math.max(0, Math.floor(this.scrollContainer.scrollTop / this.rowHeight));
        const index = selectedIndex >= 0 && (oldFocus || this.visibleRows.has(selectedIndex)) ? selectedIndex : Math.min(firstIndex, this.filteredChannels.length - 1);
        if (index >= 0) {
            const row = this.visibleRows.get(index);
            if (row || oldFocus) this.focusGuideRow(index, sameWindow && oldSelection ? oldSelection.time : this.timeOffset === 0 ? Date.now() : this.startTime.getTime(), oldFocus);
        }
        if (index < 0) {
            this.selection = null;
            this.programmePanel.querySelector('#epg-selected-title').textContent = 'No matching channels';
            this.programmePanel.querySelector('#epg-selected-time').textContent = '';
            if (this.programmePanel.querySelector('#epg-selected-sports')) this.programmePanel.querySelector('#epg-selected-sports').hidden = true;
            this.programmePanel.querySelector('#epg-selected-status').textContent = '';
            this.programmePanel.querySelector('#epg-selected-description').textContent = '';
            this.programmePanel.querySelector('#epg-selected-progress').hidden = true;
            this.programmePanel.querySelector('#epg-version-actions').replaceChildren();
        }
        // Clear any existing interval
        if (this._nowIndicatorInterval) {
            clearInterval(this._nowIndicatorInterval);
        }
        // Update indicator every 60 seconds
        this._nowIndicatorInterval = setInterval(() => this.updateNowIndicator(), 60000);
    }

    /**
     * Sync header corner width with actual sidebar width
     * This handles cases where CSS variables are overridden on mobile
     */
    detachGuideScroll() {
        if (this._scrollHandler) this.scrollContainer?.removeEventListener('scroll', this._scrollHandler);
        if (this._hScrollHandler) this.scrollContainer?.removeEventListener('scroll', this._hScrollHandler);
        if (this._guideScrollFrame != null) cancelAnimationFrame(this._guideScrollFrame);
        this._guideScrollFrame = null;
        this._scrollHandler = null;
        this._hScrollHandler = null;
    }

    syncHeaderCornerWidth() {
        const sidebar = this.container.querySelector('.epg-channel-info');
        const headerCorner = this.container.querySelector('.epg-header-corner');
        if (sidebar && headerCorner) {
            const actualWidth = sidebar.offsetWidth;
            headerCorner.style.width = `${actualWidth}px`;
            this.epgSpacer.style.width = `${actualWidth + EpgGuide.WINDOW_MINUTES * this.pixelsPerMinute}px`;
        }
    }

    /**
     * Update visible rows based on scroll position (Virtual Scrolling)
     */
    updateVisibleRows() {
        if (!this.scrollContainer || !this.epgContainer) return;

        const scrollTop = this.scrollContainer.scrollTop;
        const viewportHeight = this.scrollContainer.clientHeight;

        // Calculate visible range
        const startIndex = Math.max(0, Math.floor(scrollTop / this.rowHeight) - this.bufferRows);
        const endIndex = Math.min(
            this.filteredChannels.length - 1,
            Math.ceil((scrollTop + viewportHeight) / this.rowHeight) + this.bufferRows
        );

        // Skip if nothing changed
        if (startIndex === this._lastVisibleStart && endIndex === this._lastVisibleEnd) {
            return;
        }

        this._lastVisibleStart = startIndex;
        this._lastVisibleEnd = endIndex;

        // Determine which rows to add and remove
        const newVisibleSet = new Set();
        for (let i = startIndex; i <= endIndex; i++) {
            newVisibleSet.add(i);
        }

        // Remove rows that are no longer visible
        for (const [index, row] of this.visibleRows) {
            if (!newVisibleSet.has(index)) {
                row.remove();
                this.visibleRows.delete(index);
            }
        }

        // Add new visible rows
        for (let i = startIndex; i <= endIndex; i++) {
            if (!this.visibleRows.has(i) && i < this.filteredChannels.length) {
                const row = this.createChannelRow(i);
                this.visibleRows.set(i, row);
                this.epgContainer.appendChild(row);
            }
        }
    }

    /**
     * Create a channel row element for virtual scrolling
     */
    getWindowProgrammes(channelId) {
        const cache = this._windowProgrammeCache || (this._windowProgrammeCache = new Map());
        const programmes = this.getProgrammesForChannel(channelId);
        const start = this.startTime.getTime(), end = this.endTime.getTime();
        const entry = cache.get(channelId);
        if (entry && entry.programmes === programmes && entry.start === start && entry.end === end) return entry.rows;
        const rows = programmes.filter(p => Date.parse(p.start) < end && Date.parse(p.stop) > start);
        // Bound retained rows even for very large catalogues.
        if (cache.size >= 256) cache.delete(cache.keys().next().value);
        cache.set(channelId, { programmes, start, end, rows });
        return rows;
    }

    createChannelRow(index) {
        const { epgChannel, sourceChannel } = this.filteredChannels[index];
        const isFavorite = this.favorites.has(`${sourceChannel.sourceId}:${sourceChannel.id}`);

        // Get programs if EPG data exists
        const channelProgrammes = epgChannel ? this.getWindowProgrammes(epgChannel.id) : [];

        // Fallback values if EPG channel is missing
        const logo = this.getProxiedImageUrl(sourceChannel.tvgLogo || (epgChannel && epgChannel.icon));
        const name = sourceChannel.name || (epgChannel && epgChannel.name);

        const row = document.createElement('div');
        row.className = 'epg-channel-row';
        row.dataset.channelId = sourceChannel.id;
        row.dataset.sourceId = sourceChannel.sourceId;
        row.dataset.index = index;
        row.classList.toggle('playing', this.isPlayingChannel(sourceChannel));
        // Position absolutely for virtual scrolling
        row.style.position = 'absolute';
        row.style.top = `${index * this.rowHeight}px`;
        row.style.left = '0';
        row.style.right = '0';
        row.style.height = `${this.rowHeight}px`;

        row.innerHTML = `
          <div class="epg-channel-info" tabindex="0" role="group" aria-label="${escapeHtml(name || 'Channel')}">
            <span class="epg-channel-number">${escapeHtml(String(sourceChannel.channelNumber ?? index + 1))}</span>
            <button class="favorite-btn ${isFavorite ? 'active' : ''}" title="${isFavorite ? 'Remove from Favorites' : 'Add to Favorites'}">
              ${isFavorite ? Icons.favorite : Icons.favoriteOutline}
            </button>
            <img class="epg-channel-logo" src="${escapeHtml(logo)}" 
                 alt="" onerror="this.onerror=null;this.src='img/placeholder.png'">
            <span class="epg-channel-name">${escapeHtml(name)}${this.archiveDays(sourceChannel) ? ' <span title="Catch-up may be available" aria-label="Catch-up capability">↶</span>' : ''}</span>
            <span class="epg-playing-indicator" aria-label="Playing">▶</span>
            <div class="resize-handle"></div>
          </div>
          <div class="epg-programs">
            ${this.renderProgrammes(channelProgrammes, this.startTime, this.endTime, sourceChannel)}
          </div>
        `;

        this.attachRowListeners(row);
        return row;
    }

    /**
     * Attach event listeners to an EPG row
     */
    attachRowListeners(row) {
        // Program click handlers
        row.querySelectorAll('.epg-program').forEach(prog => {
            if (!prog.dataset.start) return;
            prog.tabIndex = 0;
            prog.setAttribute?.('role','button');
            const select = () => this.selectProgramme(prog, row);
            prog.addEventListener('focus', select);
            const activate = () => {
                select();
                const now = Date.now();
                if (Date.parse(prog.dataset.start) <= now && now < Date.parse(prog.dataset.stop)) {
                    // OK still previews the exact channel, then opens fullscreen on a second activation.
                    // Watch/Record remain explicit actions in the selected programme panel.
                    const channel = this.filteredChannels[Number(row.dataset.index)]?.sourceChannel;
                    if (channel) window.app?.pages?.guide?.activateChannel(channel);
                }
            };
            prog.addEventListener('click', activate);
            prog.addEventListener('keydown', e => {
                if (['Enter',' ','Select'].includes(e.key)) {
                    e.preventDefault(); if (e.repeat) return; activate();
                    if (Date.parse(prog.dataset.stop) <= Date.now()) this.programmePanel?.querySelector('#epg-replay')?.focus();
                    return;
                }
                if (e.key === 'ContextMenu' || e.key === 'Info') {
                    e.preventDefault(); this.focusProgrammeActions(); return;
                }
                if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                    e.preventDefault();
                    const cells = [...row.querySelectorAll('.epg-program[data-start]')];
                    const target = cells[cells.indexOf(prog)+(e.key === 'ArrowLeft' ? -1 : 1)];
                    if (target) this.focusCell(target);
                    else if (e.key === 'ArrowLeft') row.querySelector('.epg-channel-info')?.focus();
                    else document.getElementById('guide-next')?.focus();
                }
                if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                    e.preventDefault();
                    const index = Number(row.dataset.index)+(e.key === 'ArrowUp' ? -1 : 1);
                    if (index < 0) { this.focusProgrammeActions(); return; }
                    if (index >= this.filteredChannels.length) return;
                    this.focusGuideRow(index, this.focusTime(prog));
                }
            });
        });

        const info = row.querySelector('.epg-channel-info');
        if (info) {
            info.addEventListener?.('keydown', e => {
                if (e.target !== info) return;
                const index = Number(row.dataset.index);
                if (e.key === 'ArrowRight') { e.preventDefault(); this.focusGuideRow(index, this.selection?.time || this.startTime.getTime()); }
                if (e.key === 'ArrowLeft' || e.key === 'ContextMenu') { e.preventDefault(); this.focusProgrammeActions(); }
                if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                    e.preventDefault();
                    const next = index + (e.key === 'ArrowUp' ? -1 : 1);
                    if (next < 0) this.focusProgrammeActions();
                    else if (next < this.filteredChannels.length) this.focusGuideRow(next, this.selection?.time || this.startTime.getTime());
                }
                if (['Enter',' ','Select'].includes(e.key)) { e.preventDefault(); if (!e.repeat) this.activateRowChannel(row); }
            });
            info.addEventListener?.('focus', () => {
                if (!row.querySelector('.epg-program[data-start]')) this.selectEmptyChannel(row);
            });
            // Name/Logo click plays channel
            info.querySelector('.epg-channel-name')?.addEventListener('click', (e) => {
                e.stopPropagation();
                this.activateRowChannel(row);
            });
            info.querySelector('.epg-channel-logo')?.addEventListener('click', (e) => {
                e.stopPropagation();
                this.activateRowChannel(row);
            });

            // Favorite click
            const favBtn = info.querySelector('.favorite-btn');
            if (favBtn) {
                favBtn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    const sourceId = parseInt(row.dataset.sourceId);
                    const channelId = row.dataset.channelId;
                    await this.toggleFavorite(sourceId, channelId);
                });
            }
        }
    }

    activateRowChannel(row) {
        const channel = this.filteredChannels[Number(row.dataset.index)]?.sourceChannel;
        if (channel) return window.app?.pages?.guide?.activateChannel(channel);
    }

    isPlayingChannel(channel) {
        const current = window.app?.player?.currentChannel;
        return !!current && current.type !== 'archive' && String(current.id) === String(channel.id)
            && String(current.sourceId) === String(channel.sourceId);
    }

    refreshPlayingRows() {
        for (const [index,row] of this.visibleRows) {
            const channel = this.filteredChannels[index]?.sourceChannel;
            row.classList.toggle('playing', !!channel && this.isPlayingChannel(channel));
        }
    }

    focusTime(prog) {
        const start = Date.parse(prog.dataset.start), end = Date.parse(prog.dataset.stop);
        const anchor = this.selection?.time;
        return Number.isFinite(anchor) && anchor >= start && anchor < end ? anchor : Math.max(start, this.startTime?.getTime() || start);
    }

    programmeAtTime(cells,time) {
        return cells.find(cell => Date.parse(cell.dataset.start) <= time && time < Date.parse(cell.dataset.stop))
            || [...cells].sort((a,b) => Math.abs(Date.parse(a.dataset.start)-time)-Math.abs(Date.parse(b.dataset.start)-time))[0];
    }

    focusProgrammeActions() {
        const target = this.programmePanel?.querySelector('#epg-watch-now, #epg-replay, #epg-reminder, .epg-preview-expand') || document.getElementById('guide-settings-open');
        (target || document.getElementById('guide-today'))?.focus();
    }

    focusCell(cell) {
        cell.focus({preventScroll:true});
        const viewport = this.scrollContainer;
        const sidebar = cell.closest('.epg-channel-row')?.querySelector('.epg-channel-info');
        const bounds = viewport.getBoundingClientRect(), rect = cell.getBoundingClientRect();
        const left = bounds.left + (sidebar?.offsetWidth || 0);
        // Do not scroll a long programme's start offscreen just to expose its end.
        if (rect.right <= left || rect.left >= bounds.right || (rect.left < left && rect.width < bounds.right-left))
            viewport.scrollLeft += rect.left - left;
        else if (rect.right > bounds.right && rect.width < bounds.right-left)
            viewport.scrollLeft += rect.right - bounds.right;
    }


    focusGuideRow(index,time,moveFocus=true) {
        if (index < 0 || index >= this.filteredChannels.length) return;
        const viewport = this.scrollContainer;
        if (moveFocus) {
            const top = index * this.rowHeight;
            const header = this.container.querySelector('.epg-time-header')?.offsetHeight || 0;
            if (top < viewport.scrollTop) viewport.scrollTop = top;
            else if (top + this.rowHeight > viewport.scrollTop + viewport.clientHeight - header)
                viewport.scrollTop = top + this.rowHeight - viewport.clientHeight + header;
            this.updateVisibleRows();
        }
        const row = this.visibleRows.get(index);
        if (!row) return;
        const cells = [...row.querySelectorAll('.epg-program[data-start]')];
        const cell = this.programmeAtTime(cells,time);
        if (cell) {
            if (moveFocus) this.focusCell(cell);
            else this.selectProgramme(cell,row);
        } else {
            this.selectEmptyChannel(row);
            if (moveFocus) row.querySelector('.epg-channel-info')?.focus({preventScroll:true});
        }
    }

    /**
     * Toggle favorite
     */
    async toggleFavorite(sourceId, channelId) {
        const key = `${sourceId}:${channelId}`;
        this.pendingFavorites ||= new Set();
        if (this.pendingFavorites.has(key)) return;
        this.pendingFavorites.add(key);
        const wasFavorite = this.favorites.has(key);
        const isNowFavorite = !wasFavorite;

        // 1. Optimistic Update (EPG)
        if (isNowFavorite) {
            this.favorites.add(key);
        } else {
            this.favorites.delete(key);
        }

        // Update DOM (All matching buttons in EPG)
        const rows = this.container.querySelectorAll(`.epg-channel-row[data-channel-id="${escapeSelectorValue(channelId)}"][data-source-id="${escapeSelectorValue(sourceId)}"]`);
        rows.forEach(row => {
            const btn = row.querySelector('.favorite-btn');
            if (btn) {
                if (isNowFavorite) {
                    btn.classList.add('active');
                    btn.innerHTML = Icons.favorite;
                    btn.title = 'Remove from Favorites';
                } else {
                    btn.classList.remove('active');
                    btn.innerHTML = Icons.favoriteOutline;
                    btn.title = 'Add to Favorites';
                }
            }
        });

        // 2. Sync Channel List State (Optimistic)
        if (window.app?.channelList) {
            window.app.channelList.syncFavorite(sourceId, channelId, isNowFavorite);
        }

        try {
            // 3. API Call
            if (wasFavorite) {
                await API.favorites.remove(sourceId, channelId, 'channel');
            } else {
                await API.favorites.add(sourceId, channelId, 'channel');
            }

            // 4. Re-render if viewing Favorites group (so new favorites appear immediately)
            this.render();
        } catch (err) {
            console.error('Error toggling favorite in EPG:', err);

            // Revert EPG
            if (wasFavorite) {
                this.favorites.add(key);
            } else {
                this.favorites.delete(key);
            }

            rows.forEach(row => {
                const btn = row.querySelector('.favorite-btn');
                if (btn) {
                    if (wasFavorite) {
                        btn.classList.add('active');
                        btn.innerHTML = Icons.favorite;
                        btn.title = 'Remove from Favorites';
                    } else {
                        btn.classList.remove('active');
                        btn.innerHTML = Icons.favoriteOutline;
                        btn.title = 'Add to Favorites';
                    }
                }
            });

            // Revert Channel List
            if (window.app?.channelList) {
                window.app.channelList.syncFavorite(sourceId, channelId, wasFavorite);
            }
            this.render();
        } finally {
            this.pendingFavorites.delete(key);
        }
    }

    /**
     * Sync favorite status from external source (e.g. ChannelList) without API call
     */
    syncFavorite(sourceId, channelId, isFavorite) {
        // Ensure consistent string format for key
        const key = `${String(sourceId)}:${String(channelId)}`;
        const currentlyFav = this.favorites.has(key);

        if (currentlyFav === isFavorite) return; // No change needed

        // Update State
        if (isFavorite) {
            this.favorites.add(key);
        } else {
            this.favorites.delete(key);
        }

        // Update DOM (All instances in EPG)
        const rows = this.container.querySelectorAll(`.epg-channel-row[data-channel-id="${escapeSelectorValue(channelId)}"][data-source-id="${escapeSelectorValue(sourceId)}"]`);
        rows.forEach(row => {
            const btn = row.querySelector('.favorite-btn');
            if (btn) {
                if (isFavorite) {
                    btn.classList.add('active');
                    btn.innerHTML = Icons.favorite;
                    btn.title = 'Remove from Favorites';
                } else {
                    btn.classList.remove('active');
                    btn.innerHTML = Icons.favoriteOutline;
                    btn.title = 'Add to Favorites';
                }
            }
        });

        // Refresh category availability and the visible Favorites group.
        if (this.container?.isConnected && this.allMatchedChannels?.length) this.render();
    }

    /**
     * Generate time slots
     */
    generateTimeSlots(start, end) {
        const slots = [];
        const current = new Date(start);

        while (current < end) {
            slots.push(new Date(current));
            current.setTime(current.getTime() + 30*60000);
        }

        return slots;
    }

    /**
     * Render programmes for a channel
     */
    renderProgrammes(programmes, startTime, endTime, channel) {
        if (programmes.length === 0) {
            const width = (endTime - startTime) / 60000 * this.pixelsPerMinute;
            return `<div class="epg-program" style="width: ${width}px;"><span class="epg-program-title">No data</span></div>`;
        }

        const now = new Date();
        let html = '';
        let currentPos = startTime.getTime();

        for (const prog of programmes) {
            const progStart = Math.max(new Date(prog.start).getTime(), startTime.getTime());
            const progEnd = Math.min(new Date(prog.stop).getTime(), endTime.getTime());

            // Fill gap if needed
            if (progStart > currentPos) {
                const gapWidth = (progStart - currentPos) / 60000 * this.pixelsPerMinute;
                html += `<div class="epg-program" style="width: ${gapWidth}px;"></div>`;
            }

            const width = (progEnd - progStart) / 60000 * this.pixelsPerMinute;
            const isCurrent = new Date(prog.start) <= now && new Date(prog.stop) > now;
            const replay=this.canReplay(channel,new Date(prog.start).getTime(),new Date(prog.stop).getTime(),now.getTime());

            html += `
        <div class="epg-program ${isCurrent ? 'current' : replay ? 'catchup' : ''}" 
             style="width: ${width}px;${replay?'border-bottom:3px solid #43b58a;':''}"
             data-title="${escapeHtml(prog.title || '')}"
             data-description="${escapeHtml(prog.description || '')}"
             data-start="${escapeHtml(prog.start)}"
             data-stop="${escapeHtml(prog.stop)}">
          <div class="epg-program-title">${replay ? '<span title="Catch-up programme">↶ </span>' : ''}${escapeHtml(prog.title || 'Unknown')}</div>
          <div class="epg-program-time">
            ${new Date(prog.start).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
          </div>
        </div>
      `;

            currentPos = progEnd;
        }

        return html;
    }

    /**
     * Update date display
     */
    updateDateDisplay(date) {
        const today = new Date();
        const tomorrow = new Date(today);
        tomorrow.setDate(tomorrow.getDate() + 1);

        if (date.toDateString() === today.toDateString()) {
            this.dateDisplay.textContent = 'Today · ' + date.toLocaleDateString([], {month:'short',day:'numeric'});
        } else if (date.toDateString() === tomorrow.toDateString()) {
            this.dateDisplay.textContent = 'Tomorrow · ' + date.toLocaleDateString([], {month:'short',day:'numeric'});
        } else {
            this.dateDisplay.textContent = date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
        }
        this.dateDisplay.textContent += ' · ' + date.toLocaleTimeString([], {hour:'numeric',minute:'2-digit'});
    }

    /**
     * Debounce utility
     */
    debounce(func, wait) {
        let timeout;
        return function executedFunction(...args) {
            const later = () => {
                clearTimeout(timeout);
                func(...args);
            };
            clearTimeout(timeout);
            timeout = setTimeout(later, wait);
        };
    }

    updateNowIndicator() {
        const now = new Date();
        // Place indicator inside the spacer so it scrolls with content
        const spacer = this.container.querySelector('.epg-spacer');
        if (!spacer) return;

        // Remove existing indicator
        const existing = spacer.querySelector('.epg-now-line');
        if (existing) existing.remove();

        // Calculate position relative to EPG start time
        const minutesFromStart = (now - this.startTime) / 60000;
        if (minutesFromStart < 0 || minutesFromStart > 1440) return; // Not in visible 24h range

        // Get sidebar width to offset the indicator
        const sidebar = this.container.querySelector('.epg-channel-info');
        const sidebarWidth = sidebar ? sidebar.offsetWidth : 150;

        // Position is sidebar + time offset
        const leftPos = sidebarWidth + (minutesFromStart * this.pixelsPerMinute);

        const indicator = document.createElement('div');
        indicator.className = 'epg-now-line';
        indicator.style.left = `${leftPos}px`;
        spacer.appendChild(indicator);
    }

    /**
     * Show program details modal
     */
    archiveOverride(channel){
        try{return JSON.parse(localStorage.getItem('nodecast.catchup.'+channel.sourceId+':'+channel.streamId)||'{}')||{};}catch{return {};}
    }
    archiveCapability(channel){
        return window.CatchupPolicy?.capability(channel,this.archiveOverride(channel||{}))||{days:0,kind:'unknown'};
    }
    archiveDays(channel){return this.archiveCapability(channel).days;}
    canReplay(channel,start,end,now=Date.now()){return !!window.CatchupPolicy?.eligible(this.archiveCapability(channel),start,end,now);}
    configureArchive(channel){
        const current=this.archiveOverride(channel);
        const dlg=document.createElement('dialog');dlg.style.cssText='padding:20px;max-width:90vw;background:var(--bg-secondary,#182230);color:inherit';
        const label=document.createElement('label');label.textContent='Catch-up days (blank = automatic; 0 = off)';
        const days=document.createElement('input');days.type='number';days.min='0';days.max='30';days.value=current.disabled?'0':current.days??'';label.append(days);
        const zoneLabel=document.createElement('label');zoneLabel.textContent='Provider time zone (IANA, e.g. Europe/London; default UTC)';
        const zone=document.createElement('input');zone.value=current.zone||'UTC';zoneLabel.append(zone);
        const save=document.createElement('button');save.textContent='Save';const cancel=document.createElement('button');cancel.textContent='Cancel';
        const error=document.createElement('p');error.setAttribute('role','status');
        save.onclick=()=>{const value=days.value.trim();if(value!==''&&value!=='0'&&!window.CatchupPolicy.validDays(value)){error.textContent='Enter 0–30 days.';return;}
            try{window.CatchupPolicy.zoneOffset(zone.value.trim(),Date.now());localStorage.setItem('nodecast.catchup.'+channel.sourceId+':'+channel.streamId,JSON.stringify({days:value&&value!=='0'?Number(value):undefined,disabled:value==='0',zone:zone.value.trim()}));dlg.close();this.render();}catch{error.textContent='Enter a valid time-zone name.';}};
        cancel.onclick=()=>dlg.close();dlg.append(label,document.createElement('br'),zoneLabel,error,save,cancel);dlg.addEventListener('close',()=>dlg.remove(),{once:true});document.body.append(dlg);dlg.showModal();
    }
    playArchive(channel,start,end,title){
        if(!this.canReplay(channel,start,end))return;
        const override=this.archiveOverride(channel);
        const offsetMinutes=window.CatchupPolicy.zoneOffset(override.zone||'UTC',start);
        return window.app?.pages?.guide?.playArchive(channel,{startAt:start,endAt:end,offsetMinutes,days:this.archiveDays(channel),manualDays:override.days},title);
    }
    // Local reminders deliberately never tune a channel or open a provider connection.
    readReminders(now = Date.now()) {
        try {
            const rows = JSON.parse(this.readGuidePreference('nodecast.guideReminders') || '[]');
            return Array.isArray(rows) ? rows.filter(r => r && typeof r.key === 'string'
                && Number.isFinite(r.start) && Number.isFinite(r.stop) && r.stop > now).slice(0, 100) : [];
        } catch { return []; }
    }

    reminderKey(channel, start) {
        return JSON.stringify([String(channel.sourceId), String(channel.id), start]);
    }

    toggleReminder(channel, start, stop, title, now = Date.now()) {
        const rows = this.readReminders(now);
        const key = this.reminderKey(channel, start);
        const index = rows.findIndex(r => r.key === key);
        if (index >= 0) rows.splice(index, 1);
        else {
            if (!Number.isFinite(start) || !Number.isFinite(stop) || start <= now || stop <= start || rows.length >= 100) return null;
            rows.push({key, start, stop, title: String(title || 'Programme').slice(0, 200), channel: String(channel.name || '').slice(0, 200), notified: false});
        }
        try { localStorage.setItem('nodecast.guideReminders', JSON.stringify(rows)); }
        catch { return null; }
        return index < 0;
    }

    checkReminders(now = Date.now()) {
        const rows = this.readReminders(now);
        const due = rows.filter(r => !r.notified && r.start <= now);
        if (!due.length) return;
        const notice = this.reminderNotice;
        if (!notice) return;
        for (const r of due) r.notified = true;
        try { localStorage.setItem('nodecast.guideReminders', JSON.stringify(rows)); }
        catch { return; }
        notice.textContent = due.map(r => r.title + ' is on now · ' + r.channel).join(' | ');
        notice.hidden = false;
    }

    initProgrammePanel() {
        const panel = document.createElement('section');
        panel.className = 'epg-programme-panel';
        panel.innerHTML = '<div class="epg-programme-copy"><h2 id="epg-selected-title">TV Guide</h2><div class="epg-programme-meta"><p id="epg-selected-time"></p><span id="epg-selected-sports" hidden>Sports channel</span><progress id="epg-selected-progress" max="100" value="0" aria-label="Programme progress" hidden></progress><p role="status" id="epg-selected-status"></p></div><p id="epg-selected-description">Select a programme for details</p><div id="epg-version-actions"></div></div>';
        panel.hidden = true;
        (this.container.closest('.epg-guide-body') || this.container).before(panel);
        this.programmePanel = panel;
        const notice = document.createElement('p');
        notice.setAttribute('role', 'status');
        notice.hidden = true;
        (this.container.closest('.epg-guide-body') || this.container).before(notice);
        this.reminderNotice = notice;
        setInterval(() => this.checkReminders(), 15000);
        this.checkReminders();
    }
    selectEmptyChannel(row) {
        const channel = this.filteredChannels[Number(row.dataset.index)]?.sourceChannel;
        const panel = this.programmePanel;
        if (!panel || !channel) return;
        this.selection = {id:String(channel.id),sourceId:String(channel.sourceId),time:this.startTime.getTime()};
        this.container.querySelectorAll('[aria-selected="true"]').forEach(el=>el.removeAttribute('aria-selected'));
        panel.hidden=false;
        panel.querySelector('#epg-selected-title').textContent=channel.name || 'Channel';
        panel.querySelector('#epg-selected-time').textContent='';
        if (panel.querySelector('#epg-selected-sports')) panel.querySelector('#epg-selected-sports').hidden = !EpgGuide.isSportsGroup(channel.groupTitle);
        panel.querySelector('#epg-selected-status').textContent='No programme information in this window';
        panel.querySelector('#epg-selected-description').textContent='';
        panel.querySelector('#epg-selected-progress').hidden=true;
        panel.querySelector('#epg-version-actions').replaceChildren();
        this.settingsChannel=channel;
    }

    selectProgramme(prog, row) {
        const panel = this.programmePanel;
        if (!panel) return;
        const channel = this.filteredChannels[Number(row.dataset.index)]?.sourceChannel;
        if (!channel) return;
        panel.hidden = false;
        this.settingsChannel=channel;
        const data = prog.dataset;
        const start = Date.parse(data.start), stop = Date.parse(data.stop);
        const now = Date.now();
        const anchor = this.focusTime(prog);
        this.selection = {id:String(channel.id),sourceId:String(channel.sourceId),time:anchor};
        this.container.querySelectorAll('[aria-selected="true"]').forEach(el=>el.removeAttribute('aria-selected'));
        prog.setAttribute('aria-selected','true');
        panel.querySelector('#epg-selected-title').textContent = data.title || 'Unknown';
        panel.querySelector('#epg-selected-time').textContent = channel.name+' · '+new Date(start).toLocaleTimeString([], {hour:'numeric',minute:'2-digit'})+' – '+new Date(stop).toLocaleTimeString([], {hour:'numeric',minute:'2-digit'});
        panel.querySelector('#epg-selected-description').textContent = data.description || 'No description available';
        if (panel.querySelector('#epg-selected-sports')) panel.querySelector('#epg-selected-sports').hidden = !EpgGuide.isSportsGroup(channel.groupTitle);
        const status = panel.querySelector('#epg-selected-status');
        const replay=this.canReplay(channel,start,stop,now);
        status.textContent = stop <= now ? (replay ? (this.archiveCapability(channel).kind==='advertised'?'Catch-up available':'Catch-up may be available — provider verification required') : 'Past programme — archive unavailable or expired') : start > now ? 'Upcoming programme' : 'On now';
        const progress = panel.querySelector('#epg-selected-progress');
        const airing = Number.isFinite(start) && Number.isFinite(stop) && start <= now && now < stop;
        progress.hidden = !airing;
        if (airing) {
            progress.value = 100 * (now - start) / (stop - start);
            status.textContent = 'On now · ' + Math.ceil((stop - now) / 60000) + ' min remaining';
        }
        panel.querySelector('#epg-version-actions').replaceChildren();
        if (airing) {
            const watch=document.createElement('button'); watch.id='epg-watch-now'; watch.type='button'; watch.className='btn btn-primary'; watch.textContent='Watch';
            watch.onclick=()=>window.app?.pages?.guide?.activateChannel(channel);
            const record=document.createElement('button'); record.id='epg-record-now'; record.type='button'; record.className='btn btn-secondary'; record.textContent='Record';
            record.onclick=async()=>{record.disabled=true;try{status.textContent='Preparing shared DVR recording…';await window.app.pages.guide.recordProgramme(channel,start,stop,data.title);status.textContent='Recording started';}catch(err){status.textContent=err.message||'Unable to start recording';}finally{record.disabled=false;}};
            panel.querySelector('#epg-version-actions').append(watch,record);
        }
        const variants = this.filteredChannels[Number(row.dataset.index)]?.variants || [];
        if (variants.length > 1) {
            const select = document.createElement('select');
            select.id = 'epg-variant-select';
            select.setAttribute('aria-label', 'Other Versions');
            select.add(new Option('Other Versions', ''));
            variants.forEach((variant, index) => select.add(new Option(variant.name, String(index))));
            select.onchange = () => {
                if (select.value !== '' && airing) {
                    const variant = variants[Number(select.value)];
                    ChannelVariants.remember(variant);
                    window.app?.pages?.guide?.playPreview(variant);
                    this.render();
                }
                select.value = '';
            };
            select.disabled = !airing;
            panel.querySelector('#epg-version-actions').append(select);
        }
        panel.querySelector('#epg-reminder')?.remove();
        if (Number.isFinite(start) && Number.isFinite(stop) && start > now && stop > start) {
            const reminder = document.createElement('button');
            reminder.id = 'epg-reminder'; reminder.className = 'btn btn-ghost';
            const update = active => { reminder.textContent = active ? 'Cancel reminder' : 'Remind me'; reminder.setAttribute('aria-pressed', String(active)); };
            update(this.readReminders().some(r => r.key === this.reminderKey(channel, start)));
            reminder.onclick = () => { const active = this.toggleReminder(channel, start, stop, data.title); if (active === null) status.textContent = 'Reminder could not be saved'; else update(active); };
            panel.querySelector('#epg-version-actions').append(reminder);
        }
        panel.querySelector('#epg-replay')?.remove();
        if(replay){const watch=document.createElement('button');watch.id='epg-replay';watch.className='btn btn-primary';watch.textContent='Play Catch-up';watch.onclick=()=>{this.playArchive(channel,start,stop,data.title)?.catch(()=>{status.textContent='Replay unavailable from provider';});};panel.querySelector('#epg-version-actions').append(watch);}
    }

    openGuideSettings() {
        const dlg=document.createElement('dialog');dlg.className='guide-settings-dialog';
        const heading=document.createElement('h2');heading.textContent='TV Guide Settings';
        const label=document.createElement('label');const check=document.createElement('input');check.type='checkbox';check.checked=this.showChannelNumbers!==false;label.append(check,' Show channel numbers');
        check.onchange=()=>{this.showChannelNumbers=check.checked;this.guidePage.dataset.channelNumbers=String(check.checked);this.saveGuidePreference('nodecast.guideChannelNumbers',String(check.checked));};
        const channel=this.settingsChannel;const group=document.createElement('h3');group.textContent='Channel options';
        const note=document.createElement('p');note.textContent=channel?.name||'Select a channel or programme to configure channel options.';
        const button=(title,action)=>{const b=document.createElement('button');b.type='button';b.className='btn btn-secondary';b.textContent=title;b.disabled=!channel;b.onclick=()=>{dlg.close();action();};return b;};
        const close=document.createElement('button');close.type='button';close.className='btn btn-primary';close.textContent='Close';close.onclick=()=>dlg.close();
        dlg.append(heading,label,group,note,button('Catch-up Settings',()=>this.configureArchive(channel)),button('Manage Grouping',()=>ChannelVariants.manage(channel,(this.allMatchedChannels||[]).map(row=>row.sourceChannel),()=>this.render())),close);
        dlg.addEventListener('close',()=>dlg.remove(),{once:true});document.body.append(dlg);dlg.showModal();
    }

    showProgramDetails(data) {
        const modal = document.getElementById('modal');
        const title = document.getElementById('modal-title');
        const body = document.getElementById('modal-body');
        const footer = document.getElementById('modal-footer');

        title.textContent = data.title || 'Program Details';

        const start = new Date(data.start);
        const stop = new Date(data.stop);

        body.innerHTML = `
      <p><strong>Time:</strong> ${start.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} - ${stop.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</p>
      <p><strong>Description:</strong></p>
      <p>${escapeHtml(data.description || 'No description available')}</p>
    `;

        footer.innerHTML = '<button class="btn btn-secondary" id="modal-close">Close</button>';

        modal.classList.add('active');
        document.getElementById('modal-close').onclick = () => modal.classList.remove('active');
        modal.querySelector('.modal-close').onclick = () => modal.classList.remove('active');
    }

    /**
     * Play channel from EPG
     */
    async playChannel(channelId, sourceId) {
        if (window.app?.channelList) {
            const availableChannels = window.app.channelList.guideChannels
                || window.app.channelList.channels;
            const channel = availableChannels.find(c =>
                String(c.id) === String(channelId) && String(c.sourceId) === String(sourceId)
            );
            if (channel) {
                // Guide records need not be present in the bounded sidebar.
                // Navigate first so catalogue loading does not wait for playback.
                window.app.navigateTo('live',false,{guidePlayback:true});
                try {
                    await window.app.channelList.playChannelRecord(channel);
                } catch (err) {
                    console.error('[TV Guide] Error starting channel:', err);
                }
            }
        }
    }
}

// Export
window.EpgGuide = EpgGuide;

