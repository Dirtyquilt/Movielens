const { addonBuilder, getRouter } = require('stremio-addon-sdk');
const http = require('http');
const fs = require('fs');
const path = require('path');

const LIST_FILE = path.join(__dirname, 'recommendations.txt');
const CACHE_FILE = path.join(__dirname, 'resolved-cache.json');
const PORT = Number(process.env.PORT) || 8080;
const HOST = '0.0.0.0';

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

// ---- in-memory cache of line -> meta (with best-effort file cache) ----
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
    // On Cloud Run the filesystem is ephemeral or may not be writable; keep in-memory cache active.
    console.warn('Could not write cache file, continuing with in-memory cache:', e.message);
  }
}

// ---- resolve "Title (Year)" or "tt1234567" to a Cinemeta meta ----
async function resolve(line) {
  if (cache[line]) return cache[line];

  let meta = null;
  if (/^tt\d+$/.test(line)) {
    const r = await fetch(`https://v3-cinemeta.strem.io/meta/movie/${line}.json`);
    if (r.ok) meta = (await r.json()).meta;
  } else {
    const m = line.match(/^(.*?)\s*\((\d{4})\)\s*$/);
    const title = m ? m[1] : line;
    const year = m ? m[2] : null;
    const url = `https://v3-cinemeta.strem.io/catalog/movie/top/search=${encodeURIComponent(title)}.json`;
    const r = await fetch(url);
    if (r.ok) {
      const metas = (await r.json()).metas || [];
      meta = (year && metas.find(x => String(x.releaseInfo || x.year || '').startsWith(year))) || metas[0];
    }
  }
  if (!meta) {
    console.warn('Could not resolve:', line);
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

// Resolve with bounded concurrency while strictly preserving MovieLens list order.
async function resolveAllInOrder(lines, concurrency = 5) {
  const results = new Array(lines.length).fill(null);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < lines.length) {
      const idx = nextIndex++;
      const line = lines[idx];
      try {
        results[idx] = await resolve(line);
      } catch (e) {
        console.warn('Error on', line, e.message);
      }
    }
  }

  const workerCount = Math.min(concurrency, lines.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results.filter(Boolean);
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
  const lines = readLines();
  const metas = await resolveAllInOrder(lines);
  return { metas, cacheMaxAge: 3600 };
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
