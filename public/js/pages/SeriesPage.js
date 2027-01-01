/**
 * Series Page Controller
 * Handles TV series browsing and playback
 */

class SeriesPage {
    constructor(app) {
        this.app = app;
        this.container = document.getElementById('series-grid');
        this.sourceSelect = document.getElementById('series-source-select');
        this.categorySelect = document.getElementById('series-category-select');
        this.searchInput = document.getElementById('series-search');
        this.detailsPanel = document.getElementById('series-details');
        this.seasonsContainer = document.getElementById('series-seasons');
        this.detailsPoster = document.getElementById('series-poster');
        this.detailsTitle = document.getElementById('series-title');
        this.detailsPlot = document.getElementById('series-plot');

        this.seriesList = [];
        this.categories = [];
        this.sources = [];
        this.currentBatch = 0;
        this.batchSize = 24;
        this.filteredSeries = [];
        this.isLoading = false;
        this.loadError = null;
        this.observer = null;
        this.hiddenCategoryIds = new Set();
        this.categoriesLoadId = 0;
        this.currentSeries = null;
        this.favoriteIds = new Set(); // Track favorite series IDs
        this.showFavoritesOnly = false;

        this.categoryPreferences = new CategoryPreferences('series');
        this.init();
    }

    init() {
        VodBrowse.mount('series',this.container,this.searchInput?.closest('.series-controls'));
        document.getElementById('series-manage-categories')?.addEventListener('click', async () => {
            await this.loadCategories();
            this.categoryPreferences.open(this.manageableCategories || [], this.sources, async () => {
                await this.loadCategories();
                await this.loadSeries();
            });
        });
        // Source change handler
        this.sourceSelect?.addEventListener('change', async () => {
            const change=this.sourceChangeId=(this.sourceChangeId||0)+1;
            this.categorySelect.value='';
            this.categorySelect.disabled=true;
            this.seriesLoadId=(this.seriesLoadId||0)+1;
            this.isLoading=true;
            this.container.innerHTML='<div class="loading"><div class="loading-spinner"></div></div>';
            await this.loadCategories();
            if(change===this.sourceChangeId){this.categorySelect.disabled=false;await this.loadSeries();}
        });

        // Category change handler
        this.categorySelect?.addEventListener('change', () => {
            this.loadSeries();
        });

        // Search with debounce
        let searchTimeout;
        this.searchInput?.addEventListener('input', () => {
            clearTimeout(searchTimeout);
            searchTimeout = setTimeout(() => this.filterAndRender(), 300);
        });

        // Back button
        document.querySelector('.series-back-btn')?.addEventListener('click', () => {
            this.hideDetails();
        });

        // Set up IntersectionObserver for lazy loading
        this.observer = new IntersectionObserver((entries) => {
            if (entries[0].isIntersecting && !this.isLoading) {
                this.renderNextBatch();
            }
        }, { rootMargin: '200px' });

        // Favorites filter toggle
        const favBtn = document.getElementById('series-favorites-btn');
        favBtn?.addEventListener('click', () => {
            this.showFavoritesOnly = !this.showFavoritesOnly;
            favBtn.classList.toggle('active', this.showFavoritesOnly);
            this.filterAndRender();
        });
    }

    async show() {
        // Hide details panel when showing page
        this.hideDetails();

        // Load sources if not loaded
        // Load sources if not loaded
        if (this.sources.length === 0) {
            await this.loadSources();
        }

        // Load favorites
        await this.loadFavorites();

        // Load series if empty
        if (this.seriesList.length === 0) {
            await this.loadCategories();
            await this.loadSeries();
        } else {this.filterAndRender();}
    }

    hide() {
        // Page is hidden
    }

    async loadFavorites() {
        try {
            const favs = await API.favorites.getAll(null, 'series');
            this.favoriteIds = new Set(favs.map(f => `${f.source_id}:${f.item_id}`));
        } catch (err) {
            console.error('Error loading favorites:', err);
        }
    }

    async loadSources() {
        try {
            const allSources = await API.sources.getAll();
            this.sources = allSources.filter(s => s.type === 'xtream' && s.enabled && API.sources.isVisibleIn(s, 'series'));

            this.sourceSelect.innerHTML = '<option value="">All Sources</option>';
            this.sources.forEach(s => {
                const option = document.createElement('option');
                option.value = s.id;
                option.textContent = s.name;
                this.sourceSelect.appendChild(option);
            });
        } catch (err) {
            console.error('Error loading sources:', err);
        }
    }

