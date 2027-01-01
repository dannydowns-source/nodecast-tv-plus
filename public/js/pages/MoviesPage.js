/**
 * Movies Page Controller
 * Handles VOD movie browsing and playback
 */

class MoviesPage {
    constructor(app) {
        this.app = app;
        this.container = document.getElementById('movies-grid');
        this.sourceSelect = document.getElementById('movies-source-select');
        this.categorySelect = document.getElementById('movies-category-select');
        this.searchInput = document.getElementById('movies-search');

        this.movies = [];
        this.categories = [];
        this.sources = [];
        this.currentBatch = 0;
        this.batchSize = 24;
        this.filteredMovies = [];
        this.isLoading = false;
        this.loadError = null;
        this.categoriesLoadId = 0;
        this.moviesLoadId = 0;
        this.observer = null;
        this.favoriteIds = new Set(); // Track favorite movie IDs
        this.showFavoritesOnly = false;

        this.categoryPreferences = new CategoryPreferences('movies');
        this.init();
    }

    init() {
        VodBrowse.mount('movie',this.container,this.searchInput?.closest('.movies-controls'));
        const importButton=document.getElementById('movies-trakt-import');
        if(importButton)importButton.onclick=()=>this.importTraktWatchedMovies(importButton);
        document.getElementById('movies-manage-categories')?.addEventListener('click', async () => {
            await this.loadCategories();
            this.categoryPreferences.open(this.manageableCategories || [], this.sources, async () => {
                await this.loadCategories();
                await this.loadMovies();
            });
        });
        // Source change handler
        this.sourceSelect?.addEventListener('change', async () => {
            const change=this.sourceChangeId=(this.sourceChangeId||0)+1;
            this.categorySelect.value='';
            this.categorySelect.disabled=true;
            this.moviesLoadId=(this.moviesLoadId||0)+1;
            this.isLoading=true;
            this.container.innerHTML='<div class="loading"><div class="loading-spinner"></div></div>';
            await this.loadCategories();
            if(change===this.sourceChangeId){this.categorySelect.disabled=false;await this.loadMovies();}
        });

        // Category change handler
        this.categorySelect?.addEventListener('change', () => {
            this.loadMovies();
        });

        // Search with debounce
        let searchTimeout;
        this.searchInput?.addEventListener('input', () => {
            clearTimeout(searchTimeout);
            searchTimeout = setTimeout(() => this.filterAndRender(), 300);
        });

        // Set up IntersectionObserver for lazy loading
        this.observer = new IntersectionObserver((entries) => {
            if (entries[0].isIntersecting && !this.isLoading) {
                this.renderNextBatch();
            }
        }, { rootMargin: '200px' });

        // Favorites filter toggle
        const favBtn = document.getElementById('movies-favorites-btn');
        favBtn?.addEventListener('click', () => {
            this.showFavoritesOnly = !this.showFavoritesOnly;
            favBtn.classList.toggle('active', this.showFavoritesOnly);
            this.filterAndRender();
        });
    }

    async show() {
        this.watchProgress = await WatchProgress.load();
        // Load sources if not loaded
        if (this.sources.length === 0) {
            await this.loadSources();
        }

        // Load favorites
        await this.loadFavorites();

        // Load movies if empty
        if (this.movies.length === 0) {
            await this.loadCategories();
            await this.loadMovies();
        } else {this.filterAndRender();}
    }

    async importTraktWatchedMovies(button) {
        const status=document.getElementById('movies-trakt-import-status');
        if(button.disabled)return;button.disabled=true;
        try {
            if(status)status.textContent='Checking movie catalogue…';
            // Import does not depend on visiting Movies or the selected UI filter.
            const sources=(await API.sources.getAll()).filter(s=>s.type==='xtream'&&s.enabled&&API.sources.isVisibleIn(s,'movies'));
            const movies=[];
            for(const source of sources){
                if(movies.length>=500)break;
                const [rows,hidden]=await Promise.all([API.proxy.xtream.vodStreams(source.id,null),API.channels.getHidden(source.id)]);
                const hiddenCategories=new Set((hidden||[]).filter(row=>row.item_type==='vod_category').map(row=>String(row.item_id)));
                for(const movie of (Array.isArray(rows)?rows:[]).filter(m=>!hiddenCategories.has(String(m.category_id))).slice(0,500-movies.length))movies.push({...movie,sourceId:source.id});
            }
            const map=await WatchProgress.load();let count=0;
            for(let i=0;i<movies.length;i+=50){count+=await WatchProgress.importBatch(map,movies.slice(i,i+50).map(m=>({identity:{sourceId:m.sourceId,type:'movie',id:m.stream_id},item:{type:'movie',title:m.name,year:m.year}})));}
            this.watchProgress=map;
            if(this.app.currentPage==='movies')this.filterAndRender();
            if(status)status.textContent='Imported '+count+' movies (checked '+movies.length+').';
        }catch{if(status)status.textContent='Import unavailable. Previously imported history is retained.';}
        finally{button.disabled=false;}
    }

