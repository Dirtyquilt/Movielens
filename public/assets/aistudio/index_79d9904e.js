const { addonBuilder, serveHTTP } = require('stremio-addon-sdk');
const fs = require('fs');
const path = require('path');

const LIST_FILE = path.join(__dirname, 'recommendations.txt');
const CACHE_FILE = path.join(__dirname, 'resolved-cache.json');
const PORT = process.env.PORT || 7000;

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
const saveCache = () => fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 1));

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
  if (!meta) { console.warn('Could not resolve:', line); return null; }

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
  return fs.readFileSync(LIST_FILE, 'utf8')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'));
}

const builder = new addonBuilder(manifest);

builder.defineCatalogHandler(async ({ type, id }) => {
  if (type !== 'movie' || id !== 'movielens-foryou') return { metas: [] };
  const metas = [];
  for (const line of readLines()) {          // keeps your MovieLens order
    try {
      const m = await resolve(line);
      if (m) metas.push(m);
    } catch (e) { console.warn('Error on', line, e.message); }
  }
  return { metas, cacheMaxAge: 3600 };
});

serveHTTP(builder.getInterface(), { port: PORT });
console.log(`Addon running: http://localhost:${PORT}/manifest.json`);
