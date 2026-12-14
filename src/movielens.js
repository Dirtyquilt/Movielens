const { fetchWithTimeout, normalizeImdbId, toMovieLensGenre } = require('./utils');

const BASE_URL = 'https://movielens.org';
const USER_AGENT = 'Mozilla/5.0 (compatible; MovieLensNuvioBridge/2.0)';
const EXPLORE_TTL_MS = 10 * 60 * 1000;
const SESSION_MAX_AGE_MS = 6 * 60 * 60 * 1000;

function createMovieLensClient() {
  const getUser = () => (process.env.MOVIELENS_USER || '').trim();
  const getPass = () => (process.env.MOVIELENS_PASS || '').trim();
  const getStaticCookie = () => (process.env.MOVIELENS_COOKIE || '').trim();

  let sessionCookie = getStaticCookie();
  let sessionAt = sessionCookie ? Date.now() : 0;
  let loginPromise = null;
  let lastSyncAt = 0;
  let lastError = null;
  let connected = false;

  const exploreCache = new Map(); // queryKey -> { at, entries, hasMore }
  const lookupCache = new Map();  // imdbId -> { at, entry }

  function isConfigured() {
    return Boolean(getStaticCookie() || (getUser() && getPass()));
  }

  function extractCookies(res) {
    let rawHeaders = [];
    if (typeof res.headers.getSetCookie === 'function') {
      rawHeaders = res.headers.getSetCookie();
    } else {
      const combined = res.headers.get('set-cookie');
      if (combined) rawHeaders = combined.split(/,(?=\s*[a-zA-Z0-9_-]+=)/);
    }
    const pairs = rawHeaders
      .map(h => String(h).split(';')[0].trim())
      .filter(Boolean);
    return pairs.join('; ');
  }

  async function ensureSession(force = false) {
    const staticCookie = getStaticCookie();
    if (staticCookie && !force) {
      sessionCookie = staticCookie;
      return sessionCookie;
    }

    const userName = getUser();
    const password = getPass();
    if (!userName || !password) {
      if (staticCookie) {
        sessionCookie = staticCookie;
        return sessionCookie;
      }
      throw new Error('MovieLens credentials are not configured');
    }

    if (!force && sessionCookie && Date.now() - sessionAt < SESSION_MAX_AGE_MS) {
      return sessionCookie;
    }

    if (loginPromise) return loginPromise;

    loginPromise = (async () => {
      const res = await fetchWithTimeout(`${BASE_URL}/api/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': USER_AGENT,
          Origin: BASE_URL,
          Referer: `${BASE_URL}/login`,
        },
        body: JSON.stringify({ userName, password }),
      }, 10000);

      if (!res.ok) {
        connected = false;
        lastError = `Login failed (HTTP ${res.status})`;
        throw new Error(lastError);
      }

      const cookieStr = extractCookies(res);
      if (!cookieStr) {
        connected = false;
        lastError = 'Login succeeded but no session cookie was returned';
        throw new Error(lastError);
      }

      sessionCookie = cookieStr;
      sessionAt = Date.now();
      connected = true;
      lastError = null;
      return sessionCookie;
    })().finally(() => {
      loginPromise = null;
    });

    return loginPromise;
  }

  async function mlRequest(pathAndQuery, options = {}, allowRetry = true) {
    const cookie = await ensureSession(false);
    const headers = {
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      Referer: `${BASE_URL}/`,
      Origin: BASE_URL,
      Cookie: cookie,
      ...(options.headers || {}),
    };

    const res = await fetchWithTimeout(`${BASE_URL}${pathAndQuery}`, {
      ...options,
      headers,
    }, 10000);

    if ((res.status === 401 || res.status === 403) && allowRetry && getUser() && getPass()) {
      await ensureSession(true);
      return mlRequest(pathAndQuery, options, false);
    }

    if (!res.ok) {
      lastError = `MovieLens HTTP ${res.status}`;
      throw new Error(lastError);
    }

    connected = true;
    lastSyncAt = Date.now();
    lastError = null;
    return res.json();
  }

  function parseExploreItem(item) {
    const m = item.movie || item;
    const userData = item.movieUserData || m.movieUserData || {};
    const imdbId = normalizeImdbId(m.imdbMovieId || m.imdbId || item.imdbMovieId);
    const movieLensId = Number(m.movieId || item.movieId) || null;
    const rawTitle = String(m.title || '').trim();
    const titleMatch = rawTitle.match(/^(.*?)\s*\((\d{4})\)\s*$/);
    const title = titleMatch ? titleMatch[1].trim() : rawTitle;
    const year = m.releaseYear ? String(m.releaseYear) : (titleMatch ? titleMatch[2] : null);

    const rawPred = userData.prediction ?? item.prediction ?? m.prediction;
    const predictedRating =
      typeof rawPred === 'number' && Number.isFinite(rawPred) && rawPred > 0
        ? Math.round(rawPred * 10) / 10
        : null;

    const rawUserRating = userData.rating ?? item.rating;
    const userRating =
      typeof rawUserRating === 'number' && Number.isFinite(rawUserRating)
        ? rawUserRating
        : null;

    const isHidden = Boolean(userData.isHidden || userRating === -1);
    const genres = Array.isArray(m.genres) ? m.genres.filter(Boolean) : [];

    return {
      rawLine: imdbId || (year ? `${title} (${year})` : title),
      imdbId,
      movieLensId,
      title,
      year,
      predictedRating,
      userRating,
      isHidden,
      genres,
    };
  }

  async function explore(paramsObj = {}, bypassCache = false) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(paramsObj)) {
      if (v !== undefined && v !== null && v !== '') {
        params.set(k, String(v));
      }
    }
    const query = params.toString();
    const cached = exploreCache.get(query);
    if (!bypassCache && cached && Date.now() - cached.at < EXPLORE_TTL_MS) {
      return cached;
    }

    const json = await mlRequest(`/api/movies/explore?${query}`);
    const list = json?.data?.searchResults || json?.searchResults || [];
    const entries = list.map(parseExploreItem).filter(e => e.imdbId || e.title);
    const pager = json?.data?.pager || {};
    const currentPage = Number(paramsObj.page) || 1;
    const totalPages = Number(pager.totalPages) || 0;
    const hasMore = totalPages > 0 ? currentPage < totalPages : list.length >= 20;

    const result = { at: Date.now(), entries, hasMore };
    exploreCache.set(query, result);
    return result;
  }

  async function getTopRecommendationsPage(page = 1, genre = null) {
    const params = {
      sortBy: 'prediction',
      hasRated: 'no',
      page,
    };
    if (genre) {
      const mlGenre = toMovieLensGenre(genre);
      if (mlGenre) {
        params.genre = mlGenre;
      }
    }
    return explore(params);
  }

  async function searchMovies(query, page = 1) {
    const clean = String(query || '').trim();
    if (!clean) return { entries: [], hasMore: false };
    return explore({
      q: clean,
      page,
    });
  }

  async function lookupMovie(imdbId, title, year) {
    const key = imdbId || `${title || ''}_${year || ''}`;
    const cached = lookupCache.get(key);
    if (cached && Date.now() - cached.at < 15 * 60 * 1000) {
      return cached.entry;
    }

    const searchQuery = String(title || '').trim();
    if (!searchQuery) return null;

    try {
      const { entries } = await searchMovies(searchQuery, 1);
      let match = null;
      if (imdbId) {
        match = entries.find(e => e.imdbId === imdbId) || null;
      }
      if (!match && year) {
        const lowerTitle = searchQuery.toLowerCase();
        match =
          entries.find(e => e.title.toLowerCase() === lowerTitle && e.year === String(year)) ||
          entries.find(e => e.year === String(year)) ||
          null;
      }
      if (!match) {
        const lowerTitle = searchQuery.toLowerCase();
        match = entries.find(e => e.title.toLowerCase() === lowerTitle) || entries[0] || null;
      }

      lookupCache.set(key, { at: Date.now(), entry: match });
      return match;
    } catch (e) {
      console.warn('MovieLens lookup failed for', searchQuery, e.message);
      return null;
    }
  }

  async function rateMovie(movieId, rating) {
    const numericId = Number(movieId);
    if (!Number.isInteger(numericId) || numericId <= 0) {
      throw new Error('Invalid MovieLens movieId');
    }

    const numericRating = Number(rating);
    const isHide = numericRating === -1;
    const isValidStar =
      Number.isFinite(numericRating) &&
      numericRating >= 0.5 &&
      numericRating <= 5.0 &&
      Math.round(numericRating * 2) === numericRating * 2;

    if (!isHide && !isValidStar) {
      throw new Error('Rating must be between 0.5 and 5.0 in 0.5 steps, or -1 to hide');
    }

    await mlRequest('/api/users/me/ratings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        movieId: numericId,
        rating: numericRating,
      }),
    });

    // Invalidate caches so Nuvio and /rate immediately reflect the new rating
    clearCaches();
    return { movieId: numericId, rating: numericRating };
  }

  function clearCaches() {
    exploreCache.clear();
    lookupCache.clear();
  }

  function getStatus() {
    return {
      configured: isConfigured(),
      connected,
      lastSyncAt,
      lastError,
      cachedQueries: exploreCache.size,
    };
  }

  return {
    isConfigured,
    ensureSession,
    explore,
    getTopRecommendationsPage,
    searchMovies,
    lookupMovie,
    rateMovie,
    clearCaches,
    getStatus,
  };
}

module.exports = { createMovieLensClient };
