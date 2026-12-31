class SeriesMetadata {
    static series(series, response = {}) {
        const info = response?.info || {};
        return {...MovieMetadata.normalize({...series,stream_icon:series.cover}, {info}), status: typeof info.status === 'string' ? info.status : series.status || '', endDate: info.last_air_date || '', firstAirDate: info.first_air_date || info.releaseDate || info.release_date || series.releaseDate || ''};
    }
    static episode(episode = {}) {
        const info = episode.info || {};
        const meta = MovieMetadata.normalize({...episode,name:episode.title,stream_icon:episode.cover}, {info});
        return {...meta, title: episode.title || meta.title || 'Episode '+(episode.episode_num ?? ''), poster: info.movie_image || info.still_path || episode.cover || '', releaseDate: info.air_date || meta.releaseDate, duration: info.duration || episode.duration || '', durationSeconds: info.duration_secs ?? episode.duration_secs ?? ''};
    }
}
window.SeriesMetadata = SeriesMetadata;
