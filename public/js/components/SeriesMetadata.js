class SeriesMetadata {
    static series(series, response = {}) {
        const info = response?.info || {};
        return {...MovieMetadata.normalize({...series,stream_icon:series.cover}, {info}), status: typeof info.status === 'string' ? info.status : series.status || '', endDate: info.last_air_date || '', firstAirDate: info.first_air_date || info.releaseDate || info.release_date || series.releaseDate || ''};
    }
    static episodeTitle(value, seriesTitle = '') {
        let title = MovieMetadata.displayTitle(value);
        const show = MovieMetadata.displayTitle(seriesTitle).replace(/\s*\((?:19|20)\d{2}\)\s*$/, '');
        if (show && title.toLowerCase().startsWith(show.toLowerCase())) {
            const rest = title.slice(show.length).trimStart();
            if (/^(?:[-–—:|]\s*|S\d{1,3}\s*E\d{1,4}\b|\d{1,3}x\d{1,4}\b)/i.test(rest)) {
                title = rest.replace(/^[-–—:|]\s*/, '');
            }
        }
        return title.replace(/^(?:S\d{1,3}\s*E\d{1,4}|\d{1,3}x\d{1,4}|E(?:pisode)?\s*\d{1,4})\s*(?:[-–—:|.]\s*|\s+|$)/i, '').trim();
    }
    static episode(episode = {}, seriesTitle = '') {
        const raw = episode.info;
        let info = raw && typeof raw === 'object' ? raw : {};
        if (typeof raw === 'string') { try { info = JSON.parse(raw) || {}; } catch {} }
        const first = (...values) => values.find(v => typeof v === 'string' && v.trim()) || '';
        const meta = MovieMetadata.normalize({...episode,name:episode.title,stream_icon:episode.cover}, {info});
        return {...meta, title: this.episodeTitle(episode.title || meta.title,seriesTitle) || 'Episode '+(episode.episode_num ?? ''), description: first(info.plot, info.description, info.overview, episode.plot, episode.description, episode.overview, meta.description), poster: first(info.movie_image, info.still_path, info.cover, info.cover_big, info.stream_icon, info.image, episode.movie_image, episode.still_path, episode.cover, episode.stream_icon, episode.image), releaseDate: info.air_date || meta.releaseDate, duration: info.duration || episode.duration || '', durationSeconds: info.duration_secs ?? episode.duration_secs ?? ''};
    }
    static mergeEpisode(original, extra) {
        if (!extra) return original;
        return {
            ...original,
            title: (!original.title || /^Episode\s*\d*$/i.test(original.title)) && extra.title ? extra.title : original.title,
            description: original.description || extra.description || '',
            releaseDate: original.releaseDate || extra.releaseDate || '',
            poster: original.poster || extra.poster || '',
            posterFallback: extra.poster && extra.poster !== original.poster ? extra.poster : ''
        };
    }
}
window.SeriesMetadata = SeriesMetadata;