    async loadCategories() {
        const loadId=++this.categoriesLoadId;
        try {
            const categories=[];
            const hiddenCategoryIds=new Set();

            const sourceId = this.sourceSelect.value;
            const sourcesToLoad = sourceId
                ? this.sources.filter(s => s.id === parseInt(sourceId))
                : this.sources;

            // Fetch hidden items for each source
            for (const source of sourcesToLoad) {
                try {
                    const hiddenItems = await API.channels.getHidden(source.id);
                    hiddenItems.forEach(h => {
                        if (h.item_type === 'series_category') {
                            hiddenCategoryIds.add(`${source.id}:${h.item_id}`);
                        }
                    });
                } catch (err) {
                    console.warn(`Failed to load hidden items from source ${source.id}`);
                }
            }

            for (const source of sourcesToLoad) {
                try {
                    const cats = await API.proxy.xtream.seriesCategories(source.id);
                    if (cats && Array.isArray(cats)) {
                        cats.forEach(c => {
                            // Skip hidden categories
                            if (!hiddenCategoryIds.has(`${source.id}:${c.category_id}`)) {
                                categories.push({ ...c, sourceId: source.id });
                            }
                        });
                    }
                } catch (err) {
                    console.warn(`Failed to load series categories from source ${source.id}:`, err.message);
                }
            }

            if(loadId!==this.categoriesLoadId)return;
            this.hiddenCategoryIds=hiddenCategoryIds;
            this.manageableCategories=categories;
            this.categories=this.categoryPreferences.apply(categories,hiddenCategoryIds);
            this.categorySelect.innerHTML='<option value="">All Categories</option>';
            // Populate dropdown
            this.categories.forEach(c => {
                const option = document.createElement('option');
                option.value = `${c.sourceId}:${c.category_id}`;
                option.textContent = c.category_name;
                this.categorySelect.appendChild(option);
            });
        } catch (err) {
            console.error('Error loading categories:', err);
        }
    }

    async loadSeries() {
        const loadId=this.seriesLoadId=(this.seriesLoadId||0)+1;
        this.isLoading = true;
        this.loadError = null;
        this.container.innerHTML = '<div class="loading"><div class="loading-spinner"></div></div>';

        try {
            const loadedSeries = [];

            const sourceId = this.sourceSelect.value;
            const categoryValue = this.categorySelect.value;

            const sourcesToLoad = VodBrowse.sourceScope(this.sources,sourceId,categoryValue);

            for (const source of sourcesToLoad) {
                try {
                    // Parse category if selected
                    let catId = null;
                    if (categoryValue) {
                        const [catSourceId, categoryId] = categoryValue.split(':');
                        if (parseInt(catSourceId) === source.id) {
                            catId = categoryId;
                        } else if (sourceId) {
                            continue;
                        }
                    }

                    const series = await API.proxy.xtream.series(source.id, catId);
                    console.log(`[Series] Source ${source.id}, Category ${catId || 'ALL'}: Got ${series?.length || 0} series`);
                    if (series && Array.isArray(series)) {
                        series.forEach(s => {
                            // Skip series from hidden categories
                            if (this.hiddenCategoryIds.has(`${source.id}:${s.category_id}`)) {
                                return;
                            }
                            loadedSeries.push({
                                ...s,
                                sourceId: source.id,
                                id: `${source.id}:${s.series_id}`
                            });
                        });
                    }
                } catch (err) {
                    console.warn(`Failed to load series from source ${source.id}:`, err.message);
                }
            }

            if(this.seriesLoadId!==loadId)return;
            this.seriesList=loadedSeries;
            console.log(`[Series] Total loaded: ${this.seriesList.length} series`);
            this.isLoading = false;
            this.filterAndRender();
        } catch (err) {
            if(this.seriesLoadId!==loadId)return;
            console.error('Error loading series:', err);
            this.loadError = 'Error loading series';
            this.container.innerHTML = '<div class="empty-state"><p>Error loading series</p></div>';
        } finally {
            if(this.seriesLoadId===loadId)this.isLoading = false;
        }
    }

