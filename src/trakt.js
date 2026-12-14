const { fetchWithTimeout, normalizeImdbId } = require('./utils');

const TRAKT_CACHE_TTL_MS = 10 * 60 * 1000;

function createTraktClient() {
  const getUser = () => (process.env.TRAKT_USER || '').trim();
  const getClientId = () => (process.env.TRAKT_CLIENT_ID || '').trim();

  let watchedCache = {
    at: 0,
    ids: new Set(),
    recentMovies: [],
  };
  let lastError = null;

  function isConfigured() {
    return Boolean(getUser() && getClientId());
  }

  async function fetchWatchedData(forceRefresh = false) {
    if (!isConfigured()) {
      return { ids: new Set(), recentMovies: [] };
    }

    if (!forceRefresh && Date.now() - watchedCache.at < TRAKT_CACHE_TTL_MS) {
      return {
        ids: watchedCache.ids,
        recentMovies: watchedCache.recentMovies,
      };
    }

    try {
      const user = getUser();
      const clientId = getClientId();
      const r = await fetchWithTimeout(
        `https://api.trakt.tv/users/${encodeURIComponent(user)}/watched/movies`,
        {
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'movielens-foryou-addon/2.0.0',
            'trakt-api-version': '2',
            'trakt-api-key': clientId,
          },
        },
        10000
      );

      if (!r.ok) {
        throw new Error(`Trakt HTTP ${r.status}`);
      }

      const data = await r.json();
      const ids = new Set();
      const recentMovies = [];

      if (Array.isArray(data)) {
        for (const item of data) {
          const movie = item && item.movie;
          const imdbId = normalizeImdbId(movie && movie.ids && movie.ids.imdb);
          if (imdbId) ids.add(imdbId);
          if (movie && movie.title) {
            recentMovies.push({
              imdbId,
              title: String(movie.title),
              year: movie.year ? String(movie.year) : null,
              lastWatchedAt: item.last_watched_at || null,
              plays: Number(item.plays) || 1,
            });
          }
        }
      }

      recentMovies.sort((a, b) => {
        const tA = a.lastWatchedAt ? Date.parse(a.lastWatchedAt) : 0;
        const tB = b.lastWatchedAt ? Date.parse(b.lastWatchedAt) : 0;
        return tB - tA;
      });

      watchedCache = { at: Date.now(), ids, recentMovies };
      lastError = null;
      return { ids, recentMovies };
    } catch (e) {
      lastError = e.message;
      console.warn('Trakt fetch failed, using cached/empty watched list:', e.message);
      return {
        ids: watchedCache.ids,
        recentMovies: watchedCache.recentMovies,
      };
    }
  }

  async function getWatchedIds(forceRefresh = false) {
    const data = await fetchWatchedData(forceRefresh);
    return data.ids;
  }

  async function getRecentWatched(limit = 30, forceRefresh = false) {
    const data = await fetchWatchedData(forceRefresh);
    return data.recentMovies.slice(0, limit);
  }

  function getStatus() {
    return {
      configured: isConfigured(),
      watchedCount: watchedCache.ids.size,
      lastSyncAt: watchedCache.at,
      lastError,
    };
  }

  return {
    isConfigured,
    getWatchedIds,
    getRecentWatched,
    getStatus,
  };
}

module.exports = { createTraktClient };
