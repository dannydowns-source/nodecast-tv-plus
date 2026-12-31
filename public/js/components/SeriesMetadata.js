class SeriesMetadata {
    static series(series, response = {}) {
        const info = response?.info || {};
        return {...MovieMetadata.normalize({...series,stream_icon:series.cover}, {info}), status: typeof info.status === 'string' ? info.status : series.status || '', endDate: info.last_air_date || '', firstAirDate: info.first_air_date || info.releaseDate || info.release_date || series.releaseDate || ''};
    }
    static episode(episode = {}) {
        const raw = episode.info;
        let info = raw && typeof raw === 'object' ? raw : {};
        if (typeof raw === 'string') { try { info = JSON.parse(raw) || {}; } catch {} }
        const first = (...values) => values.find(v => typeof v === 'string' && v.trim()) || '';
        const meta = MovieMetadata.normalize({...episode,name:episode.title,stream_icon:episode.cover}, {info});
        return {...meta, title: episode.title || meta.title || 'Episode '+(episode.episode_num ?? ''), description: first(info.plot, info.description, info.overview, episode.plot, episode.description, episode.overview, meta.description), poster: first(info.movie_image, info.still_path, info.cover, info.cover_big, info.stream_icon, info.image, episode.movie_image, episode.still_path, episode.cover, episode.stream_icon, episode.image), releaseDate: info.air_date || meta.releaseDate, duration: info.duration || episode.duration || '', durationSeconds: info.duration_secs ?? episode.duration_secs ?? ''};
    }
}
window.SeriesMetadata = SeriesMetadata;