    filterAndRender() {
        this.observer?.disconnect();
        if (this.isLoading) {
            this.container.innerHTML = '<div class="loading"><div class="loading-spinner"></div></div>';
            return;
        }
        if (this.loadError) {
            this.container.innerHTML = `<div class="empty-state"><p>${escapeHtml(this.loadError)}</p></div>`;
            return;
        }

        VodVariants.controls(this.searchInput?.closest('.series-controls')?.querySelector('.vod-group-host'),'series',()=>this.filterAndRender());
        const searchTerm = this.searchInput?.value?.toLowerCase() || '';

        this.filteredSeries=VodVariants.group(this.seriesList,'series').filter(item=>{
            if(this.showFavoritesOnly&&!VodVariants.isFavorite(item,'series',this.favoriteIds))return false;
            return !searchTerm||VodVariants.members(item).some(x=>x.name?.toLowerCase().includes(searchTerm));
        });
        console.log(`[Series] Displaying ${this.filteredSeries.length} of ${this.seriesList.length} series`);

        this.currentBatch = 0;
        this.container.innerHTML = '';

        if (this.filteredSeries.length === 0) {
            this.container.innerHTML = '<div class="empty-state"><p>No series found</p></div>';
            return;
        }

        // Create loader element
        const loader = document.createElement('div');
        loader.className = 'series-loader';
        loader.innerHTML = '<div class="loading-spinner"></div>';
        this.container.appendChild(loader);

        // Render initial batches
        for (let i = 0; i < 5; i++) {
            this.renderNextBatch();
        }

        // Start observing loader
        if (loader.style.display !== 'none') this.observer.observe(loader);
    }

    renderNextBatch() {
        const start = this.currentBatch * this.batchSize;
        const end = start + this.batchSize;
        const batch = this.filteredSeries.slice(start, end);

        if (batch.length === 0) {
            const loader = this.container.querySelector('.series-loader');
            if (loader) { loader.style.display = 'none'; this.observer?.unobserve(loader); }
            return;
        }

        const fragment = document.createDocumentFragment();

        batch.forEach(series => {
            const card = document.createElement('div');
            card.className = 'series-card';
            card.tabIndex = 0;
            card.setAttribute('role','group');
            card.setAttribute('data-remote-card','');
            card.setAttribute('aria-label', String(series.name || 'Open details'));
            card.dataset.seriesId = series.series_id;
            card.dataset.sourceId = series.sourceId;

            const poster = NodeCastUrl.image(series.cover);
            const year = series.year || series.releaseDate?.substring(0, 4) || '';
            const rating = series.rating ? `${Icons.star} ${escapeHtml(series.rating)}` : '';

            const isFav = VodVariants.isFavorite(series,'series',this.favoriteIds);

            card.innerHTML = `
                <div class="series-poster">
                    <img src="${escapeHtml(poster)}" alt="${escapeHtml(series.name)}" 
                         onerror="this.onerror=null;this.src='img/placeholder.png'" loading="lazy">
                    <div class="series-play-overlay">
                        <span class="play-icon">${Icons.play}</span>
                    </div>
                    <button class="favorite-btn ${isFav ? 'active' : ''}" type="button" aria-label="${isFav ? 'Remove from Favorites' : 'Add to Favorites'}" aria-pressed="${isFav}" title="${isFav ? 'Remove from Favorites' : 'Add to Favorites'}">
                        <span class="fav-icon">${isFav ? Icons.favorite : Icons.favoriteOutline}</span>
                    </button>
                </div>
                <div class="series-card-info">
                    <div class="series-title" title="${escapeHtml(series.name)}">${escapeHtml(MovieMetadata.displayTitle(series.name))}</div>
                    <p class="vod-list-description">${escapeHtml(String(series.plot || series.description || '').slice(0,350))}</p>
                    <div class="series-meta">
                        ${year ? `<span>${escapeHtml(year)}</span>` : ''}
                        ${rating ? `<span>${rating}</span>` : ''}
                    </div>
                </div>
            `;

            if(VodVariants.read('series').enabled){const versions=document.createElement('button');versions.type='button';versions.className='btn btn-secondary vod-versions';versions.textContent='Other Versions'+(series.vodVariants?' ('+series.vodVariants.length+')':'');card.querySelector('.series-card-info').append(versions);}
            card.addEventListener('click', (e) => {
                if(e.target.closest('.vod-versions')){e.stopPropagation();VodVariants.choose(series,'series',this.seriesList,()=>this.filterAndRender(),x=>this.showSeriesDetails(x));return;}
                if (e.target.closest('.favorite-btn')) {
                    const btn = e.target.closest('.favorite-btn');
                    this.toggleFavorite(series, btn);
                    e.stopPropagation();
                } else {
                    this.showSeriesDetails(series);
                }
            });
            fragment.appendChild(card);
        });

        // Insert before loader
        const loader = this.container.querySelector('.series-loader');
        if (loader) {
            this.container.insertBefore(fragment, loader);
        } else {
            this.container.appendChild(fragment);
        }

        this.currentBatch++;

        // Hide loader if done
        if (end >= this.filteredSeries.length && loader) {
            loader.style.display = 'none';
            this.observer?.unobserve(loader);
        }
    }

