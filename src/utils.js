const crypto = require('crypto');
const fs = require('fs');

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

const MOVIELENS_GENRE_MAP = {
  action: 'action',
  adventure: 'adventure',
  animation: 'animation',
  comedy: 'comedy',
  crime: 'crime',
  documentary: 'documentary',
  drama: 'drama',
  family: 'children',
  fantasy: 'fantasy',
  horror: 'horror',
  musical: 'musical',
  mystery: 'mystery',
  romance: 'romance',
  'sci-fi': 'sci-fi',
  'science fiction': 'sci-fi',
  thriller: 'thriller',
  war: 'war',
  western: 'western',
};

function normalizeGenre(g) {
  const s = String(g || '').trim().toLowerCase();
  if (s === 'science fiction') return 'sci-fi';
  if (s === 'children') return 'family';
  return s;
}

function toMovieLensGenre(g) {
  const key = String(g || '').trim().toLowerCase();
  return MOVIELENS_GENRE_MAP[key] || null;
}

function normalizeImdbId(raw) {
  if (!raw) return null;
  const str = String(raw).trim();
  if (/^tt\d+$/.test(str)) return str;
  if (/^\d+$/.test(str)) return `tt${str.padStart(7, '0')}`;
  return null;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
  return fetch(url, signal ? { ...options, signal } : options);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function readJsonBody(req, maxBytes = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (_) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function formatPredictionBadge(predictedRating) {
  if (typeof predictedRating !== 'number' || Number.isNaN(predictedRating) || predictedRating <= 0) {
    return '';
  }
  return `★ ${predictedRating.toFixed(1)} / 5 predicted for you on MovieLens`;
}

// Reads recommendations.txt and pairs preceding "# Title (Year)" comments with tt-IDs
// so fallback search works cleanly by movie title as well as IMDb ID.
function readRecommendationEntries(listFile) {
  try {
    const rawLines = fs.readFileSync(listFile, 'utf8').split(/\r?\n/);
    const entries = [];
    let pendingLabel = null;

    for (const raw of rawLines) {
      const line = raw.trim();
      if (!line) {
        pendingLabel = null;
        continue;
      }
      if (line.startsWith('#')) {
        const label = line.replace(/^#+\s*/, '').trim();
        if (label && !label.toLowerCase().startsWith('exported from') && !label.startsWith('---')) {
          pendingLabel = label;
        }
        continue;
      }

      const imdbId = normalizeImdbId(line);
      const label = pendingLabel || (imdbId ? null : line);
      pendingLabel = null;

      let title = label;
      let year = null;
      if (label) {
        const match = label.match(/^(.*?)\s*\((\d{4})\)\s*$/);
        if (match) {
          title = match[1].trim();
          year = match[2];
        }
      }

      entries.push({
        rawLine: line,
        imdbId,
        movieLensId: null,
        title: title || line,
        year,
        predictedRating: null,
        userRating: null,
      });
    }
    return entries;
  } catch (e) {
    console.warn('Could not read recommendations.txt:', e.message);
    return [];
  }
}

module.exports = {
  GENRES,
  normalizeGenre,
  toMovieLensGenre,
  normalizeImdbId,
  fetchWithTimeout,
  escapeHtml,
  safeEqual,
  readJsonBody,
  formatPredictionBadge,
  readRecommendationEntries,
};
