class MovieMetadata {
    static displayTitle(value) {
        return String(value || '').replace(/^(?:(?:4K|UHD|FHD|HD|SD|HEVC|RAW|2160P|1080P|720P|EN|ENG|ENGLISH|P\+|PARAMOUNT\+?|AMZ|AMAZON|NF|NETFLIX|DSNP|DISNEY\+?|HMAX|HBO|APPLETV)\s*[-|:]\s*)+/i,'').replace(/\s*\((?:CA|US|UK|AU|NZ)\)\s*$/i,'').trim();
    }
    static normalize(movie, response = {}) {
        const info = response?.info || {};
        const data = response?.movie_data || {};
        const pick = (...values) => values.find(v => typeof v === 'number' || (typeof v === 'string' && v.trim())) ?? '';
        const names = (...values) => {
            const value = values.find(v => Array.isArray(v) ? v.length : typeof v === 'string' && v.trim());
            return Array.isArray(value) ? value.map(v=>typeof v==='string'?v:v?.name).filter(Boolean).join(', ') : value || '';
        };
        const cast = names(info.cast, info.actors, data.cast, data.actors, movie.cast);
        const people = [info.cast, info.actors, data.cast, data.actors, movie.cast].filter(Array.isArray).flat();
        const countries = names(info.production_countries, info.country, movie.country).split(', ').filter(c=>! /^(english|french|spanish|german|italian|hindi|arabic|japanese|korean|mandarin|portuguese)$/i.test(c.trim())).join(', ');
        return {
            title: this.displayTitle(pick(info.name, data.name, movie.name)),
            originalTitle: pick(info.original_title, info.o_name, movie.original_title),
            description: pick(info.plot, info.description, info.overview, data.plot, data.description, data.overview, movie.plot, movie.description, movie.overview),
            poster: pick(info.movie_image, info.cover_big, movie.stream_icon, movie.cover),
            backdrop: names(info.backdrop_path).split(', ')[0],
            cast,
            castMembers: cast.split(',').map(name=>name.trim()).filter(Boolean).map(name=>{
                const person=people.find(p=>p && typeof p==='object' && p.name===name);
                const photo=pick(person?.profile_path,person?.image,person?.photo);
                return {name, photo: /^https?:\/\//i.test(photo) ? photo : /^\/[\w.-]+$/.test(photo) ? 'https://image.tmdb.org/t/p/w185'+photo : '', role:pick(person?.character,person?.role)};
            }),
            directors: names(info.director, info.directors, data.director, data.directors, movie.director),
            genres: names(info.genre, info.genres, data.genre, data.genres, movie.genre, movie.genres),
            countries,
            releaseDate: pick(info.releasedate, info.release_date, info.releaseDate, data.releaseDate, data.release_date, data.year, movie.releaseDate, movie.year),
            rating: pick(info.rating, movie.rating),
            parentalRating: pick(info.mpaa_rating, info.age_rating, info.certification),
            duration: pick(info.duration, movie.duration),
            durationSeconds: pick(info.duration_secs, movie.duration_secs)
        };
    }
    static async enrich(meta,type,season) {
        try {
            const params=new URLSearchParams({type,title:meta.title});
            const year=String(meta.firstAirDate||meta.releaseDate||'').match(/^\d{4}/)?.[0];
            if(year)params.set('year',year);
            if(season!==undefined)params.set('season',String(season));
            const result=await API.request('GET','/proxy/tmdb?'+params);
            return result?.data||null;
        }catch{return null;}
    }
    static merge(meta,extra,{movie=false}={}) {
        if(!extra)return meta;
        const merged={...meta};
        for(const key of ['originalTitle','description','poster','backdrop','countries','status','firstAirDate','endDate'])if(!merged[key]&&extra[key])merged[key]=extra[key];
        if(movie)for(const key of ['directors','genres','releaseDate','duration','durationSeconds','rating'])if(!merged[key]&&extra[key])merged[key]=extra[key];
        if(extra.poster && extra.poster !== meta.poster)merged.posterFallback=extra.poster;
        if(extra.castMembers?.length)merged.castMembers=extra.castMembers;
        return merged;
    }
    // Preserve a working provider image. If it fails before or after enrichment,
    // advance to the TMDB image and finally to a local placeholder, once each.
    static setArtwork(img, primary, fallback) {
        const candidates = [...new Set([primary, fallback].filter(v => typeof v === 'string' && v.trim()).map(v => NodeCastUrl.image(v)))];
        let state = this.artworkStates.get(img);
        if (!state || state.primary !== candidates[0]) {
            state = {primary: candidates[0], failed: new Set(), current: null};
            this.artworkStates.set(img, state);
        }
        const placeholder = NodeCastUrl.image('');
        const advance = () => {
            if (this.artworkStates.get(img) !== state) return;
            const next = candidates.find(url => !state.failed.has(url)) || placeholder;
            if (state.current === next) return;
            state.current = next;
            img.onerror = () => {
                if (this.artworkStates.get(img) !== state || state.current !== next) return;
                state.failed.add(next);
                if (next === placeholder) { img.onerror = null; return; }
                advance();
            };
            img.src = next;
        };
        // Refresh the error handler when a fallback arrives while primary is loading.
        if (state.current && candidates.includes(state.current) && !state.failed.has(state.current)) {
            const current = state.current;
            img.onerror = () => {
                if (this.artworkStates.get(img) !== state || state.current !== current) return;
                state.failed.add(current);
                advance();
            };
        } else advance();
    }
    static artworkStates = new WeakMap();
    static renderDetails(meta, {series=false} = {}) {
        const node=(tag,content,style)=>{const el=document.createElement(tag); if(content!==undefined)el.textContent=String(content); if(style)el.style.cssText=style; return el;};
        const root=node('section',undefined,'display:grid;gap:20px;padding:12px 0;color:var(--color-text,#f4f4f7)');
        const hero=node('div',undefined,'display:flex;gap:22px;align-items:flex-start;flex-wrap:wrap');
        if(!series && meta.poster){const img=node('img',undefined,'width:150px;max-width:35%;border-radius:12px;object-fit:cover');img.alt=meta.title+' poster';this.setArtwork(img,meta.poster,meta.posterFallback);hero.append(img);}
        const summary=node('div',undefined,'flex:1;min-width:180px;display:grid;gap:12px');
        if(!series)summary.append(node('h2',meta.title,'font-size:clamp(22px,3vw,32px);line-height:1.15;margin:0'));
        const chips=node('div',undefined,'display:flex;gap:8px;flex-wrap:wrap');
        for(const value of [meta.rating!==''&&meta.rating!=null?'★ '+meta.rating:null,meta.parentalRating,meta.releaseDate,meta.duration,meta.genres,meta.status].filter(Boolean))chips.append(node('span',value,'padding:5px 10px;border-radius:7px;background:rgba(128,128,160,.18);font-size:13px'));
        summary.append(chips);
        if(!series)summary.append(node('p',meta.description||'No synopsis supplied by provider.','line-height:1.65;margin:0'));
        hero.append(summary);root.append(hero);
        const fields=node('dl',undefined,'display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:16px;margin:0;padding:16px;border-radius:12px;background:rgba(128,128,160,.09)');
        for(const [label,value] of [['Original title',meta.originalTitle],['Director',meta.directors],['Production countries',meta.countries],['First aired',meta.firstAirDate],['Last aired',meta.endDate]]){if(!value)continue;const item=node('div');item.append(node('dt',label,'font-size:12px;opacity:.7;margin-bottom:5px'),node('dd',value,'margin:0;font-weight:500;overflow-wrap:anywhere'));fields.append(item);}
        if(fields.children.length)root.append(fields);
        if(meta.castMembers?.length){root.append(node('h3','Cast','font-size:18px;margin:0'));const cast=node('div',undefined,'display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:12px;min-width:0');
        for(const person of meta.castMembers){const card=node('div',undefined,'display:grid;align-content:start;gap:7px;padding:10px;border-radius:10px;background:rgba(128,128,160,.10)');const placeholder=node('div',person.name.split(/\s+/).slice(0,2).map(n=>n[0]).join(''),'aspect-ratio:3/4;display:grid;place-items:center;background:rgba(128,128,160,.20);border-radius:7px;font-size:25px');if(person.photo)card.append(placeholder);else {placeholder.style.cssText='width:36px;height:36px;display:grid;place-items:center;background:rgba(128,128,160,.20);border-radius:50%;font-size:14px';card.append(placeholder);}if(person.photo){const img=node('img',undefined,'width:100%;aspect-ratio:3/4;object-fit:cover;border-radius:7px');img.alt=person.name;img.loading=series?'eager':'lazy';img.onerror=()=>img.replaceWith(placeholder);placeholder.replaceWith(img);img.src=NodeCastUrl.image(person.photo);}card.append(node('strong',person.name,'font-size:13px;overflow-wrap:anywhere'));if(person.role)card.append(node('small',person.role,'opacity:.7'));cast.append(card);}root.append(cast);}
        return root;
    }
}
window.MovieMetadata = MovieMetadata;