    renderSeriesMetadata(series, response, extra) {
        const meta = MovieMetadata.merge(SeriesMetadata.series(series,response),extra);
        this.detailsTitle.textContent = meta.title;
        this.detailsPlot.textContent = meta.description || '';
        this.detailsPlot.hidden = !meta.description;
        MovieMetadata.setArtwork(this.detailsPoster,meta.poster,meta.posterFallback);
        this.detailsPanel.querySelector('.extended-series-metadata')?.remove();
        const panel = MovieMetadata.renderDetails(meta, {series:true}); panel.className = 'extended-series-metadata';
        this.detailsPlot.after(panel);
    }

    async showSeriesDetails(series) {
        if (!this.container || !this.detailsPanel || !this.seasonsContainer ||
            !this.detailsPoster || !this.detailsTitle || !this.detailsPlot) {
            console.error('[Series] Details panel is unavailable');
            return;
        }

        if(!series.vodVariants&&VodVariants.read('series').enabled){
            const grouped=VodVariants.group(this.seriesList,'series').find(x=>VodVariants.members(x).some(v=>VodVariants.key(v,'series')===VodVariants.key(series,'series')));
            if(grouped)series=VodVariants.select(grouped,series);
        }
        const activeCard=document.activeElement?.closest?.('.series-card');
        this.returnCard=activeCard?{source:activeCard.dataset.sourceId,id:activeCard.dataset.seriesId}:null;
        this.currentSeries = series;
        this.currentSeriesInfo = null;
        const summary=this.detailsPanel.querySelector('#series-progress-summary');if(summary)summary.textContent='';
        this.refreshResume=null;
        const request = this.seriesDetailsRequest = (this.seriesDetailsRequest || 0) + 1;

        // Show details panel
        this.container.classList.add('hidden');
        this.detailsPanel.classList.remove('hidden');
        this.detailsPanel.setAttribute('aria-hidden', 'false');
        this.detailsPanel.scrollTop = 0;
        this.detailsPanel.querySelector('.series-back-btn')?.focus({preventScroll:true});
        // Set header info
        this.renderSeriesMetadata(series);

        // Show loading
        this.seasonsContainer.innerHTML = '<div class="loading"><div class="loading-spinner"></div></div>';

        try {
            // Fetch series info (seasons/episodes)
            const [resolved,watchProgress]=await Promise.all([
                VodVariants.next(VodVariants.queue(series,'series'),async candidate=>{
                    const info=await API.proxy.xtream.seriesInfo(candidate.sourceId,candidate.series_id);
                    return info?.episodes&&Object.values(info.episodes).some(rows=>Array.isArray(rows)&&rows.length)?{url:true,info}:null;
                },()=>this.seriesDetailsRequest===request),WatchProgress.load()]);
            const info=resolved?.info;

            if (this.seriesDetailsRequest !== request || this.currentSeries !== series) return;
            if(resolved&&VodVariants.key(resolved.candidate,'series')!==VodVariants.key(series,'series')){
                series=VodVariants.select(series,resolved.candidate);this.currentSeries=series;
            }
            this.renderSeriesMetadata(series,info);
            if (!info || !info.episodes) {
                this.seasonsContainer.innerHTML = '<p class="hint">No episodes found</p>';
                return;
            }

            // Store series info for WatchPage
            this.currentSeriesInfo = info;
            this.watchProgress = watchProgress;

            // Render seasons and episodes
            let html = '';
            const seasons = Object.keys(info.episodes).sort((a, b) => parseInt(a) - parseInt(b));

            seasons.forEach(seasonNum => {
                const episodes = Array.isArray(info.episodes[seasonNum]) ? info.episodes[seasonNum] : [];
                html += `
                <div class="season-group collapsed" data-season="${escapeHtml(seasonNum)}">
                    <button type="button" class="season-header" aria-expanded="false">
                        <span class="season-expander">${Icons.chevronDown}</span>
                        <span class="season-name">Season ${escapeHtml(seasonNum)} (${escapeHtml(episodes.length)} episodes) <span class="season-watched-count"></span></span>
                    </button>
                    <div class="episode-list">
                        ${episodes.map((ep,index) => { const meta = SeriesMetadata.episode(ep,series.name); return `
                            <button type="button" class="episode-item" data-episode-index="${index}" data-episode-id="${escapeHtml(ep.id)}" data-source-id="${escapeHtml(series.sourceId)}" data-container="${escapeHtml(ep.container_extension || 'mp4')}">
                                <img class="episode-artwork" loading="lazy" alt="">
                                <span class="episode-copy">
                                    <span class="episode-heading">
                                        <span class="episode-number">E${escapeHtml(ep.episode_num)}</span>
                                        <span class="episode-title">${escapeHtml(meta.title)}</span>
                                    </span>
                                    <span class="episode-description">${escapeHtml(meta.description)}</span>
                                    <span class="episode-facts">
                                        <span class="episode-date">${escapeHtml(meta.releaseDate)}</span>
                                        <span class="episode-duration">${escapeHtml(meta.duration)}</span>
                                    </span>
                                </span>
                                <span class="episode-play" aria-hidden="true">${Icons.play}</span>
                                <span class="watch-progress">${WatchProgress.render(WatchProgress.shared(watchProgress,VodVariants.episodeIdentities(series,ep,seasonNum,ep.episode_num,watchProgress)))}</span>
                            </button>
                        `; }).join('')}
                    </div>
                </div>`;
            });

            this.seasonsContainer.innerHTML = html;
            const firstSeason=this.seasonsContainer.querySelector('.season-group');
            if(firstSeason)VodBrowse.setSeason(firstSeason,true);

            // Add click handlers
            this.seasonsContainer.querySelectorAll('.season-header').forEach(header => {
                header.addEventListener('click', () => {
                    const group=header.closest('.season-group');
                    VodBrowse.setSeason(group,group.classList.contains('collapsed'));
                });
            });

            this.seasonsContainer.querySelectorAll('.episode-item').forEach(ep => {
                const season = ep.closest('.season-group').dataset.season;
                const original = info.episodes[season][Number(ep.dataset.episodeIndex)];
                this.updateEpisodeCard(ep,SeriesMetadata.episode(original,series.name));
                ep.addEventListener('click', () => this.playEpisode(ep));
                const toggle=document.createElement('button'); toggle.type='button';toggle.className='btn btn-secondary watch-toggle';toggle.textContent='Toggle watched';ep.after(toggle);
                toggle.onclick=async()=>{
                    if(toggle.disabled)return;toggle.disabled=true;
                    try{
                        await WatchProgress.toggleGroup(watchProgress,VodVariants.episodeIdentities(series,original,season,original.episode_num,watchProgress),{title:series.name,year:series.year,season,episode:original.episode_num,seriesId:series.series_id});
                    }catch{alert('Unable to update all watched versions');}
                    finally{toggle.disabled=false;this.updateSeasonWatchedCounts();}
                };
            });
            this.updateSeasonWatchedCounts();
            const resumeButton=document.createElement('button');
            resumeButton.type='button';resumeButton.className='btn btn-primary series-resume';
            resumeButton.textContent='Continue watching';resumeButton.hidden=true;
            const resumeTarget=()=>VodBrowse.nextEpisode([...this.seasonsContainer.querySelectorAll('.episode-item')],row=>{
                const season=row.closest('.season-group').dataset.season,episode=info.episodes[season][Number(row.dataset.episodeIndex)];
                return WatchProgress.percent(watchProgress.get(WatchProgress.key(series.sourceId,'episode',episode.id)));
            });
            const refreshResume=()=>{const next=resumeTarget();resumeButton.hidden=!next;};
            resumeButton.onclick=()=>{
                const target=resumeTarget();if(!target||this.seriesDetailsRequest!==request)return;
                VodBrowse.setSeason(target.row.closest('.season-group'),true);
                this.playEpisode(target.row);
            };
            this.seasonsContainer.prepend(resumeButton);
            refreshResume();
            const next=resumeTarget();
            if(next&&firstSeason&&next.row.closest('.season-group')!==firstSeason){
                VodBrowse.setSeason(firstSeason,false);VodBrowse.setSeason(next.row.closest('.season-group'),true);
            }
            this.refreshResume=refreshResume;
            const importButton=document.createElement('button');importButton.className='btn btn-secondary';importButton.textContent='Import Trakt watched episodes';
            this.seasonsContainer.prepend(importButton);
            importButton.onclick=async()=>{importButton.disabled=true;try{const rows=[...this.seasonsContainer.querySelectorAll('.episode-item')];let count=0;for(let i=0;i<Math.min(rows.length,500);i+=50){count+=await WatchProgress.importBatch(watchProgress,rows.slice(i,i+50).map(ep=>({identity:{sourceId:series.sourceId,type:'episode',id:ep.dataset.episodeId,parentId:series.series_id},item:{type:'episode',title:series.name,year:series.year,season:ep.closest('.season-group').dataset.season,episode:ep.querySelector('.episode-number').textContent.replace('E','')}})));}if(this.seriesDetailsRequest!==request)return;this.updateSeasonWatchedCounts();importButton.textContent='Imported '+count+' episodes';}catch{importButton.textContent='Import unavailable';}finally{importButton.disabled=false;}};
            this.enrichSeriesDetails(series,info,request).catch(err => console.warn('[Series] Metadata enrichment unavailable',err?.name));

        } catch (err) {
            if (this.seriesDetailsRequest !== request || this.currentSeries !== series) return;
            console.error('Error loading series info:', err);
            this.seasonsContainer.innerHTML = '<p class="hint" style="color: var(--color-error);">Error loading episodes</p>';
        }
    }

