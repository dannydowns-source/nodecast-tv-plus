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
        document.getElementById('movies-manage-categories')?.addEventListener('click', async () => {
            await this.loadCategories();
            this.categoryPreferences.open(this.manageableCategories || [], this.sources, async () => {
                await this.loadCategories();
                await this.loadMovies();
            });
        });
        // Source change handler
        this.sourceSelect?.addEventListener('change', async () => {
            await this.loadCategories();
            await this.loadMovies();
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
        }
        const button=document.getElementById('movies-trakt-import');
        if(button)button.onclick=async()=>{button.disabled=true;try{let count=0;for(let i=0;i<Math.min(this.movies.length,500);i+=50){count+=await WatchProgress.importBatch(this.watchProgress,this.movies.slice(i,i+50).map(m=>({identity:{sourceId:m.sourceId,type:'movie',id:m.stream_id},item:{type:'movie',title:m.name,year:m.year}})));}this.filterAndRender();button.textContent='Imported '+count+' movies';}catch{button.textContent='Import unavailable';}finally{button.disabled=false;}};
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
        if (this.isLoading) {
            this.container.innerHTML = '<div class="loading"><div class="loading-spinner"></div></div>';
            return;
        }
        if (this.loadError) {
            this.container.innerHTML = `<div class="empty-state"><p>${escapeHtml(this.loadError)}</p></div>`;
            return;
        }

        VodVariants.controls(this.searchInput?.parentElement,'movie',()=>this.filterAndRender());
        const searchTerm = this.searchInput?.value?.toLowerCase() || '';

        this.filteredMovies = this.movies.filter(m => {
            // Filter by favorites if enabled
            if (this.showFavoritesOnly) {
                const favKey = `${m.sourceId}:${m.stream_id}`;
                if (!this.favoriteIds.has(favKey)) return false;
            }
            if (searchTerm && !m.name?.toLowerCase().includes(searchTerm)) {
                return false;
            }
            return true;
        });

        this.filteredMovies=VodVariants.group(this.filteredMovies,'movie');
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
        this.observer.observe(loader);
    }

    renderNextBatch() {
        const start = this.currentBatch * this.batchSize;
        const end = start + this.batchSize;
        const batch = this.filteredMovies.slice(start, end);

        console.log(`[Movies] Rendering batch ${this.currentBatch}: ${batch.length} cards (${start}-${end})`);

        if (batch.length === 0) {
            const loader = this.container.querySelector('.movies-loader');
            if (loader) loader.style.display = 'none';
            return;
        }

        const fragment = document.createDocumentFragment();

        batch.forEach(movie => {
            const card = document.createElement('div');
            card.className = 'movie-card';
            card.dataset.movieId = movie.stream_id;
            card.dataset.sourceId = movie.sourceId;

            const poster = NodeCastUrl.image(movie.stream_icon || movie.cover);
            const year = movie.year || movie.releaseDate?.substring(0, 4) || '';
            const rating = movie.rating ? `${Icons.star} ${escapeHtml(movie.rating)}` : '';

            const isFav = this.favoriteIds.has(`${movie.sourceId}:${movie.stream_id}`);

            card.innerHTML = `
                <div class="movie-poster">
                    <img src="${escapeHtml(poster)}" alt="${escapeHtml(movie.name)}" 
                         onerror="this.onerror=null;this.src='img/placeholder.png'" loading="lazy">
                    <div class="movie-play-overlay">
                        <span class="play-icon">${Icons.play}</span>
                    </div>
                    <button class="favorite-btn ${isFav ? 'active' : ''}" title="${isFav ? 'Remove from Favorites' : 'Add to Favorites'}">
                        <span class="fav-icon">${isFav ? Icons.favorite : Icons.favoriteOutline}</span>
                    </button>
                </div>
                <div class="movie-info">
                    <button type="button" class="movie-details-btn btn btn-secondary">Details</button>
                    <div class="movie-title">${escapeHtml(movie.name)}</div>
                    <div class="watch-progress">${WatchProgress.render(this.watchProgress?.get(WatchProgress.key(movie.sourceId,'movie',movie.stream_id)))}</div>
                    <button type="button" class="watch-toggle btn btn-secondary">Toggle watched</button>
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
                    WatchProgress.toggle(map,{sourceId:movie.sourceId,type:'movie',id:movie.stream_id},{title:movie.name,year:movie.year}).then(()=>{card.querySelector('.watch-progress').innerHTML=WatchProgress.render(map.get(WatchProgress.key(movie.sourceId,'movie',movie.stream_id)));}).catch(()=>alert('Unable to update watched status'));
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
        render(MovieMetadata.normalize(movie));
        dialog.append(content,status,play,close);
        dialog.addEventListener('close',()=>dialog.remove(),{once:true});
        document.body.append(dialog); dialog.showModal();
        try {
            const response = await API.request('GET', '/proxy/xtream/'+encodeURIComponent(movie.sourceId)+'/vod_info?vod_id='+encodeURIComponent(movie.stream_id));
            if (!dialog.open) return;
            const meta=MovieMetadata.normalize(movie,response);
            render(meta); status.textContent='';
            const extra=await MovieMetadata.enrich(meta,'movie');
            if(dialog.open && extra)render(MovieMetadata.merge(meta,extra));
        } catch { if(dialog.open) status.textContent='Detailed provider metadata unavailable. Showing catalogue information.'; }
    }

    async playMovie(movie) {
        try {
            // Get stream URL for movie using the actual container extension from API
            // Xtream API returns container_extension (e.g., 'mp4', 'mkv', 'avi')
            const container = movie.container_extension || 'mp4';
            const result = await API.proxy.xtream.getStreamUrl(movie.sourceId, movie.stream_id, 'movie', container);

            if (result && result.url) {
                // Play in dedicated Watch page
                if (this.app.pages.watch) {
                    this.app.pages.watch.play({
                        type: 'movie',
                        resumeTime: WatchProgress.resume(this.watchProgress?.get(WatchProgress.key(movie.sourceId,'movie',movie.stream_id))),
                        id: movie.stream_id,
                        title: movie.name,
                        poster: movie.stream_icon || movie.cover,
                        description: movie.plot || '',
                        year: movie.year || movie.releaseDate?.substring(0, 4),
                        rating: movie.rating,
                        sourceId: movie.sourceId,
                        categoryId: movie.category_id,
                        containerExtension: container,
                        duration: movie.duration_secs ?? movie.duration
                    }, result.url);
                }
            }
        } catch (err) {
            console.error('Error playing movie:', err);
        }
    }
    async toggleFavorite(movie, btn) {
        const favKey = `${movie.sourceId}:${movie.stream_id}`;
        const isFav = this.favoriteIds.has(favKey);
        const iconSpan = btn.querySelector('.fav-icon');

        try {
            // Optimistic update
            if (isFav) {
                this.favoriteIds.delete(favKey);
                btn.classList.remove('active');
                btn.title = 'Add to Favorites';
                if (iconSpan) iconSpan.innerHTML = Icons.favoriteOutline;
                await API.favorites.remove(movie.sourceId, movie.stream_id, 'movie');
            } else {
                this.favoriteIds.add(favKey);
                btn.classList.add('active');
                btn.title = 'Remove from Favorites';
                if (iconSpan) iconSpan.innerHTML = Icons.favorite;
                await API.favorites.add(movie.sourceId, movie.stream_id, 'movie');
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

window.MoviesPage = MoviesPage;
