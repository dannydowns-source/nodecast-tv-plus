/**
 * Home Dashboard Page
 * Features "Continue Watching" and "Recently Added" content
 */
class HomePage {
    constructor(app) {
        this.app = app;
        this.container = null; // Will be set in renderLayout
        this.generation=0;
        this.favoriteChannelsByKey = new Map();
        this.scrollCleanup=[];
    }

    async init() {
        // Initialization if needed
    }

    async show() {
        this.renderLayout();
        await this.loadDashboardData(this.generation);
    }

    hide() {
        this.generation++;
        this.disposeScrollArrows();
        if(this.container)this.container.innerHTML='';
        this.favoriteChannelsByKey.clear();
    }

    renderLayout() {
        const pageHome = document.getElementById('page-home');
        if (!pageHome) return;

        this.disposeScrollArrows();
        this.generation++;
        const rows=[
            ['continue','Continue Watching','continue-watching-list','Loading history…','continue-watching-section'],
            ['favorites','Favourite channels','favorite-channels-list','Loading favourites…','favorite-channels-section'],
            ['recommendedMovies','Recommended Movies','recommended-movies-list','Finding recommendations…'],
            ['recommendedSeries','Recommended Series','recommended-series-list','Finding recommendations…'],
            ['recentMovies','Recently Added Movies','recent-movies-list','Loading recently added…'],
            ['recentSeries','Recently Added Series','recent-series-list','Loading recently added…']
        ];
        pageHome.innerHTML = `
            <div class="dashboard-content" id="home-content">
                <div class="home-toolbar" hidden><button type="button" class="btn btn-secondary" id="customize-home">Customize Home</button></div>
                ${rows.map(row=>this.renderSection(...row)).join('')}
            </div>
        `;
        this.container = document.getElementById('home-content');

        NodeCastWorkspace.applyHome(this.container,this.app.workspace?.read());
        const visibility=this.app.navigationSettings?.visibleTabs||{};
        for(const [id,tab] of [['favorites','live'],['recommendedMovies','movies'],['recentMovies','movies'],['recommendedSeries','series'],['recentSeries','series']]){
            if(visibility[tab]===false){const section=this.container.querySelector('[data-home-section="'+id+'"]');if(section)section.hidden=true;}
        }
        // Customization must remain available even when Continue Watching
        // is hidden or moved in the personalized home layout.
        const preferred=this.container.querySelector('[data-home-section="continue"]:not([hidden])')||
            this.container.querySelector('[data-home-section]:not([hidden])');
        const toolbar=this.container.querySelector('.home-toolbar');
        const customize=this.container.querySelector('#customize-home');
        if(preferred)preferred.querySelector('.home-section-actions').append(customize);
        else toolbar.hidden=false;
        if(!this.container.querySelector('[data-home-section]:not([hidden])')){const message=document.createElement('p');message.className='hint';message.textContent='Choose a home section linked to a visible navigation page.';this.container.append(message);}
        this.container.querySelector('#customize-home').onclick=()=>{
            this.app.navigateTo('settings');this.app.pages.settings?.switchTab('preferences');
            const target=document.getElementById('workspace-startup');target?.focus({preventScroll:true});target?.scrollIntoView({block:'nearest'});
        };
        // Attach scroll arrow handlers
        this.initScrollArrows();
    }

    renderSection(key,title,listId,loading,sectionId=''){
        // All values are fixed, trusted layout descriptors above.
        return `<section class="dashboard-section" ${sectionId?'id="'+sectionId+'"':''} data-home-section="${key}" aria-labelledby="${listId}-heading">
            <div class="section-header home-section-header">
                <h2 id="${listId}-heading">${title}</h2>
                <div class="home-section-actions">
                    <button type="button" class="scroll-arrow scroll-left" aria-controls="${listId}" aria-label="Scroll ${title} left" aria-disabled="true">
                        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M15.41 7.41L14 6l-6 6 6 6 1.41-1.41L10.83 12z"/></svg>
                    </button>
                    <button type="button" class="scroll-arrow scroll-right" aria-controls="${listId}" aria-label="Scroll ${title} right" aria-disabled="true">
                        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z"/></svg>
                    </button>
                </div>
            </div>
            <div class="scroll-wrapper"><div class="horizontal-scroll" id="${listId}"><p class="hint">${loading}</p></div></div>
        </section>`;
    }