    updateEpisodeCard(row, meta) {
        row.episodeMetadata = meta;
        for (const [selector,value] of [['.episode-title',meta.title],['.episode-description',meta.description],['.episode-date',meta.releaseDate],['.episode-duration',meta.duration]]) {
            const item = row.querySelector(selector);
            if (item) item.textContent = value || '';
        }
        const img = row.querySelector('.episode-artwork');
        if (img) MovieMetadata.setArtwork(img,meta.poster,meta.posterFallback);
    }

    async enrichSeriesDetails(series,info,request) {
        const meta=SeriesMetadata.series(series,info);
        const active=()=>this.seriesDetailsRequest===request && this.currentSeries===series;
        const extra=await MovieMetadata.enrich(meta,'tv');
        if(!active()||!extra)return;
        this.renderSeriesMetadata(series,info,extra);
        for(const season of Object.keys(info.episodes||{})){
            if(!active())return;
            if(!/^\d{1,4}$/.test(season))continue;
            const enriched=await MovieMetadata.enrich(meta,'tv',Number(season));
            if(!active())return;
            const episodes = Array.isArray(info.episodes[season]) ? info.episodes[season] : [];
            const rows = [...this.seasonsContainer.querySelectorAll('.season-group')].find(group=>group.dataset.season===season)?.querySelectorAll('.episode-item') || [];
            for (const row of rows) {
                const episode = episodes[Number(row.dataset.episodeIndex)];
                if (!episode) continue;
                const match = enriched?.episodes?.find(e=>Number(e.number)===Number(episode.episode_num));
                if (!match) continue;
                const original = SeriesMetadata.episode(episode,series.name);
                this.updateEpisodeCard(row,SeriesMetadata.mergeEpisode(original,match));
            }
        }
    }

