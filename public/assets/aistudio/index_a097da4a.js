const { addonBuilder, serveHTTP } = require('stremio-addon-sdk');
const fs = require('fs');
const path = require('path');

const LIST_FILE = path.join(__dirname, 'recommendations.txt');
const CACHE_FILE = path.join(__dirname, 'resolved-cache.json');
const PORT = process.env.PORT || 7000;

// ---- Trakt (optional): hides movies you've already watched ----
// Set these as environment variables, or paste the values between the quotes.
const TRAKT_USER = process.env.TRAKT_USER || '';
const TRAKT_CLIENT_ID = process.env.TRAKT_CLIENT_ID || '';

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

// ---- cache of line -> meta ----
let cache = {};
try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch (_) {}
const saveCache = () => { try { fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 1)); } catch (_) {} };
const MAX_ITEMS = parseInt(process.env.MAX_ITEMS || '60', 10); // how many movies the row shows

// ---- resolve "Title (Year)" or "tt1234567" to a Cinemeta meta ----
async function resolve(line) {
  if (cache[line] === false) return null;   // known not-a-movie (e.g. TV series)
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
  if (!meta) { console.warn('Could not resolve:', line); cache[line] = false; saveCache(); return null; }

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
  return fs.readFileSync(LIST_FILE, 'utf8')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'));
}

const builder = new addonBuilder(manifest);

builder.defineCatalogHandler(async ({ type, id }) => {
  if (type !== 'movie' || id !== 'movielens-foryou') return { metas: [] };
  const metas = [];
  const watched = await getWatched();
  // drop watched IDs before any lookup, keep MovieLens order
  const lines = readLines().filter(l => !watched.has(l));
  for (let i = 0; i < lines.length && metas.length < MAX_ITEMS; i += 10) {
    const batch = lines.slice(i, i + 10);                     // 10 lookups in parallel
    const res = await Promise.all(batch.map(l => resolve(l).catch(() => null)));
    for (const m of res) {
      if (m && !watched.has(m.id) && metas.length < MAX_ITEMS) metas.push(m);
    }
  }
  return { metas, cacheMaxAge: 600 };
});

serveHTTP(builder.getInterface(), { port: PORT });
console.log(`Addon running: http://localhost:${PORT}/manifest.json`);
