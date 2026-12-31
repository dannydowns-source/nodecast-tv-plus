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
        this.currentSeries = null;
        this.favoriteIds = new Set(); // Track favorite series IDs
        this.showFavoritesOnly = false;

        this.categoryPreferences = new CategoryPreferences('series');
        this.init();
    }

    init() {
        document.getElementById('series-manage-categories')?.addEventListener('click', async () => {
            await this.loadCategories();
            this.categoryPreferences.open(this.manageableCategories || [], this.sources, async () => {
                await this.loadCategories();
                await this.loadSeries();
            });
        });
        // Source change handler
        this.sourceSelect?.addEventListener('change', async () => {
            await this.loadCategories();
            await this.loadSeries();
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
        }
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
        try {
            this.categories = [];
            this.hiddenCategoryIds = new Set();
            this.categorySelect.innerHTML = '<option value="">All Categories</option>';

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
                            this.hiddenCategoryIds.add(`${source.id}:${h.item_id}`);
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
                            if (!this.hiddenCategoryIds.has(`${source.id}:${c.category_id}`)) {
                                this.categories.push({ ...c, sourceId: source.id });
                            }
                        });
                    }
                } catch (err) {
                    console.warn(`Failed to load series categories from source ${source.id}:`, err.message);
                }
            }

            this.manageableCategories = this.categories;
            this.categories = this.categoryPreferences.apply(this.categories, this.hiddenCategoryIds);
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
        this.isLoading = true;
        this.loadError = null;
        this.container.innerHTML = '<div class="loading"><div class="loading-spinner"></div></div>';

        try {
            this.seriesList = [];

            const sourceId = this.sourceSelect.value;
            const categoryValue = this.categorySelect.value;

            const sourcesToLoad = sourceId
                ? this.sources.filter(s => s.id === parseInt(sourceId))
                : this.sources;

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
                            this.seriesList.push({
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

            console.log(`[Series] Total loaded: ${this.seriesList.length} series`);
            this.isLoading = false;
            this.filterAndRender();
        } catch (err) {
            console.error('Error loading series:', err);
            this.loadError = 'Error loading series';
            this.container.innerHTML = '<div class="empty-state"><p>Error loading series</p></div>';
        } finally {
            this.isLoading = false;
        }
    }

    filterAndRender() {
        if (this.isLoading) {
            this.container.innerHTML = '<div class="loading"><div class="loading-spinner"></div></div>';
            return;
        }
        if (this.loadError) {
            this.container.innerHTML = `<div class="empty-state"><p>${escapeHtml(this.loadError)}</p></div>`;
            return;
        }

        VodVariants.controls(this.searchInput?.parentElement,'series',()=>this.filterAndRender());
        const searchTerm = this.searchInput?.value?.toLowerCase() || '';

        this.filteredSeries = this.seriesList.filter(s => {
            // Filter by favorites if enabled
            if (this.showFavoritesOnly) {
                const favKey = `${s.sourceId}:${s.series_id}`;
                if (!this.favoriteIds.has(favKey)) return false;
            }
            if (searchTerm && !s.name?.toLowerCase().includes(searchTerm)) {
                return false;
            }
            return true;
        });

        this.filteredSeries=VodVariants.group(this.filteredSeries,'series');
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
        this.observer.observe(loader);
    }

    renderNextBatch() {
        const start = this.currentBatch * this.batchSize;
        const end = start + this.batchSize;
        const batch = this.filteredSeries.slice(start, end);

        if (batch.length === 0) {
            const loader = this.container.querySelector('.series-loader');
            if (loader) loader.style.display = 'none';
            return;
        }

        const fragment = document.createDocumentFragment();

        batch.forEach(series => {
            const card = document.createElement('div');
            card.className = 'series-card';
            card.dataset.seriesId = series.series_id;
            card.dataset.sourceId = series.sourceId;

            const poster = NodeCastUrl.image(series.cover);
            const year = series.year || series.releaseDate?.substring(0, 4) || '';
            const rating = series.rating ? `${Icons.star} ${escapeHtml(series.rating)}` : '';

            const isFav = this.favoriteIds.has(`${series.sourceId}:${series.series_id}`);

            card.innerHTML = `
                <div class="series-poster">
                    <img src="${escapeHtml(poster)}" alt="${escapeHtml(series.name)}" 
                         onerror="this.onerror=null;this.src='img/placeholder.png'" loading="lazy">
                    <div class="series-play-overlay">
                        <span class="play-icon">${Icons.play}</span>
                    </div>
                    <button class="favorite-btn ${isFav ? 'active' : ''}" title="${isFav ? 'Remove from Favorites' : 'Add to Favorites'}">
                        <span class="fav-icon">${isFav ? Icons.favorite : Icons.favoriteOutline}</span>
                    </button>
                </div>
                <div class="series-card-info">
                    <div class="series-title">${escapeHtml(series.name)}</div>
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
        }
    }

    renderSeriesMetadata(series, response, extra) {
        const meta = MovieMetadata.merge(SeriesMetadata.series(series,response),extra);
        this.detailsTitle.textContent = meta.title;
        this.detailsPlot.textContent = meta.description;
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

        this.currentSeries = series;
        this.currentSeriesInfo = null;
        const request = this.seriesDetailsRequest = (this.seriesDetailsRequest || 0) + 1;

        // Show details panel
        this.container.classList.add('hidden');
        this.detailsPanel.classList.remove('hidden');
        this.detailsPanel.setAttribute('aria-hidden', 'false');
        this.detailsPanel.scrollTop = 0;

        // Set header info
        this.renderSeriesMetadata(series);

        // Show loading
        this.seasonsContainer.innerHTML = '<div class="loading"><div class="loading-spinner"></div></div>';

        try {
            // Fetch series info (seasons/episodes)
            const [info,watchProgress] = await Promise.all([API.proxy.xtream.seriesInfo(series.sourceId, series.series_id),WatchProgress.load()]);

            if (this.seriesDetailsRequest !== request || this.currentSeries !== series) return;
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
                <div class="season-group" data-season="${escapeHtml(seasonNum)}">
                    <div class="season-header">
                        <span class="season-expander">${Icons.chevronDown}</span>
                        <span class="season-name">Season ${escapeHtml(seasonNum)} (${escapeHtml(episodes.length)} episodes) <span class="season-watched-count"></span></span>
                    </div>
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
                                <span class="watch-progress">${WatchProgress.render(watchProgress.get(WatchProgress.key(series.sourceId,'episode',ep.id)))}</span>
                            </button>
                        `; }).join('')}
                    </div>
                </div>`;
            });

            this.seasonsContainer.innerHTML = html;

            // Add click handlers
            this.seasonsContainer.querySelectorAll('.season-header').forEach(header => {
                header.addEventListener('click', () => {
                    header.closest('.season-group').classList.toggle('collapsed');
                });
            });

            this.seasonsContainer.querySelectorAll('.episode-item').forEach(ep => {
                const season = ep.closest('.season-group').dataset.season;
                const original = info.episodes[season][Number(ep.dataset.episodeIndex)];
                this.updateEpisodeCard(ep,SeriesMetadata.episode(original,series.name));
                ep.addEventListener('click', () => this.playEpisode(ep));
                const toggle=document.createElement('button'); toggle.type='button';toggle.className='btn btn-secondary watch-toggle';toggle.textContent='Toggle watched';ep.after(toggle);
                toggle.onclick=async()=>{try{await WatchProgress.toggle(watchProgress,{sourceId:series.sourceId,type:'episode',id:ep.dataset.episodeId,parentId:series.series_id},{title:series.name,year:series.year,season:ep.closest('.season-group')?.querySelector('.season-name')?.textContent.match(/Season (\d+)/)?.[1],episode:ep.querySelector('.episode-number')?.textContent.replace('E','')});ep.querySelector('.watch-progress').innerHTML=WatchProgress.render(watchProgress.get(WatchProgress.key(series.sourceId,'episode',ep.dataset.episodeId)));this.updateSeasonWatchedCounts();}catch{alert('Unable to update watched status');}};
            });
            this.updateSeasonWatchedCounts();
            const importButton=document.createElement('button');importButton.className='btn btn-secondary';importButton.textContent='Import Trakt watched episodes';
            this.seasonsContainer.prepend(importButton);
            importButton.onclick=async()=>{importButton.disabled=true;try{const rows=[...this.seasonsContainer.querySelectorAll('.episode-item')];let count=0;for(let i=0;i<Math.min(rows.length,500);i+=50){count+=await WatchProgress.importBatch(watchProgress,rows.slice(i,i+50).map(ep=>({identity:{sourceId:series.sourceId,type:'episode',id:ep.dataset.episodeId,parentId:series.series_id},item:{type:'episode',title:series.name,year:series.year,season:ep.closest('.season-group').dataset.season,episode:ep.querySelector('.episode-number').textContent.replace('E','')}})));}if(this.seriesDetailsRequest!==request)return;for(const ep of rows)ep.querySelector('.watch-progress').innerHTML=WatchProgress.render(watchProgress.get(WatchProgress.key(series.sourceId,'episode',ep.dataset.episodeId)));this.updateSeasonWatchedCounts();importButton.textContent='Imported '+count+' episodes';}catch{importButton.textContent='Import unavailable';}finally{importButton.disabled=false;}};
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
        this.currentSeries = null;
        this.seriesDetailsRequest = (this.seriesDetailsRequest || 0) + 1;
    }

    updateSeasonWatchedCounts(){
        this.seasonsContainer.querySelectorAll('.season-group').forEach(group=>{const rows=[...group.querySelectorAll('.episode-item')];const count=rows.filter(row=>WatchProgress.watched(this.watchProgress?.get(WatchProgress.key(row.dataset.sourceId,'episode',row.dataset.episodeId)))).length;group.querySelector('.season-watched-count').textContent=' · '+count+'/'+rows.length+' watched';});
    }
    async playEpisode(episodeEl) {
        const episodeId = episodeEl.dataset.episodeId;
        const sourceId = parseInt(episodeEl.dataset.sourceId);
        const container = episodeEl.dataset.container || 'mp4';

        // Get season and episode number from the episode element context
        const seasonGroup = episodeEl.closest('.season-group');
        const seasonHeader = seasonGroup?.querySelector('.season-name')?.textContent || '';
        const seasonMatch = seasonHeader.match(/Season (\d+)/);
        const seasonNum = seasonMatch ? seasonMatch[1] : '1';
        const episodeNum = episodeEl.querySelector('.episode-number')?.textContent?.replace('E', '') || '1';
        const episode = this.currentSeriesInfo?.episodes?.[seasonNum]?.[Number(episodeEl.dataset.episodeIndex)];
        const metadata = episodeEl.episodeMetadata || SeriesMetadata.episode(episode,this.currentSeries?.name);

        try {
            // Get stream URL for episode (use 'series' type)
            const result = await API.proxy.xtream.getStreamUrl(sourceId, episodeId, 'series', container);

            if (result && result.url) {
                // Play in dedicated Watch page
                if (this.app.pages.watch) {
                    const episodeTitle = episodeEl.querySelector('.episode-title')?.textContent || `Episode ${episodeNum}`;

                    this.app.pages.watch.play({
                        type: 'series',
                        resumeTime: WatchProgress.resume(this.watchProgress?.get(WatchProgress.key(sourceId,'episode',episodeId))),
                        id: episodeId,
                        title: MovieMetadata.displayTitle(this.currentSeries?.name) || 'Series',
                        subtitle: `S${seasonNum} E${episodeNum} - ${episodeTitle}`,
                        poster: metadata.poster || this.currentSeries?.cover,
                        description: metadata.description || this.currentSeries?.plot || '',
                        year: this.currentSeries?.year,
                        rating: this.currentSeries?.rating,
                        sourceId: sourceId,
                        seriesId: this.currentSeries?.series_id,
                        seriesInfo: this.currentSeriesInfo,
                        currentSeason: seasonNum,
                        currentEpisode: episodeNum,
                        containerExtension: container,
                        duration: metadata.durationSeconds || episode?.duration
                    }, result.url);
                }
            }
        } catch (err) {
            console.error('Error playing episode:', err);
        }
    }

    async toggleFavorite(series, btn) {
        const favKey = `${series.sourceId}:${series.series_id}`;
        const isFav = this.favoriteIds.has(favKey);
        const iconSpan = btn.querySelector('.fav-icon');

        try {
            // Optimistic update
            if (isFav) {
                this.favoriteIds.delete(favKey);
                btn.classList.remove('active');
                btn.title = 'Add to Favorites';
                if (iconSpan) iconSpan.innerHTML = Icons.favoriteOutline;
                await API.favorites.remove(series.sourceId, series.series_id, 'series');
            } else {
                this.favoriteIds.add(favKey);
                btn.classList.add('active');
                btn.title = 'Remove from Favorites';
                if (iconSpan) iconSpan.innerHTML = Icons.favorite;
                await API.favorites.add(series.sourceId, series.series_id, 'series');
            }
        } catch (err) {
            console.error('Error toggling favorite:', err);
            // Revert on error
            if (isFav) {
                this.favoriteIds.add(favKey);
                btn.classList.add('active');
                if (iconSpan) iconSpan.innerHTML = Icons.favorite;
            } else {
                this.favoriteIds.delete(favKey);
                btn.classList.remove('active');
                if (iconSpan) iconSpan.innerHTML = Icons.favoriteOutline;
            }
        }
    }
}

window.SeriesPage = SeriesPage;