    disposeScrollArrows(){
        for(const dispose of this.scrollCleanup||[])dispose();
        this.scrollCleanup=[];
    }

    initScrollArrows() {
        this.container.querySelectorAll('[data-home-section]').forEach(section => {
            const list=section.querySelector('.horizontal-scroll');
            const left=section.querySelector('.scroll-left'),right=section.querySelector('.scroll-right');
            if(!list||!left||!right)return;
            const max=()=>Math.max(0,list.scrollWidth-list.clientWidth);
            const sync=()=>{
                const unavailable=section.hidden||list.clientWidth===0;
                left.setAttribute('aria-disabled',String(unavailable||list.scrollLeft<=2));
                right.setAttribute('aria-disabled',String(unavailable||list.scrollLeft>=max()-2));
            };
            const move=direction=>{
                if((direction<0?left:right).getAttribute('aria-disabled')==='true')return;
                const target=Math.max(0,Math.min(max(),list.scrollLeft+direction*Math.max(100,list.clientWidth*.85)));
                const reduced=window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
                list.scrollTo({left:target,behavior:reduced?'auto':'smooth'});
            };
            const previous=()=>move(-1),next=()=>move(1);
            left.addEventListener('click',previous);right.addEventListener('click',next);
            list.addEventListener('scroll',sync,{passive:true});
            // Native touch, trackpad and horizontal wheel scrolling remain
            // available. Shift + a vertical mouse wheel also scrolls the row.
            const wheel=event=>{
                if(!event.shiftKey||event.deltaX||!event.deltaY||max()<=0)return;
                const delta=event.deltaY*(event.deltaMode===1?16:event.deltaMode===2?list.clientWidth:1);
                const target=Math.max(0,Math.min(max(),list.scrollLeft+delta));
                if(Math.abs(target-list.scrollLeft)>0){event.preventDefault();list.scrollLeft=target;}
            };
            list.addEventListener('wheel',wheel,{passive:false});
            const resize=typeof ResizeObserver==='function'?new ResizeObserver(sync):null;
            resize?.observe(list);
            const mutation=typeof MutationObserver==='function'?new MutationObserver(sync):null;
            mutation?.observe(list,{childList:true,subtree:true});
            section._updateArrows=sync;
            this.scrollCleanup.push(()=>{
                resize?.disconnect();mutation?.disconnect();
                left.removeEventListener('click',previous);right.removeEventListener('click',next);
                list.removeEventListener('scroll',sync);list.removeEventListener('wheel',wheel);
                delete section._updateArrows;
            });
            sync();
        });
    }

    updateScrollArrows() {
        this.container?.querySelectorAll('[data-home-section]').forEach(section=>section._updateArrows?.());
    }


    sectionVisible(id){
        return !!this.container?.querySelector('[data-home-section="'+id+'"]:not([hidden])');
    }

    activeGeneration(generation,list){
        return generation===this.generation&&this.app.currentPage==='home'&&(!list||list.isConnected);
    }

    async loadDashboardData(generation=this.generation) {
        const tasks=[];
        if(this.sectionVisible('continue'))tasks.push((async()=>{
            try{
                const history=await API.request('GET','/history?limit=100');
                if(!this.activeGeneration(generation))return;
                if(Array.isArray(history))this.renderHistory(history.filter(x=>['movie','episode','series'].includes(x.item_type||x.type)&&Number(x.progress)>0&&Number(x.duration)>0&&Number(x.progress)/Number(x.duration)<0.9&&!x.data?.manualWatched));
            }catch{if(this.activeGeneration(generation)){const list=document.getElementById('continue-watching-list');if(list)list.textContent='Watch history unavailable';}}
        })());
        if(this.sectionVisible('favorites'))tasks.push(this.renderFavoriteChannels(generation));
        if(this.sectionVisible('recommendedMovies')||this.sectionVisible('recommendedSeries'))tasks.push(this.renderRecommendations(null,generation));
        if(this.sectionVisible('recentMovies'))tasks.push(this.renderRecentMovies(generation));
        if(this.sectionVisible('recentSeries'))tasks.push(this.renderRecentSeries(generation));
        await Promise.allSettled(tasks);
        if(this.activeGeneration(generation))this.updateScrollArrows();
    }

