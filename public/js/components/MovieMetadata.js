class MovieMetadata {
    static normalize(movie, response = {}) {
        const info = response?.info || {};
        const data = response?.movie_data || {};
        const pick = (...values) => values.find(v => typeof v === 'number' || (typeof v === 'string' && v.trim())) ?? '';
        const names = (...values) => {
            const value = values.find(v => Array.isArray(v) ? v.length : typeof v === 'string' && v.trim());
            return Array.isArray(value) ? value.map(v=>typeof v==='string'?v:v?.name).filter(Boolean).join(', ') : value || '';
        };
        return {
            title: pick(info.name, data.name, movie.name),
            originalTitle: pick(info.original_title, info.o_name, movie.original_title),
            description: pick(info.plot, info.description, movie.plot),
            poster: pick(info.movie_image, info.cover_big, movie.stream_icon, movie.cover),
            backdrop: names(info.backdrop_path).split(', ')[0],
            cast: names(info.cast, info.actors, movie.cast),
            directors: names(info.director, info.directors, movie.director),
            genres: names(info.genre, info.genres, movie.genre),
            countries: names(info.country, info.production_countries, movie.country),
            releaseDate: pick(info.releasedate, info.release_date, info.releaseDate, movie.releaseDate, movie.year),
            rating: pick(info.rating, movie.rating),
            parentalRating: pick(info.mpaa_rating, info.age_rating, info.certification),
            duration: pick(info.duration, movie.duration),
            durationSeconds: pick(info.duration_secs, movie.duration_secs)
        };
    }
}
window.MovieMetadata = MovieMetadata;
