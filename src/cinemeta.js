const fs = require('fs');
const { fetchWithTimeout, formatPredictionBadge } = require('./utils');

function createCinemetaClient(cacheFile) {
  let cache = {};
  try {
    if (cacheFile && fs.existsSync(cacheFile)) {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        cache = parsed;
      }
    }
  } catch (e) {
    console.warn('Could not read cache file, using in-memory cache:', e.message);
    cache = {};
  }

  const inFlight = new Map();

  function saveCache() {
    if (!cacheFile) return;
    try {
      fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 1));
    } catch (_) {
      // Cloud filesystems are ephemeral or may be read-only; keep in-memory cache working.
    }
  }

  async function resolve(lineOrId) {
    const key = String(lineOrId || '').trim();
    if (!key) return null;
    if (cache[key] === false) return null; // known non-movie (e.g. TV series)
    if (cache[key] && Array.isArray(cache[key].genres)) return cache[key];
    if (inFlight.has(key)) return inFlight.get(key);

    const task = (async () => {
      let meta = null;
      let definitiveMiss = false;

      for (let attempt = 0; attempt < 2 && !meta && !definitiveMiss; attempt++) {
        try {
          if (/^tt\d+$/.test(key)) {
            const r = await fetchWithTimeout(`https://v3-cinemeta.strem.io/meta/movie/${key}.json`);
            if (r.ok) {
              meta = (await r.json()).meta;
              if (!meta) definitiveMiss = true;
            } else if (r.status === 404) {
              definitiveMiss = true;
            }
          } else {
            const m = key.match(/^(.*?)\s*\((\d{4})\)\s*$/);
            const title = m ? m[1] : key;
            const year = m ? m[2] : null;
            const url = `https://v3-cinemeta.strem.io/catalog/movie/top/search=${encodeURIComponent(title)}.json`;
            const r = await fetchWithTimeout(url);
            if (r.ok) {
              const metas = (await r.json()).metas || [];
              meta =
                (year && metas.find(x => String(x.releaseInfo || x.year || '').startsWith(year))) ||
                metas[0];
              if (!meta) definitiveMiss = true;
            } else if (r.status === 404) {
              definitiveMiss = true;
            }
          }
        } catch (e) {
          if (attempt === 1) console.warn('Cinemeta fetch error for', key, e.message);
        }
      }

      if (!meta) {
        if (definitiveMiss) {
          cache[key] = false;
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
        description: meta.description || '',
      };

      cache[key] = slim;
      saveCache();
      return slim;
    })().finally(() => {
      inFlight.delete(key);
    });

    inFlight.set(key, task);
    return task;
  }

  function enrichWithPrediction(baseMeta, entry) {
    if (!baseMeta) return null;
    const badge = formatPredictionBadge(entry && entry.predictedRating);
    if (!badge) return baseMeta;

    const desc = baseMeta.description ? `${badge}\n\n${baseMeta.description}` : badge;
    return {
      ...baseMeta,
      description: desc,
    };
  }

  function getCachedCount() {
    return Object.values(cache).filter(Boolean).length;
  }

  return {
    resolve,
    enrichWithPrediction,
    getCachedCount,
  };
}

module.exports = { createCinemetaClient };