    async renderFavoriteChannels(generation=this.generation) {
        const list = document.getElementById('favorite-channels-list');
        const section = document.getElementById('favorite-channels-section');
        if (!list || !section) return;

        try {
            // Fetch only the resolved channel records needed by this dashboard row.
            const channels = await window.API.favorites.getChannels();
            if(!this.activeGeneration(generation,list))return;

            if (!channels || channels.length === 0) {
                list.innerHTML = '<div class="empty-state hint">Add channels to favorites from Live TV</div>';
                return;
            }

            this.favoriteChannelsByKey = new Map(
                channels.map(channel => [this.favoriteChannelKey(channel.id, channel.sourceId), channel])
            );

            // Render channel tiles
            list.innerHTML = channels.map(ch => this.createChannelTile(ch)).join('');

            // Attach click handlers
            list.querySelectorAll('.channel-tile').forEach(tile => {
                VodBrowse.focusableCard(tile,()=>tile.click());
                tile.addEventListener('click', () => {
                    const channelId = tile.dataset.channelId;
                    const sourceId = tile.dataset.sourceId;
                    const channel = this.favoriteChannelsByKey.get(
                        this.favoriteChannelKey(channelId, sourceId)
                    );
                    if (channel) this.playChannel(channel);
                });
            });

            // Update scroll arrows after content renders
            this.updateScrollArrows();

        } catch (err) {
            console.error('[Dashboard] Error loading favorite channels:', err);
            if(this.activeGeneration(generation,list))list.innerHTML = '<div class="empty-state hint">Error loading favorites</div>';
        }
    }

    createChannelTile(channel) {
        const logo = channel.tvgLogo || 'img/placeholder.png';
        const logoUrl = NodeCastUrl.image(logo);
        const name = channel.name || 'Unknown';

        return `
            <div class="channel-tile" data-channel-id="${escapeHtml(channel.id)}" data-source-id="${escapeHtml(channel.sourceId)}">
                <div class="tile-logo">
                    <img src="${escapeHtml(logoUrl)}" alt="${escapeHtml(name)}" loading="lazy" onerror="this.onerror=null;this.src='img/placeholder.png'">
                </div>
                <div class="tile-name" title="${escapeHtml(name)}">${escapeHtml(name)}</div>
            </div>
        `;
    }

    favoriteChannelKey(channelId, sourceId) {
        return `${sourceId}:${channelId}`;
    }

    playChannel(channel) {
        // Navigate to Live TV and select the channel
        if(this.app.navigationSettings?.visibleTabs?.live===false)return;
        this.app.navigateTo('live');

        // Playback can begin from the targeted dashboard record while Live TV
        // loads its broader catalogue independently in the background.
        this.app.channelList?.playChannelRecord(channel)?.catch(err => {
            console.error('[Dashboard] Error starting favorite channel:', err);
        });
    }

    renderHistory(items) {
        const list = document.getElementById('continue-watching-list');
        const section = document.getElementById('continue-watching-section');

        if (!list || !section) return;

        if (items.length === 0) {
            section.classList.remove('hidden');
            list.innerHTML='<p class="hint">Your unfinished movies and episodes will appear here.</p>';
            return;
        }

        section.classList.remove('hidden');
        list.innerHTML = items.map((item, index) => this.createCard(item, index)).join('');

        // Attach click listeners
        list.querySelectorAll('.dashboard-card').forEach(card => {
            VodBrowse.focusableCard(card,()=>card.click());
            card.addEventListener('click', () => {
                // A movie and an episode, or items from different sources, can
                // share a provider ID, so resume the exact history record.
                const item = items[Number(card.dataset.historyIndex)];
                if (item) {
                    const type = item.item_type || item.type;

                    // IF it's a series, checking details is better than blind resume
                    // BUT for "Continue Watching", we ideally want to resume

                    // Prioritize playing directly for resume tiles
                    this.playItem(item, true); // true for resume
                }
            });
        });

        // Update scroll arrows after content renders
        this.updateScrollArrows();
    }

