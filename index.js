const { addonBuilder, getRouter } = require('stremio-addon-sdk');
const http = require('http');
const fs = require('fs');
const path = require('path');

const LIST_FILE = path.join(__dirname, 'recommendations.txt');
const CACHE_FILE = path.join(__dirname, 'resolved-cache.json');
const PORT = Number(process.env.PORT) || 8080;
const HOST = '0.0.0.0';

// ---- Trakt (optional): hides movies you've already watched ----
// Set TRAKT_USER and TRAKT_CLIENT_ID as environment variables on Render / Cloud Run.
const TRAKT_USER = (process.env.TRAKT_USER || '').trim();
const TRAKT_CLIENT_ID = (process.env.TRAKT_CLIENT_ID || '').trim();
const PAGE_SIZE = parseInt(process.env.MAX_ITEMS || '100', 10) || 100;

const GENRES = [
  'Action',
  'Adventure',
  'Animation',
  'Biography',
  'Comedy',
  'Crime',
  'Documentary',
  'Drama',
  'Family',
  'Fantasy',
  'History',
  'Horror',
  'Music',
  'Musical',
  'Mystery',
  'Romance',
  'Sci-Fi',
  'Sport',
  'Thriller',
  'War',
  'Western',
];

const manifest = {
  id: 'community.movielens.foryou',
  version: '1.1.0',
  name: 'MovieLens For You',
  description: 'Personal MovieLens recommendations as a catalog row.',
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
        { name: 'skip', isRequired: false },
      ],
    },
  ],
};

// ---- in-memory cache of line -> meta (or false for known non-movies) ----
let cache = {};
try {
  if (fs.existsSync(CACHE_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      cache = parsed;
    }
  }
} catch (e) {
  console.warn('Could not read cache file, using in-memory cache:', e.message);
  cache = {};
}

function saveCache() {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 1));
  } catch (e) {
    // Cloud filesystems are ephemeral or may not be writable; keep in-memory cache active.
  }
}

function normalizeGenre(g) {
  const s = String(g || '').trim().toLowerCase();
  return s === 'science fiction' ? 'sci-fi' : s;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
  return fetch(url, signal ? { ...options, signal } : options);
}

const inFlight = new Map();

// ---- resolve "Title (Year)" or "tt1234567" to a Cinemeta meta ----
async function resolve(line) {
  if (cache[line] === false) return null; // known not-a-movie (e.g. TV series)
  if (cache[line] && Array.isArray(cache[line].genres)) return cache[line];
  if (inFlight.has(line)) return inFlight.get(line);

  const task = (async () => {
    let meta = null;
    let definitiveMiss = false;

    for (let attempt = 0; attempt < 2 && !meta && !definitiveMiss; attempt++) {
      try {
        if (/^tt\d+$/.test(line)) {
          const r = await fetchWithTimeout(`https://v3-cinemeta.strem.io/meta/movie/${line}.json`);
          if (r.ok) {
            meta = (await r.json()).meta;
            if (!meta) definitiveMiss = true;
          } else if (r.status === 404) {
            definitiveMiss = true;
          }
        } else {
          const m = line.match(/^(.*?)\s*\((\d{4})\)\s*$/);
          const title = m ? m[1] : line;
          const year = m ? m[2] : null;
          const url = `https://v3-cinemeta.strem.io/catalog/movie/top/search=${encodeURIComponent(title)}.json`;
          const r = await fetchWithTimeout(url);
          if (r.ok) {
            const metas = (await r.json()).metas || [];
            meta = (year && metas.find(x => String(x.releaseInfo || x.year || '').startsWith(year))) || metas[0];
            if (!meta) definitiveMiss = true;
          } else if (r.status === 404) {
            definitiveMiss = true;
          }
        }
      } catch (e) {
        if (attempt === 1) console.warn('Fetch error for', line, e.message);
      }
    }

    if (!meta) {
      if (definitiveMiss) {
        cache[line] = false;
        saveCache();
      }
      return null;
    }

    const genres = Array.isArray(meta.genres)
      ? meta.genres
      : Array.isArray(meta.genre)
        ? meta.genre
        : [];

    const slim = {
      id: meta.imdb_id || meta.id,
      type: 'movie',
      name: meta.name,
      poster: meta.poster,
      background: meta.background,
      logo: meta.logo,
      releaseInfo: meta.releaseInfo,
      imdbRating: meta.imdbRating,
      genres,
      genre: genres,
      description: meta.description,
    };
    cache[line] = slim;
    saveCache();
    return slim;
  })().finally(() => {
    inFlight.delete(line);
  });

  inFlight.set(line, task);
  return task;
}