    hide() {
        // Page is hidden
    }

    async loadFavorites() {
        try {
            const favs = await API.favorites.getAll(null, 'movie');
            this.favoriteIds = new Set(favs.map(f => `${f.source_id}:${f.item_id}`));
        } catch (err) {
            console.error('Error loading favorites:', err);
        }
    }


    async loadSources() {
        try {
            const allSources = await API.sources.getAll();
            this.sources = allSources.filter(s => s.type === 'xtream' && s.enabled && API.sources.isVisibleIn(s, 'movies'));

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
        const loadId = ++this.categoriesLoadId;
        try {
            const categories = [];
            const hiddenCategoryIds = new Set(); // Track hidden categories

            const sourceId = this.sourceSelect.value;
            const sourcesToLoad = sourceId
                ? this.sources.filter(s => s.id === parseInt(sourceId))
                : this.sources;

            // Fetch hidden items for each source
            for (const source of sourcesToLoad) {
                try {
                    const hiddenItems = await API.channels.getHidden(source.id);
                    hiddenItems.forEach(h => {
                        if (h.item_type === 'vod_category') {
                            hiddenCategoryIds.add(`${source.id}:${h.item_id}`);
                        }
                    });
                } catch (err) {
                    console.warn(`Failed to load hidden items from source ${source.id}`);
                }
            }

            for (const source of sourcesToLoad) {
                try {
                    const cats = await API.proxy.xtream.vodCategories(source.id);
                    if (cats && Array.isArray(cats)) {
                        cats.forEach(c => {
                            // Skip hidden categories
                            if (!hiddenCategoryIds.has(`${source.id}:${c.category_id}`)) {
                                categories.push({ ...c, sourceId: source.id });
                            }
                        });
                    }
                } catch (err) {
                    console.warn(`Failed to load categories from source ${source.id}:`, err.message);
                }
            }

            if (loadId !== this.categoriesLoadId) return;

            this.manageableCategories = categories;
            this.hiddenCategoryIds = hiddenCategoryIds;
            this.categories = this.categoryPreferences.apply(categories, hiddenCategoryIds);
            this.categorySelect.innerHTML = '<option value="">All Categories</option>';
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

    async loadMovies() {
        const loadId = ++this.moviesLoadId;
        this.isLoading = true;
        this.loadError = null;
        this.container.innerHTML = '<div class="loading"><div class="loading-spinner"></div></div>';

        try {
            const loadedMovies = [];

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
                            continue; // Skip this source if category is from different source
                        }
                    }

                    const movies = await API.proxy.xtream.vodStreams(source.id, catId);
                    console.log(`[Movies] Source ${source.id}, Category ${catId || 'ALL'}: Got ${movies?.length || 0} movies`);
                    if (movies && Array.isArray(movies)) {
                        movies.forEach(m => {
                            // Skip movies from hidden categories
                            if (this.hiddenCategoryIds && this.hiddenCategoryIds.has(`${source.id}:${m.category_id}`)) {
                                return;
                            }
                            loadedMovies.push({
                                ...m,
                                sourceId: source.id,
                                id: `${source.id}:${m.stream_id}`
                            });
                        });
                    }
                } catch (err) {
                    console.warn(`Failed to load movies from source ${source.id}:`, err.message);
                }
            }

            if (loadId !== this.moviesLoadId) return;

            this.movies = loadedMovies;
            console.log(`[Movies] Total loaded: ${this.movies.length} movies`);
            this.isLoading = false;
            this.filterAndRender();
        } catch (err) {
            if (loadId !== this.moviesLoadId) return;
            console.error('Error loading movies:', err);
            this.loadError = 'Error loading movies';
            this.container.innerHTML = '<div class="empty-state"><p>Error loading movies</p></div>';
        } finally {
            if (loadId === this.moviesLoadId) this.isLoading = false;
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

        VodVariants.controls(this.searchInput?.closest('.movies-controls')?.querySelector('.vod-group-host'),'movie',()=>this.filterAndRender());
        const searchTerm = this.searchInput?.value?.toLowerCase() || '';

        this.filteredMovies=VodVariants.group(this.movies,'movie').filter(item=>{
            if(this.showFavoritesOnly&&!VodVariants.isFavorite(item,'movie',this.favoriteIds))return false;
            return !searchTerm||VodVariants.members(item).some(x=>x.name?.toLowerCase().includes(searchTerm));
        });
        console.log(`[Movies] Displaying ${this.filteredMovies.length} of ${this.movies.length} movies`);

        this.currentBatch = 0;
        this.container.innerHTML = '';

        if (this.filteredMovies.length === 0) {
            this.container.innerHTML = '<div class="empty-state"><p>No movies found</p></div>';
            return;
        }

        // Create loader element
        const loader = document.createElement('div');
        loader.className = 'movies-loader';
        loader.innerHTML = '<div class="loading-spinner"></div>';
        this.container.appendChild(loader);

        // Render initial batches (more to fill viewport)
        for (let i = 0; i < 5; i++) {
            this.renderNextBatch();
        }

        // Start observing loader
        if (loader.style.display !== 'none') this.observer.observe(loader);
    }