    navigateToSeries(item) {
        if (!this.app.pages.series) return;

        // Prepare the series object as expected by SeriesPage.showSeriesDetails
        const series = {
            series_id: item.item_id,
            sourceId: item.source_id,
            name: item.name || (item.data ? item.data.title : 'Series'),
            cover: item.stream_icon || (item.data ? item.data.poster : null),
            plot: item.data ? item.data.description : '',
            year: item.data ? item.data.year : ''
        };

        // Switch page
        this.app.navigateTo('series');

        // Show details (delay slightly to ensure page is visible)
        setTimeout(() => {
            if(this.app.currentPage==='series')this.app.pages.series.showSeriesDetails(series);
        }, 100);
    }

    async renderRecommendations(history,generation=this.generation){
        await Promise.all(['movie','series'].map(async type=>{
            if(!this.sectionVisible(type==='movie'?'recommendedMovies':'recommendedSeries'))return;
            const list=document.getElementById(type==='movie'?'recommended-movies-list':'recommended-series-list');if(!list)return;
            list.textContent='Finding recommendations…';
            try{const candidates=await API.request('POST','/history/recommendations',{type});
                if(!this.activeGeneration(generation,list))return;
                list.innerHTML=candidates.map(r=>this.createRecentCard(r)).join('')||'<div class="hint">No suggestions yet</div>';
                list.querySelectorAll('.dashboard-card').forEach((card,i)=>{const reason=document.createElement('div');reason.className='recommendation-reason';reason.textContent=candidates[i].recommendationReason||'';card.append(reason);VodBrowse.focusableCard(card,()=>card.click());card.onclick=()=>type==='movie'?this.playItem(candidates[i]):this.navigateToSeries(candidates[i]);});
            }catch{if(this.activeGeneration(generation,list))list.textContent='Recommendations unavailable';}
        }));
    }

    async renderRecentMovies(generation=this.generation) {
        const list = document.getElementById('recent-movies-list');
        if (!list) return;

        try {
            const movies = await window.API.request('GET', '/channels/recent?type=movie&limit=12');
            if(!this.activeGeneration(generation,list))return;
            if (!movies || movies.length === 0) {
                list.innerHTML = '<div class="empty-state hint">No recently added movies found</div>';
                return;
            }

            list.innerHTML = movies.map(item => this.createRecentCard(item)).join('');

            // Attach listeners
            list.querySelectorAll('.dashboard-card').forEach((card,index) => {
                VodBrowse.focusableCard(card,()=>card.click());
                card.addEventListener('click', () => {
                    const item=movies[index];
                    if(item)this.playItem(item);
                });
            });

            // Update scroll arrows after content renders
            this.updateScrollArrows();
        } catch (err) {
            if(this.activeGeneration(generation,list))list.textContent='Recently added movies unavailable';
        }
    }

    async renderRecentSeries(generation=this.generation) {
        const list = document.getElementById('recent-series-list');
        if (!list) return;

        try {
            const series = await window.API.request('GET', '/channels/recent?type=series&limit=12');
            if(!this.activeGeneration(generation,list))return;
            if (!series || series.length === 0) {
                list.innerHTML = '<div class="empty-state hint">No recently added series found</div>';
                return;
            }

            list.innerHTML = series.map(item => this.createRecentCard(item)).join('');

            // Attach listeners
            list.querySelectorAll('.dashboard-card').forEach((card,index) => {
                VodBrowse.focusableCard(card,()=>card.click());
                card.addEventListener('click', () => {
                    const item=series[index];
                    if(item)this.navigateToSeries(item);
                });
            });

            // Update scroll arrows after content renders
            this.updateScrollArrows();
        } catch (err) {
            if(this.activeGeneration(generation,list))list.textContent='Recently added series unavailable';
        }
    }