    hideDetails() {
        if (this.detailsPanel) {
            this.detailsPanel.classList.add('hidden');
            this.detailsPanel.setAttribute('aria-hidden', 'true');
            this.detailsPanel.scrollTop = 0;
        }
        this.container?.classList.remove('hidden');
        const wasOpen=!!this.currentSeries;
        this.currentSeries = null;
        this.refreshResume=null;
        if(wasOpen&&this.returnCard){
            const key=this.returnCard;
            [...this.container.querySelectorAll('.series-card')].find(c=>c.dataset.sourceId===key.source&&c.dataset.seriesId===key.id)?.focus({preventScroll:true});
        }
        this.returnCard=null;
        this.seriesDetailsRequest = (this.seriesDetailsRequest || 0) + 1;
    }

    updateSeasonWatchedCounts(){
        const map=this.watchProgress||new Map(),series=this.currentSeries;
        if(!series)return;
        let total=0,watched=0;
        this.seasonsContainer.querySelectorAll('.season-group').forEach(group=>{
            const rows=[...group.querySelectorAll('.episode-item')];let count=0;
            for(const row of rows){const season=group.dataset.season,ep=this.currentSeriesInfo?.episodes?.[season]?.[Number(row.dataset.episodeIndex)];if(!ep)continue;
                const progress=WatchProgress.shared(map,VodVariants.episodeIdentities(series,ep,season,ep.episode_num,map));
                row.querySelector('.watch-progress').innerHTML=WatchProgress.render(progress);if(WatchProgress.watched(progress))count++;
            }
            group.querySelector('.season-watched-count').textContent=' · '+count+'/'+rows.length+' watched';
            total+=rows.length;watched+=count;
        });
        const summary=this.detailsPanel?.querySelector('#series-progress-summary');if(summary)summary.textContent=total?watched+' of '+total+' episodes watched':'';
        this.refreshResume?.();
    }
    async playEpisode(episodeEl) {
        const series=this.currentSeries,info=this.currentSeriesInfo;
        const season=episodeEl.closest('.season-group')?.dataset.season;
        const episode=info?.episodes?.[season]?.[Number(episodeEl.dataset.episodeIndex)];
        if(!series||!episode)return;
        const request=this.vodPlayRequest=(this.vodPlayRequest||0)+1;
        const active=()=>this.vodPlayRequest===request&&['series','watch'].includes(this.app.currentPage);
        const queue=VodVariants.queue(series,'series');
        const resolve=async candidate=>{
            const primary=VodVariants.key(candidate,'series')===VodVariants.key(series,'series');
            const candidateInfo=primary?info:await API.proxy.xtream.seriesInfo(candidate.sourceId,candidate.series_id);
            const ep=primary?episode:VodVariants.matchingEpisode(candidateInfo,season,episode.episode_num);
            if(!ep)return null;
            const metadata=primary?(episodeEl.episodeMetadata||SeriesMetadata.episode(ep,candidate.name)):SeriesMetadata.episode(ep,candidate.name);
            const container=ep.container_extension||'mp4',result=await API.proxy.xtream.getStreamUrl(candidate.sourceId,ep.id,'series',container);
            return {url:result?.url,content:{type:'series',id:ep.id,title:MovieMetadata.displayTitle(candidate.name)||'Series',
                resumeTime:WatchProgress.resume(this.watchProgress?.get(WatchProgress.key(candidate.sourceId,'episode',ep.id))),
                subtitle:'S'+season+' E'+ep.episode_num+' - '+metadata.title,poster:metadata.poster||candidate.cover,
                description:metadata.description||candidate.plot||'',year:candidate.year,rating:candidate.rating,sourceId:candidate.sourceId,
                seriesId:candidate.series_id,seriesInfo:candidateInfo,currentSeason:season,currentEpisode:ep.episode_num,containerExtension:container,
                duration:metadata.durationSeconds||ep.duration,vodFavoriteRefs:VodVariants.favoriteRefs(series,'series'),vodSeriesItems:VodVariants.members(series)}};
        };
        try{await this.app.pages.watch?.playVariants(queue,resolve,active);}
        catch{if(active())alert('No playable episode version found');}
    }

    async toggleFavorite(series,btn) {
        if(btn.disabled)return;btn.disabled=true;
        try {await VodVariants.toggleFavorite(series,'series',this.favoriteIds,API.favorites);}
        catch {alert('Unable to update all favourite versions');await this.loadFavorites();}
        finally {btn.disabled=false;this.filterAndRender();}
    }
}

window.SeriesPage = SeriesPage;