    renderNextBatch() {
        const start = this.currentBatch * this.batchSize;
        const end = start + this.batchSize;
        const batch = this.filteredMovies.slice(start, end);

        console.log(`[Movies] Rendering batch ${this.currentBatch}: ${batch.length} cards (${start}-${end})`);

        if (batch.length === 0) {
            const loader = this.container.querySelector('.movies-loader');
            if (loader) { loader.style.display = 'none'; this.observer?.unobserve(loader); }
            return;
        }

        const fragment = document.createDocumentFragment();

        batch.forEach(movie => {
            const card = document.createElement('div');
            card.className = 'movie-card';
            card.tabIndex = 0;
            card.setAttribute('role','group');
            card.setAttribute('data-remote-card','');
            card.setAttribute('aria-label', String(movie.name || 'Open details'));
            card.dataset.movieId = movie.stream_id;
            card.dataset.sourceId = movie.sourceId;

            const poster = NodeCastUrl.image(movie.stream_icon || movie.cover);
            const year = movie.year || movie.releaseDate?.substring(0, 4) || '';
            const rating = movie.rating ? `${Icons.star} ${escapeHtml(movie.rating)}` : '';

            const isFav = VodVariants.isFavorite(movie,'movie',this.favoriteIds);
            const progress=WatchProgress.shared(this.watchProgress,VodVariants.movieIdentities(movie));
            const watched=WatchProgress.watched(progress),percent=WatchProgress.percent(progress);
            const watchLabel=watched?'Watched':percent?percent+'% watched':'Unwatched';

            card.innerHTML = `
                <div class="movie-poster">
                    <img src="${escapeHtml(poster)}" alt="${escapeHtml(movie.name)}" 
                         onerror="this.onerror=null;this.src='img/placeholder.png'" loading="lazy">
                    <div class="movie-play-overlay">
                        <span class="play-icon">${Icons.play}</span>
                    </div>
                    <button type="button" class="watch-toggle poster-watch-toggle" aria-label="${watched?'Mark unwatched':'Mark watched'}" aria-pressed="${watched}">${watchLabel}</button>
                    <button class="favorite-btn ${isFav ? 'active' : ''}" type="button" aria-label="${isFav ? 'Remove from Favorites' : 'Add to Favorites'}" aria-pressed="${isFav}" title="${isFav ? 'Remove from Favorites' : 'Add to Favorites'}">
                        <span class="fav-icon">${isFav ? Icons.favorite : Icons.favoriteOutline}</span>
                    </button>
                </div>
                <div class="movie-info">
                    <button type="button" class="movie-details-btn btn btn-secondary">Details</button>
                    <div class="movie-title" title="${escapeHtml(movie.name)}">${escapeHtml(MovieMetadata.displayTitle(movie.name))}</div>
                    <p class="vod-list-description">${escapeHtml(String(movie.plot || movie.description || '').slice(0,350))}</p>
                    ${percent>0&&percent<90?`<progress class="watch-progress-bar" max="100" value="${percent}" aria-label="Movie watch progress"></progress>`:''}
                    <div class="movie-meta">
                        ${year ? `<span>${escapeHtml(year)}</span>` : ''}
                        ${rating ? `<span>${rating}</span>` : ''}
                    </div>
                </div>
            `;

            // Card click plays movie, but not if clicking favorite button
            if(VodVariants.read('movie').enabled){const versions=document.createElement('button');versions.type='button';versions.className='btn btn-secondary vod-versions';versions.textContent='Other Versions'+(movie.vodVariants?' ('+movie.vodVariants.length+')':'');card.querySelector('.movie-info').append(versions);}
            card.addEventListener('click', (e) => {
                if(e.target.closest('.vod-versions')){e.stopPropagation();VodVariants.choose(movie,'movie',this.movies,()=>this.filterAndRender(),x=>this.playMovie(x));return;}
                if (e.target.closest('.watch-toggle')) {
                    e.stopPropagation(); const map=this.watchProgress ||= new Map();
                    const button=e.target.closest('.watch-toggle');if(button.disabled)return;button.disabled=true;
                    WatchProgress.toggleGroup(map,VodVariants.movieIdentities(movie),{title:movie.name,year:movie.year}).catch(()=>alert('Unable to update all watched versions')).finally(()=>{button.disabled=false;this.filterAndRender();});
                } else if (e.target.closest('.movie-details-btn')) {
                    e.stopPropagation(); this.showMovieDetails(movie);
                } else if (e.target.closest('.favorite-btn')) {
                    const btn = e.target.closest('.favorite-btn');
                    this.toggleFavorite(movie, btn);
                    e.stopPropagation();
                } else {
                    this.playMovie(movie);
                }
            });
            fragment.appendChild(card);
        });

        // Insert before loader
        const loader = this.container.querySelector('.movies-loader');
        if (loader) {
            this.container.insertBefore(fragment, loader);
        } else {
            this.container.appendChild(fragment);
        }

        this.currentBatch++;

        // Hide loader if done
        if (end >= this.filteredMovies.length && loader) {
            loader.style.display = 'none';
            this.observer?.unobserve(loader);
        }
    }