    createCard(item, index) {
        const { data = {}, progress, duration, item_id } = item;
        const type = item.item_type || item.type;
        const percent = Math.min(100, Math.round((progress / duration) * 100));

        // Proxy the poster if it's an external URL
        const poster = data.poster || 'img/poster-placeholder.jpg';
        const posterUrl = NodeCastUrl.image(poster, 'img/poster-placeholder.jpg');

        return `
            <div class="dashboard-card" data-id="${escapeHtml(item_id)}" data-type="${escapeHtml(type)}" data-history-index="${escapeHtml(index)}">
                <div class="card-image">
                    <img src="${escapeHtml(posterUrl)}" alt="${escapeHtml(data.title || item.name)}" loading="lazy" onerror="this.onerror=null;this.src='img/poster-placeholder.jpg'">
                    <div class="progress-bar-container">
                        <div class="progress-bar" style="width: ${Number.isFinite(percent) ? percent : 0}%"></div>
                    </div>
                    <div class="play-icon-overlay">
                        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                    </div>
                </div>
                <div class="card-info">
                    <div class="card-title" title="${escapeHtml(item.name || data.title)}">${escapeHtml(item.name || data.title || 'Unknown Title')}</div>
                    <div class="card-subtitle">${escapeHtml(data.subtitle || (type === 'movie' ? 'Movie' : 'Series'))}</div>
                </div>
            </div>
        `;
    }

    createRecentCard(item) {
        const { data = {}, item_id } = item;
        const type = item.type || item.item_type;
        const poster = item.stream_icon || data.poster || 'img/poster-placeholder.jpg';
        const posterUrl = NodeCastUrl.image(poster, 'img/poster-placeholder.jpg');

        return `
            <div class="dashboard-card" data-id="${escapeHtml(item_id)}" data-type="${escapeHtml(type)}">
                <div class="card-image">
                    <img src="${escapeHtml(posterUrl)}" alt="${escapeHtml(item.name)}" loading="lazy" onerror="this.onerror=null;this.src='img/poster-placeholder.jpg'">
                    <div class="play-icon-overlay">
                        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                    </div>
                </div>
                <div class="card-info">
                    <div class="card-title" title="${escapeHtml(item.name || (data && data.title))}">${escapeHtml(item.name || (data && data.title) || 'Unknown Title')}</div>
                    <div class="card-subtitle">${escapeHtml((data && data.subtitle) || (type === 'movie' ? 'Movie' : 'Series'))}</div>
                </div>
            </div>
        `;
    }

    async playItem(item, isResume = false) {
        if (!this.app.pages.watch) return;

        try {
            const type = item.item_type || item.type;
            const streamType = type === 'movie' ? 'movie' : 'series';
            const sourceId = item.source_id || (item.data && item.data.sourceId);
            const streamId = item.item_id;
            const container = item.container_extension || (item.data && item.data.containerExtension) || 'mp4';

            const result = await window.API.request('GET', `/proxy/xtream/${sourceId}/stream/${streamId}/${streamType}?container=${container}`);

            if (result && result.url) {
                const content = {
                    id: item.item_id,
                    type: type,
                    title: item.name || item.data.title,
                    subtitle: item.data.subtitle || (type === 'movie' ? 'Movie' : 'Series'),
                    poster: item.stream_icon || item.data.poster,
                    sourceId: sourceId,
                    resumeTime: isResume ? item.progress : 0,
                    containerExtension: container,
                    duration: item.duration ?? item.data?.duration_secs ?? item.data?.duration
                };

                // For episodes, try to restore series data for next episode functionality
                if (type === 'episode' && item.data) {
                    content.seriesId = item.data.seriesId || null;
                    content.currentSeason = item.data.currentSeason || null;
                    content.currentEpisode = item.data.currentEpisode || null;

                    // Fetch seriesInfo if we have a seriesId
                    if (content.seriesId && sourceId) {
                        try {
                            const seriesInfo = await window.API.request('GET', `/proxy/xtream/${sourceId}/series_info?series_id=${content.seriesId}`);
                            if (seriesInfo) {
                                content.seriesInfo = seriesInfo;
                            }
                        } catch (e) {
                            console.warn('[Dashboard] Could not fetch seriesInfo for next episode:', e);
                        }
                    }
                }

                // Switch to watch page
                this.app.navigateTo('watch');

                this.app.pages.watch.play(content, result.url);
            }
        } catch (err) {
            console.error('[Dashboard] Playback failed:', err);
        }
    }
}

window.HomePage = HomePage;

