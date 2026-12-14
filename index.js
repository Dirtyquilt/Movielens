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
const MAX_ITEMS = parseInt(process.env.MAX_ITEMS || '60', 10) || 60; // how many movies the row shows

const manifest = {
  id: 'community.movielens.foryou',
  version: '1.0.0',
  name: 'MovieLens For You',
  description: 'Personal MovieLens recommendations as a catalog row.',
  resources: ['catalog'],
  types: ['movie'],
  idPrefixes: ['tt'],
  catalogs: [{ type: 'movie', id: 'movielens-foryou', name: 'MovieLens – For You' }],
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
    console.warn('Could not write cache file, continuing with in-memory cache:', e.message);
  }
}

// ---- resolve "Title (Year)" or "tt1234567" to a Cinemeta meta ----
async function resolve(line) {
  if (cache[line] === false) return null; // known not-a-movie (e.g. TV series)
  if (cache[line]) return cache[line];

  let meta = null;
  let definitiveMiss = false;

  if (/^tt\d+$/.test(line)) {
    const r = await fetch(`https://v3-cinemeta.strem.io/meta/movie/${line}.json`);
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
    const r = await fetch(url);
    if (r.ok) {
      const metas = (await r.json()).metas || [];
      meta = (year && metas.find(x => String(x.releaseInfo || x.year || '').startsWith(year))) || metas[0];
      if (!meta) definitiveMiss = true;
    } else if (r.status === 404) {
      definitiveMiss = true;
    }
  }

  if (!meta) {
    console.warn('Could not resolve:', line);
    if (definitiveMiss) {
      cache[line] = false;
      saveCache();
    }
    return null;
  }

  const slim = {
    id: meta.imdb_id || meta.id,
    type: 'movie',
    name: meta.name,
    poster: meta.poster,
    releaseInfo: meta.releaseInfo,
    description: meta.description,
  };
  cache[line] = slim;
  saveCache();
  return slim;
}

let watchedCache = { at: 0, ids: new Set() };
async function getWatched() {
  if (!TRAKT_USER || !TRAKT_CLIENT_ID) return new Set();
  if (Date.now() - watchedCache.at < 10 * 60 * 1000) return watchedCache.ids;
  try {
    const r = await fetch(`https://api.trakt.tv/users/${encodeURIComponent(TRAKT_USER)}/watched/movies`, {
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'movielens-foryou-addon/1.0.0',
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
    return watchedCache.ids; // last known (or empty)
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

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const builder = new addonBuilder(manifest);

builder.defineCatalogHandler(async ({ type, id }) => {
  if (type !== 'movie' || id !== 'movielens-foryou') return { metas: [] };
  const metas = [];
  const watched = await getWatched();
  // drop watched IDs before any lookup, keep MovieLens order
  const lines = readLines().filter(l => !watched.has(l));
  for (let i = 0; i < lines.length && metas.length < MAX_ITEMS; i += 10) {
    const batch = lines.slice(i, i + 10); // 10 lookups in parallel
    const res = await Promise.all(batch.map(l => resolve(l).catch(() => null)));
    for (const m of res) {
      if (m && !watched.has(m.id) && metas.length < MAX_ITEMS) metas.push(m);
    }
  }
  return { metas, cacheMaxAge: 600 };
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
  <h1>${escapeHtml(manifest.name)}</h1>
  <p>This Stremio addon is live and ready to install in Nuvio or Stremio.</p>
  <p><strong>Manifest URL:</strong><br /><a href="${safeManifestUrl}">${safeManifestUrl}</a></p>
  <p><strong>Catalog JSON:</strong><br /><a href="/catalog/movie/movielens-foryou.json">/catalog/movie/movielens-foryou.json</a></p>
  <p><strong>Trakt watched filter:</strong> ${traktStatus} &middot; <strong>Max items:</strong> ${MAX_ITEMS}</p>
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
});
