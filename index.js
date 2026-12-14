const { addonBuilder, getRouter } = require('stremio-addon-sdk');
const http = require('http');
const path = require('path');

const { GENRES, normalizeGenre, toMovieLensGenre, readRecommendationEntries } = require('./src/utils');
const { createMovieLensClient } = require('./src/movielens');
const { createTraktClient } = require('./src/trakt');
const { createCinemetaClient } = require('./src/cinemeta');
const { createCompanion } = require('./src/companion');

const LIST_FILE = path.join(__dirname, 'recommendations.txt');
const CACHE_FILE = path.join(__dirname, 'resolved-cache.json');
const PORT = Number(process.env.PORT) || 8080;
const HOST = '0.0.0.0';
const PAGE_SIZE = parseInt(process.env.MAX_ITEMS || '100', 10) || 100;
const MAX_LIVE_PAGES_PER_REQUEST = 14;

const manifest = {
  id: 'community.movielens.foryou',
  version: '2.0.0',
  name: 'MovieLens For You',
  description: 'Live MovieLens personalized recommendations, predicted ratings, and search for Nuvio.',
  resources: ['catalog'],
  types: ['movie'],
  idPrefixes: ['tt'],
  catalogs: [
    {
      type: 'movie',
      id: 'movielens-foryou',
      name: 'MovieLens – For You',
      extra: [
        { name: 'genre', isRequired: false, options: GENRES },
        { name: 'search', isRequired: false },
        { name: 'skip', isRequired: false },
      ],
    },
  ],
};

const movielens = createMovieLensClient();
const trakt = createTraktClient();
const cinemeta = createCinemetaClient(CACHE_FILE);

async function resolveEntriesToMetas(entries, { watched, requestedGenre, skip, pageSize, seenIds }) {
  const matched = [];
  const targetCount = skip + pageSize;

  for (let i = 0; i < entries.length && matched.length < targetCount; i += 10) {
    const batch = entries.slice(i, i + 10);
    const resolved = await Promise.all(
      batch.map(entry => {
        const key = entry.imdbId || entry.rawLine;
        return cinemeta.resolve(key).catch(() => null);
      })
    );

    for (let j = 0; j < resolved.length; j++) {
      const baseMeta = resolved[j];
      const entry = batch[j];
      if (!baseMeta) continue;
      if (watched && watched.has(baseMeta.id)) continue;
      if (seenIds && seenIds.has(baseMeta.id)) continue;

      if (requestedGenre) {
        const movieGenres = (baseMeta.genres || []).map(normalizeGenre);
        const mlGenres = (entry.genres || []).map(normalizeGenre);
        if (!movieGenres.includes(requestedGenre) && !mlGenres.includes(requestedGenre)) {
          continue;
        }
      }

      if (seenIds) seenIds.add(baseMeta.id);
      matched.push(cinemeta.enrichWithPrediction(baseMeta, entry));
      if (matched.length >= targetCount) break;
    }
  }

  return matched;
}

async function handleSearchCatalog(rawQuery, watched) {
  const query = String(rawQuery || '').trim();
  if (!query) return { metas: [], cacheMaxAge: 180 };

  // 1. Live MovieLens search when configured
  if (movielens.isConfigured()) {
    try {
      const { entries } = await movielens.searchMovies(query, 1);
      const filtered = entries.filter(e => !e.isHidden);
      const metas = await resolveEntriesToMetas(filtered.slice(0, 30), {
        watched: null, // show searched movies even if watched so user can see MovieLens prediction
        requestedGenre: null,
        skip: 0,
        pageSize: 30,
        seenIds: new Set(),
      });
      return { metas, cacheMaxAge: 180 };
    } catch (e) {
      console.warn('Live MovieLens search failed, falling back to recommendations.txt:', e.message);
    }
  }

  // 2. File fallback search
  const lower = query.toLowerCase();
  const entries = readRecommendationEntries(LIST_FILE).filter(e => {
    const hay = `${e.title || ''} ${e.year || ''} ${e.imdbId || ''}`.toLowerCase();
    return hay.includes(lower);
  });

  const metas = await resolveEntriesToMetas(entries.slice(0, 30), {
    watched,
    requestedGenre: null,
    skip: 0,
    pageSize: 30,
    seenIds: new Set(),
  });
  return { metas, cacheMaxAge: 180 };
}