let watchedCache = { at: 0, ids: new Set() };
async function getWatched() {
  if (!TRAKT_USER || !TRAKT_CLIENT_ID) return new Set();
  if (Date.now() - watchedCache.at < 10 * 60 * 1000) return watchedCache.ids;
  try {
    const r = await fetchWithTimeout(`https://api.trakt.tv/users/${encodeURIComponent(TRAKT_USER)}/watched/movies`, {
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'movielens-foryou-addon/1.1.0',
        'trakt-api-version': '2',
        'trakt-api-key': TRAKT_CLIENT_ID,
      },
    });
    if (!r.ok) throw new Error('Trakt HTTP ' + r.status);
    const data = await r.json();
    const ids = new Set(data.map(x => x.movie && x.movie.ids && x.movie.ids.imdb).filter(Boolean));
    watchedCache = { at: Date.now(), ids };
    return ids;
  } catch (e) {
    console.warn('Trakt fetch failed, showing full list:', e.message);
    return watchedCache.ids;
  }
}

function readLines() {
  try {
    return fs.readFileSync(LIST_FILE, 'utf8')
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l && !l.startsWith('#'));
  } catch (e) {
    console.warn('Could not read recommendations.txt:', e.message);
    return [];
  }
}

async function warmCache() {
  const lines = readLines();
  for (let i = 0; i < lines.length; i += 8) {
    const batch = lines.slice(i, i + 8);
    await Promise.all(batch.map(l => resolve(l).catch(() => null)));
  }
  const resolvedCount = Object.values(cache).filter(Boolean).length;
  console.log(`Cache warm complete: ${resolvedCount} movies ready out of ${lines.length} entries.`);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const builder = new addonBuilder(manifest);

builder.defineCatalogHandler(async ({ type, id, extra = {} }) => {
  if (type !== 'movie' || id !== 'movielens-foryou') return { metas: [] };

  const requestedGenre = extra.genre ? normalizeGenre(extra.genre) : null;
  const skip = Math.max(0, parseInt(extra.skip || '0', 10) || 0);
  const targetCount = skip + PAGE_SIZE;

  const watched = await getWatched();
  const lines = readLines().filter(l => !watched.has(l));
  const matched = [];

  for (let i = 0; i < lines.length && matched.length < targetCount; i += 10) {
    const batch = lines.slice(i, i + 10);
    const res = await Promise.all(batch.map(l => resolve(l).catch(() => null)));
    for (const m of res) {
      if (!m || watched.has(m.id)) continue;
      if (requestedGenre) {
        const movieGenres = (m.genres || []).map(normalizeGenre);
        if (!movieGenres.includes(requestedGenre)) continue;
      }
      matched.push(m);
      if (matched.length >= targetCount) break;
    }
  }

  return { metas: matched.slice(skip, skip + PAGE_SIZE), cacheMaxAge: 300 };
});

const addonRouter = getRouter(builder.getInterface());

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const urlPath = (req.url || '/').split('?')[0];
  if ((req.method === 'GET' || req.method === 'HEAD') && (urlPath === '/' || urlPath === '')) {
    const rawProto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim().toLowerCase();
    const proto = rawProto === 'https' ? 'https' : 'http';
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`).split(',')[0].trim();
    const manifestUrl = `${proto}://${host}/manifest.json`;
    const safeManifestUrl = escapeHtml(manifestUrl);
    const traktStatus = TRAKT_USER && TRAKT_CLIENT_ID ? 'Enabled' : 'Not configured';
    const totalEntries = readLines().length;
    const cachedMovies = Object.values(cache).filter(Boolean).length;

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(manifest.name)}</title>
</head>
<body style="font-family: system-ui, -apple-system, sans-serif; max-width: 640px; margin: 48px auto; padding: 0 16px; line-height: 1.6;">
  <h1>${escapeHtml(manifest.name)} <small style="color:#666;">v${escapeHtml(manifest.version)}</small></h1>
  <p>This Stremio addon is live and ready to install in Nuvio or Stremio.</p>
  <p><strong>Manifest URL:</strong><br /><a href="${safeManifestUrl}">${safeManifestUrl}</a></p>
  <p><strong>Catalog JSON:</strong><br /><a href="/catalog/movie/movielens-foryou.json">/catalog/movie/movielens-foryou.json</a></p>
  <p><strong>Test Genre Filter (Drama):</strong><br /><a href="/catalog/movie/movielens-foryou/genre=Drama.json">/catalog/movie/movielens-foryou/genre=Drama.json</a></p>
  <p><strong>List entries:</strong> ${totalEntries} &middot; <strong>Cached movies:</strong> ${cachedMovies} &middot; <strong>Page size:</strong> ${PAGE_SIZE} &middot; <strong>Trakt filter:</strong> ${traktStatus}</p>
</body>
</html>`);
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