    async showMovieDetails(movie) {
        const dialog = document.createElement('dialog');
        dialog.style.cssText = 'width:min(850px,90vw);max-height:85vh;overflow:auto;background:#191925;color:#eee;border:1px solid #555;border-radius:12px;padding:24px';
        const content = document.createElement('div');
        const status = document.createElement('p');
        status.textContent = 'Loading provider details…';
        const close = document.createElement('button'); close.textContent = 'Close'; close.className = 'btn btn-secondary'; close.onclick = () => dialog.close();
        const play = document.createElement('button'); play.textContent = 'Play movie'; play.className = 'btn btn-primary'; play.onclick = () => { dialog.close(); this.playMovie(movie); };
        const render = metadata => content.replaceChildren(MovieMetadata.renderDetails(metadata));
        let meta=MovieMetadata.normalize(movie);
        render(meta);
        const actions=document.createElement('div');actions.className='movie-details-actions';actions.append(play,close);
        dialog.append(actions,content,status);
        dialog.addEventListener('close',()=>dialog.remove(),{once:true});
        document.body.append(dialog); dialog.showModal();
        try {
            const response = await API.request('GET', '/proxy/xtream/'+encodeURIComponent(movie.sourceId)+'/vod_info?vod_id='+encodeURIComponent(movie.stream_id));
            if (!dialog.open) return;
            meta=MovieMetadata.normalize(movie,response);
            render(meta); status.textContent='';
        } catch { if(dialog.open) status.textContent='Provider details unavailable; checking metadata sources…'; }
        if(!dialog.open)return;
        const extra=await MovieMetadata.enrich(meta,'movie');
        if(dialog.open){if(extra){render(MovieMetadata.merge(meta,extra,{movie:true}));status.textContent='';}else if(status.textContent)status.textContent='Detailed metadata unavailable. Showing catalogue information.';}
    }

    async playMovie(movie) {
        const request=this.vodPlayRequest=(this.vodPlayRequest||0)+1;
        const queue=VodVariants.queue(movie,'movie');
        const active=()=>this.vodPlayRequest===request&&['movies','watch'].includes(this.app.currentPage);
        const resolve=async candidate=>{
            const container=candidate.container_extension||'mp4';
            const result=await API.proxy.xtream.getStreamUrl(candidate.sourceId,candidate.stream_id,'movie',container);
            return {url:result?.url,content:{type:'movie',id:candidate.stream_id,title:candidate.name,
                resumeTime:WatchProgress.resume(this.watchProgress?.get(WatchProgress.key(candidate.sourceId,'movie',candidate.stream_id))),
                poster:candidate.stream_icon||candidate.cover,description:candidate.plot||'',year:candidate.year||candidate.releaseDate?.substring(0,4),
                rating:candidate.rating,sourceId:candidate.sourceId,categoryId:candidate.category_id,containerExtension:container,
                duration:candidate.duration_secs??candidate.duration,vodFavoriteRefs:VodVariants.favoriteRefs(movie,'movie')}};
        };
        try {await this.app.pages.watch?.playVariants(queue,resolve,active);}
        catch {if(active())alert('No playable movie version found');}
    }
    async toggleFavorite(movie,btn) {
        if(btn.disabled)return;btn.disabled=true;
        try {await VodVariants.toggleFavorite(movie,'movie',this.favoriteIds,API.favorites);}
        catch {alert('Unable to update all favourite versions');await this.loadFavorites();}
        finally {btn.disabled=false;this.filterAndRender();}
    }
}

window.MoviesPage = MoviesPage;