async function handleLiveRecommendations(requestedGenre, rawGenre, skip, watched) {
  const matched = [];
  const seenIds = new Set();
  const targetCount = skip + PAGE_SIZE;
  const usesMlServerGenre = Boolean(rawGenre && toMovieLensGenre(rawGenre));

  for (let page = 1; page <= MAX_LIVE_PAGES_PER_REQUEST && matched.length < targetCount; page++) {
    const { entries, hasMore } = await movielens.getTopRecommendationsPage(
      page,
      usesMlServerGenre ? rawGenre : null
    );
    if (!entries.length) break;

    const unwatchedEntries = entries.filter(e => {
      if (e.isHidden) return false;
      if (e.imdbId && watched.has(e.imdbId)) return false;
      return true;
    });

    const pageMetas = await resolveEntriesToMetas(unwatchedEntries, {
      watched,
      requestedGenre: usesMlServerGenre ? null : requestedGenre,
      skip: 0,
      pageSize: targetCount - matched.length,
      seenIds,
    });

    matched.push(...pageMetas);
    if (!hasMore) break;
  }

  return matched.slice(skip, skip + PAGE_SIZE);
}

async function handleFallbackRecommendations(requestedGenre, skip, watched) {
  const entries = readRecommendationEntries(LIST_FILE).filter(
    e => !(e.imdbId && watched.has(e.imdbId))
  );
  const matched = await resolveEntriesToMetas(entries, {
    watched,
    requestedGenre,
    skip,
    pageSize: PAGE_SIZE,
    seenIds: new Set(),
  });
  return matched.slice(skip, skip + PAGE_SIZE);
}

const builder = new addonBuilder(manifest);

builder.defineCatalogHandler(async ({ type, id, extra = {} }) => {
  if (type !== 'movie' || id !== 'movielens-foryou') return { metas: [] };

  const watched = await trakt.getWatchedIds();

  // Global search from Nuvio
  if (extra.search) {
    return handleSearchCatalog(extra.search, watched);
  }

  const rawGenre = extra.genre ? String(extra.genre).trim() : null;
  const requestedGenre = rawGenre ? normalizeGenre(rawGenre) : null;
  const skip = Math.max(0, parseInt(extra.skip || '0', 10) || 0);

  // Live MovieLens sync first, with seamless fallback to recommendations.txt
  if (movielens.isConfigured()) {
    try {
      const metas = await handleLiveRecommendations(requestedGenre, rawGenre, skip, watched);
      return { metas, cacheMaxAge: 300 };
    } catch (e) {
      console.warn('Live MovieLens fetch failed, falling back to recommendations.txt:', e.message);
    }
  }

  const metas = await handleFallbackRecommendations(requestedGenre, skip, watched);
  return { metas, cacheMaxAge: 300 };
});

const addonRouter = getRouter(builder.getInterface());
const companion = createCompanion({
  manifest,
  movielens,
  trakt,
  cinemeta,
  getFallbackCount: () => readRecommendationEntries(LIST_FILE).length,
  pageSize: PAGE_SIZE,
});

async function warmCache() {
  if (movielens.isConfigured()) {
    try {
      const { entries } = await movielens.getTopRecommendationsPage(1, null);
      for (let i = 0; i < entries.length; i += 8) {
        const batch = entries.slice(i, i + 8);
        await Promise.all(batch.map(e => cinemeta.resolve(e.imdbId || e.rawLine).catch(() => null)));
      }
      console.log(`Live warmup complete: ${entries.length} top MovieLens entries primed.`);
      return;
    } catch (e) {
      console.warn('Live warmup skipped (will retry on request / fallback):', e.message);
    }
  }

  const entries = readRecommendationEntries(LIST_FILE);
  for (let i = 0; i < entries.length; i += 8) {
    const batch = entries.slice(i, i + 8);
    await Promise.all(batch.map(e => cinemeta.resolve(e.imdbId || e.rawLine).catch(() => null)));
  }
  console.log(`Fallback cache warm complete: ${cinemeta.getCachedCount()} movies ready out of ${entries.length} entries.`);
}

const server = http.createServer(async (req, res) => {
  let urlObj;
  try {
    urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch (_) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ err: 'Bad request URL' }));
    return;
  }

  const pathname = urlObj.pathname;

  // Protected companion API routes (strictly NO wildcard CORS)
  if (pathname.startsWith('/api/')) {
    try {
      await companion.handleApi(req, res, urlObj);
    } catch (e) {
      console.error('Companion API error:', e.message);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Internal server error' }));
      }
    }
    return;
  }

  // Mobile Companion UI pages (no wildcard CORS needed)
  if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/' || pathname === '')) {
    companion.renderStatusPage(req, res, PORT);
    return;
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/rate') {
    companion.renderRatePage(req, res);
    return;
  }

  // Public Stremio / Nuvio addon endpoints (CORS * required by Stremio protocol)
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  addonRouter(req, res, () => {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ err: 'Not found' }));
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Addon running on http://${HOST}:${PORT}/manifest.json`);
  warmCache().catch(e => console.warn('Background cache warm failed:', e.message));
});
