const crypto = require('crypto');
const { escapeHtml, safeEqual, readJsonBody } = require('./utils');

const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_UNLOCK_FAILURES = 10;

function createCompanion({ manifest, movielens, trakt, cinemeta, getFallbackCount, pageSize }) {
  const tokens = new Map(); // token -> expiresAt
  const failedAttempts = new Map(); // ip -> { count, resetAt }

  const getPasscode = () => (process.env.RATING_PASSCODE || '').trim();

  function getClientIp(req) {
    const fwd = req.headers['x-forwarded-for'];
    if (fwd) return String(fwd).split(',')[0].trim();
    return (req.socket && req.socket.remoteAddress) || 'unknown';
  }

  function isRateLimited(ip) {
    const rec = failedAttempts.get(ip);
    if (!rec) return false;
    if (Date.now() > rec.resetAt) {
      failedAttempts.delete(ip);
      return false;
    }
    return rec.count >= MAX_UNLOCK_FAILURES;
  }

  function recordUnlockFailure(ip) {
    const now = Date.now();
    const rec = failedAttempts.get(ip);
    if (!rec || now > rec.resetAt) {
      failedAttempts.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    } else {
      rec.count += 1;
    }
  }

  function issueToken() {
    // Prune expired tokens opportunistically
    const now = Date.now();
    for (const [k, exp] of tokens.entries()) {
      if (exp <= now) tokens.delete(k);
    }
    const token = crypto.randomBytes(32).toString('hex');
    tokens.set(token, now + TOKEN_TTL_MS);
    return token;
  }

  function verifyBearer(req) {
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ')) return false;
    const token = auth.slice(7).trim();
    if (!token) return false;
    const exp = tokens.get(token);
    if (!exp || exp <= Date.now()) {
      tokens.delete(token);
      return false;
    }
    return true;
  }

  function sendJson(res, status, payload) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(payload));
  }

  function buildManifestUrl(req, port) {
    const rawProto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim().toLowerCase();
    const proto = rawProto === 'https' ? 'https' : 'http';
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || `localhost:${port}`).split(',')[0].trim();
    return `${proto}://${host}/manifest.json`;
  }

  function renderStatusPage(req, res, port) {
    const manifestUrl = buildManifestUrl(req, port);
    const safeManifestUrl = escapeHtml(manifestUrl);
    const mlStatus = movielens.getStatus();
    const trStatus = trakt.getStatus();
    const fallbackEntries = getFallbackCount();
    const cachedMovies = cinemeta.getCachedCount();
    const passcodeSet = Boolean(getPasscode());

    const syncLabel = !mlStatus.configured
      ? 'File Fallback (recommendations.txt)'
      : mlStatus.connected
        ? 'Live MovieLens Sync'
        : mlStatus.lastError
          ? 'Fallback Active (MovieLens check needed)'
          : 'Live MovieLens Configured';

    const syncClass = mlStatus.connected ? 'badge-ok' : mlStatus.configured ? 'badge-warn' : 'badge-neutral';
    const traktLabel = trStatus.configured ? `Enabled (${trStatus.watchedCount} watched)` : 'Not configured';
    const rateLabel = passcodeSet && mlStatus.configured ? 'Ready' : 'Needs Render env vars';

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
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
  <style>
    :root { --bg:#0b0d12; --surface:#151922; --border:#252b3b; --text:#f3f4f6; --muted:#9ca3af; --accent:#f5c518; --primary:#6366f1; --ok:#22c55e; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: system-ui, -apple-system, sans-serif; background:var(--bg); color:var(--text); line-height:1.5; padding:24px 16px 48px; }
    .wrap { max-width:580px; margin:0 auto; }
    .card { background:var(--surface); border:1px solid var(--border); border-radius:14px; padding:18px; margin-bottom:14px; }
    h1 { margin:0 0 4px; font-size:22px; display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
    .ver { font-size:12px; padding:2px 8px; border-radius:999px; background:#1f2536; color:var(--muted); font-weight:600; }
    p { margin:0 0 12px; color:var(--muted); font-size:14px; }
    .pills { display:flex; flex-wrap:wrap; gap:8px; margin-top:10px; }
    .pill { font-size:12px; padding:5px 10px; border-radius:999px; border:1px solid var(--border); background:#10141d; color:var(--text); }
    .badge-ok { border-color:rgba(34,197,94,.4); color:#86efac; }
    .badge-warn { border-color:rgba(245,197,24,.4); color:#fde047; }
    .badge-neutral { color:var(--muted); }
    .urlbox { background:#0d1017; border:1px solid var(--border); border-radius:10px; padding:12px; word-break:break-all; font-size:13px; color:#e5e7eb; margin:8px 0 12px; }
    .btn { display:inline-flex; align-items:center; justify-content:center; min-height:44px; padding:10px 16px; border-radius:10px; font-weight:600; font-size:14px; text-decoration:none; border:0; cursor:pointer; }
    .btn-primary { background:var(--primary); color:#fff; }
    .btn-gold { background:var(--accent); color:#111; }
    .btn-ghost { background:#1c2230; color:var(--text); border:1px solid var(--border); }
    .row { display:flex; flex-wrap:wrap; gap:10px; }
    .links a { color:#93c5fd; text-decoration:none; font-size:13px; display:block; padding:5px 0; }
    .links a:hover { text-decoration:underline; }
    .label { font-size:12px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); font-weight:700; margin-bottom:6px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <h1>${escapeHtml(manifest.name)} <span class="ver">v${escapeHtml(manifest.version)}</span></h1>
      <p>Stremio-compatible MovieLens addon for Nuvio with predicted ratings, global search, genre filtering, and 1-tap rating sync.</p>
      <div class="pills">
        <span class="pill ${syncClass}">Sync: ${escapeHtml(syncLabel)}</span>
        <span class="pill">Trakt: ${escapeHtml(traktLabel)}</span>
        <span class="pill">1-Tap Rater: ${escapeHtml(rateLabel)}</span>
        <span class="pill">Fallback list: ${fallbackEntries}</span>
        <span class="pill">Cached metas: ${cachedMovies}</span>
        <span class="pill">Page size: ${pageSize}</span>
      </div>
    </div>

    <div class="card">
      <div class="label">Nuvio / Stremio Manifest URL</div>
      <div class="urlbox" id="manifestUrl">${safeManifestUrl}</div>
      <div class="row">
        <button class="btn btn-primary" type="button" id="copyBtn">Copy Manifest URL</button>
        <a class="btn btn-gold" href="/rate">Open 1-Tap Rater</a>
      </div>
    </div>

    <div class="card links">
      <div class="label">Quick Endpoint Checks</div>
      <a href="/manifest.json">/manifest.json</a>
      <a href="/catalog/movie/movielens-foryou.json">/catalog/movie/movielens-foryou.json</a>
      <a href="/catalog/movie/movielens-foryou/genre=Drama.json">/catalog/movie/movielens-foryou/genre=Drama.json</a>
      <a href="/catalog/movie/movielens-foryou/search=Inception.json">/catalog/movie/movielens-foryou/search=Inception.json</a>
    </div>
  </div>
  <script>
    document.getElementById('copyBtn').addEventListener('click', function () {
      var text = document.getElementById('manifestUrl').textContent;
      var btn = this;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          btn.textContent = 'Copied!';
          setTimeout(function () { btn.textContent = 'Copy Manifest URL'; }, 1800);
        });
      }
    });
  </script>
</body>
</html>`);
  }

  function renderRatePage(req, res) {
    const mlConfigured = movielens.isConfigured();
    const traktConfigured = trakt.isConfigured();
    const passcodeConfigured = Boolean(getPasscode());

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Rate on MovieLens</title>
  <style>
    :root { --bg:#0b0d12; --surface:#151922; --border:#252b3b; --text:#f3f4f6; --muted:#9ca3af; --accent:#f5c518; --primary:#6366f1; --ok:#22c55e; --danger:#ef4444; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: system-ui, -apple-system, sans-serif; background:var(--bg); color:var(--text); line-height:1.45; padding:16px 14px 64px; }
    .wrap { max-width:560px; margin:0 auto; }
    header { display:flex; align-items:center; justify-content:space-between; gap:10px; margin-bottom:14px; }
    header h1 { margin:0; font-size:20px; }
    header a { color:#93c5fd; font-size:13px; text-decoration:none; }
    .card { background:var(--surface); border:1px solid var(--border); border-radius:14px; padding:16px; margin-bottom:12px; }
    .muted { color:var(--muted); font-size:13px; }
    .input-row { display:flex; gap:8px; }
    input[type="password"], input[type="search"] { flex:1; min-height:46px; padding:10px 12px; border-radius:10px; border:1px solid var(--border); background:#0d1017; color:var(--text); font-size:15px; }
    .btn { min-height:46px; padding:10px 16px; border-radius:10px; border:0; font-weight:600; font-size:14px; cursor:pointer; }
    .btn-primary { background:var(--primary); color:#fff; }
    .btn-ghost { background:#1c2230; color:var(--text); border:1px solid var(--border); }
    .tabs { display:flex; gap:8px; margin-bottom:12px; }
    .tab { flex:1; min-height:44px; border-radius:10px; border:1px solid var(--border); background:#11151f; color:var(--muted); font-weight:600; font-size:14px; cursor:pointer; }
    .tab.active { background:var(--primary); border-color:var(--primary); color:#fff; }
    .toast { position:fixed; bottom:16px; left:50%; transform:translateX(-50%); background:#162032; border:1px solid var(--border); color:var(--text); padding:10px 16px; border-radius:999px; font-size:13px; font-weight:600; box-shadow:0 8px 24px rgba(0,0,0,.5); z-index:99; display:none; max-width:92vw; text-align:center; }
    .movie { display:flex; gap:12px; }
    .poster { width:64px; height:96px; border-radius:8px; object-fit:cover; background:#1f2536; flex-shrink:0; }
    .m-body { flex:1; min-width:0; }
    .m-title { font-weight:700; font-size:15px; margin:0 0 3px; }
    .m-meta { font-size:12px; color:var(--muted); margin-bottom:8px; display:flex; flex-wrap:wrap; gap:6px; align-items:center; }
    .pred { color:var(--accent); font-weight:600; font-variant-numeric:tabular-nums; }
    .saved { color:var(--ok); font-weight:600; }
    .stars { display:flex; flex-wrap:wrap; gap:6px; margin-top:6px; }
    .star-btn { min-width:44px; min-height:44px; padding:6px 8px; border-radius:10px; border:1px solid var(--border); background:#10141d; color:var(--text); font-weight:700; font-size:13px; cursor:pointer; font-variant-numeric:tabular-nums; }
    .star-btn.active { background:var(--accent); color:#111; border-color:var(--accent); }
    .star-btn.hide-btn { color:#fca5a5; font-weight:600; }
    .star-btn:disabled { opacity:.5; cursor:default; }
    .half-toggle { display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:10px; font-size:13px; color:var(--muted); }
    .hidden { display:none !important; }
    code { background:#0d1017; padding:2px 6px; border-radius:6px; font-size:12px; color:#e5e7eb; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>MovieLens 1-Tap Rater</h1>
      <a href="/">← Status</a>
    </header>

    ${!mlConfigured || !passcodeConfigured ? `
    <div class="card">
      <div class="m-title">Finish Render Environment Setup</div>
      <p class="muted" style="margin:6px 0 10px;">To submit ratings safely to MovieLens from your phone, add these variables in your Render dashboard under <strong>Environment</strong>:</p>
      <div class="muted">
        ${!mlConfigured ? '• <code>MOVIELENS_USER</code> &amp; <code>MOVIELENS_PASS</code> (your MovieLens login)<br />' : ''}
        ${!passcodeConfigured ? '• <code>RATING_PASSCODE</code> (a short personal passcode to unlock this page)<br />' : ''}
        ${!traktConfigured ? '• Optional: <code>TRAKT_USER</code> &amp; <code>TRAKT_CLIENT_ID</code> (to list recently watched Nuvio movies)' : ''}
      </div>
    </div>
    ` : `
    <div class="card" id="lockCard">
      <div class="m-title" style="margin-bottom:6px;">Unlock Rating Actions</div>
      <p class="muted" style="margin:0 0 12px;">Enter your personal Render passcode to view your unrated Trakt movies and send ratings to MovieLens.</p>
      <form id="unlockForm" class="input-row">
        <input id="passInput" type="password" placeholder="Passcode" autocomplete="current-password" required />
        <button class="btn btn-primary" type="submit" id="unlockBtn">Unlock</button>
      </form>
      <div id="unlockError" class="muted" style="color:#fca5a5; margin-top:8px;"></div>
    </div>

    <div id="appArea" class="hidden">
      <div class="tabs">
        <button type="button" class="tab active" id="tabWatched">Recently Watched</button>
        <button type="button" class="tab" id="tabSearch">Search MovieLens</button>
      </div>

      <div class="card half-toggle">
        <label style="display:flex; align-items:center; gap:8px; cursor:pointer;">
          <input type="checkbox" id="halfStarToggle" />
          <span>Show half-star buttons (0.5 – 4.5)</span>
        </label>
        <button type="button" class="btn btn-ghost" id="refreshBtn" style="min-height:36px; padding:6px 12px; font-size:12px;">Refresh</button>
      </div>

      <div id="watchedPane">
        <div id="watchedStatus" class="muted" style="margin-bottom:10px;">Loading recently watched movies...</div>
        <div id="watchedList"></div>
      </div>

      <div id="searchPane" class="hidden">
        <div class="card">
          <form id="searchForm" class="input-row">
            <input id="searchInput" type="search" placeholder="Search any movie on MovieLens..." required />
            <button class="btn btn-primary" type="submit" id="searchBtn">Search</button>
          </form>
        </div>
        <div id="searchStatus" class="muted" style="margin-bottom:10px;"></div>
        <div id="searchList"></div>
      </div>
    </div>
    `}
  </div>
  <div id="toast" class="toast"></div>

  <script>
    (function () {
      var authToken = null;
      var showHalfStars = false;
      var lastWatchedItems = [];
      var lastSearchItems = [];

      var lockCard = document.getElementById('lockCard');
      var appArea = document.getElementById('appArea');
      if (!lockCard || !appArea) return;

      var unlockForm = document.getElementById('unlockForm');
      var passInput = document.getElementById('passInput');
      var unlockBtn = document.getElementById('unlockBtn');
      var unlockError = document.getElementById('unlockError');
      var tabWatched = document.getElementById('tabWatched');
      var tabSearch = document.getElementById('tabSearch');
      var watchedPane = document.getElementById('watchedPane');
      var searchPane = document.getElementById('searchPane');
      var watchedStatus = document.getElementById('watchedStatus');
      var watchedList = document.getElementById('watchedList');
      var searchForm = document.getElementById('searchForm');
      var searchInput = document.getElementById('searchInput');
      var searchStatus = document.getElementById('searchStatus');
      var searchList = document.getElementById('searchList');
      var halfStarToggle = document.getElementById('halfStarToggle');
      var refreshBtn = document.getElementById('refreshBtn');
      var toastEl = document.getElementById('toast');
      var toastTimer = null;

      function showToast(msg) {
        toastEl.textContent = msg;
        toastEl.style.display = 'block';
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { toastEl.style.display = 'none'; }, 2400);
      }

      function safePosterUrl(url) {
        if (!url || typeof url !== 'string') return '';
        return /^https?:\\/\\//i.test(url) ? url : '';
      }

      function apiFetch(url, options) {
        options = options || {};
        options.headers = Object.assign({}, options.headers || {}, {
          Authorization: 'Bearer ' + authToken,
        });
        return fetch(url, options).then(function (r) {
          return r.json().then(function (data) {
            if (!r.ok) throw new Error((data && data.error) || ('HTTP ' + r.status));
            return data;
          });
        });
      }

      function buildMovieCard(item) {
        var card = document.createElement('div');
        card.className = 'card';

        var row = document.createElement('div');
        row.className = 'movie';

        var posterSrc = safePosterUrl(item.poster);
        if (posterSrc) {
          var img = document.createElement('img');
          img.className = 'poster';
          img.src = posterSrc;
          img.alt = item.title || 'Movie poster';
          img.loading = 'lazy';
          row.appendChild(img);
        }

        var body = document.createElement('div');
        body.className = 'm-body';

        var titleEl = document.createElement('div');
        titleEl.className = 'm-title';
        titleEl.textContent = (item.title || 'Untitled') + (item.year ? ' (' + item.year + ')' : '');
        body.appendChild(titleEl);

        var metaEl = document.createElement('div');
        metaEl.className = 'm-meta';

        var statusSpan = document.createElement('span');
        if (item.userRating === -1) {
          statusSpan.className = 'saved';
          statusSpan.textContent = 'Hidden on MovieLens';
        } else if (typeof item.userRating === 'number' && item.userRating > 0) {
          statusSpan.className = 'saved';
          statusSpan.textContent = 'Rated ' + item.userRating + ' ★';
        } else if (typeof item.predictedRating === 'number' && item.predictedRating > 0) {
          statusSpan.className = 'pred';
          statusSpan.textContent = 'Predicted ' + item.predictedRating.toFixed(1) + ' ★';
        } else {
          statusSpan.textContent = 'Unrated on MovieLens';
        }
        metaEl.appendChild(statusSpan);

        if (item.lastWatchedAt) {
          var dt = new Date(item.lastWatchedAt);
          if (!isNaN(dt.getTime())) {
            var watchedSpan = document.createElement('span');
            watchedSpan.textContent = '• Watched ' + dt.toLocaleDateString();
            metaEl.appendChild(watchedSpan);
          }
        }
        body.appendChild(metaEl);

        if (!item.movieLensId) {
          var note = document.createElement('div');
          note.className = 'muted';
          note.textContent = 'Not matched on MovieLens yet — try Search MovieLens.';
          body.appendChild(note);
        } else {
          var starsWrap = document.createElement('div');
          starsWrap.className = 'stars';

          var values = showHalfStars
            ? [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5]
            : [1, 2, 3, 4, 5];

          var buttons = [];

          function submitAction(ratingVal, btnClicked) {
            buttons.forEach(function (b) { b.disabled = true; });
            statusSpan.textContent = 'Saving...';
            apiFetch('/api/rate', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                movieId: item.movieLensId,
                action: ratingVal === -1 ? 'hide' : 'rate',
                rating: ratingVal === -1 ? undefined : ratingVal,
              }),
            })
              .then(function () {
                item.userRating = ratingVal;
                buttons.forEach(function (b) {
                  b.disabled = false;
                  b.classList.remove('active');
                });
                btnClicked.classList.add('active');
                statusSpan.className = 'saved';
                statusSpan.textContent = ratingVal === -1 ? 'Hidden on MovieLens' : 'Saved ' + ratingVal + ' ★';
                showToast(ratingVal === -1 ? 'Hidden on MovieLens' : 'Saved ' + ratingVal + ' ★ to MovieLens');
              })
              .catch(function (err) {
                buttons.forEach(function (b) { b.disabled = false; });
                statusSpan.textContent = 'Error: ' + err.message;
                showToast('Failed: ' + err.message);
              });
          }

          values.forEach(function (val) {
            var b = document.createElement('button');
            b.type = 'button';
            b.className = 'star-btn' + (item.userRating === val ? ' active' : '');
            b.textContent = val + '★';
            b.addEventListener('click', function () { submitAction(val, b); });
            buttons.push(b);
            starsWrap.appendChild(b);
          });

          var hideBtn = document.createElement('button');
          hideBtn.type = 'button';
          hideBtn.className = 'star-btn hide-btn' + (item.userRating === -1 ? ' active' : '');
          hideBtn.textContent = 'Hide';
          hideBtn.addEventListener('click', function () { submitAction(-1, hideBtn); });
          buttons.push(hideBtn);
          starsWrap.appendChild(hideBtn);

          body.appendChild(starsWrap);
        }

        row.appendChild(body);
        card.appendChild(row);
        return card;
      }

      function renderList(container, items) {
        container.textContent = '';
        items.forEach(function (item) {
          container.appendChild(buildMovieCard(item));
        });
      }

      function loadWatched(force) {
        watchedStatus.textContent = 'Syncing Trakt history with MovieLens...';
        watchedList.textContent = '';
        apiFetch('/api/unrated' + (force ? '?refresh=1' : ''))
          .then(function (data) {
            lastWatchedItems = data.items || [];
            if (!data.traktConfigured) {
              watchedStatus.textContent = 'Trakt is not configured yet — use the Search MovieLens tab to rate any movie.';
              return;
            }
            if (!lastWatchedItems.length) {
              watchedStatus.textContent = 'No recently watched movies found on Trakt.';
              return;
            }
            var unratedCount = lastWatchedItems.filter(function (x) { return !(x.userRating > 0) && x.userRating !== -1; }).length;
            watchedStatus.textContent = unratedCount + ' unrated out of ' + lastWatchedItems.length + ' recently watched movies.';
            renderList(watchedList, lastWatchedItems);
          })
          .catch(function (err) {
            watchedStatus.textContent = 'Could not load watched movies: ' + err.message;
          });
      }

      unlockForm.addEventListener('submit', function (e) {
        e.preventDefault();
        unlockError.textContent = '';
        unlockBtn.disabled = true;
        fetch('/api/unlock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ passcode: passInput.value }),
        })
          .then(function (r) {
            return r.json().then(function (data) {
              if (!r.ok) throw new Error((data && data.error) || 'Invalid passcode');
              return data;
            });
          })
          .then(function (data) {
            authToken = data.token;
            passInput.value = '';
            lockCard.classList.add('hidden');
            appArea.classList.remove('hidden');
            loadWatched(false);
          })
          .catch(function (err) {
            unlockError.textContent = err.message;
          })
          .finally(function () {
            unlockBtn.disabled = false;
          });
      });

      tabWatched.addEventListener('click', function () {
        tabWatched.classList.add('active');
        tabSearch.classList.remove('active');
        watchedPane.classList.remove('hidden');
        searchPane.classList.add('hidden');
      });

      tabSearch.addEventListener('click', function () {
        tabSearch.classList.add('active');
        tabWatched.classList.remove('active');
        searchPane.classList.remove('hidden');
        watchedPane.classList.add('hidden');
        searchInput.focus();
      });

      halfStarToggle.addEventListener('change', function () {
        showHalfStars = Boolean(halfStarToggle.checked);
        renderList(watchedList, lastWatchedItems);
        renderList(searchList, lastSearchItems);
      });

      refreshBtn.addEventListener('click', function () {
        if (!watchedPane.classList.contains('hidden')) {
          loadWatched(true);
        }
      });

      searchForm.addEventListener('submit', function (e) {
        e.preventDefault();
        var q = searchInput.value.trim();
        if (!q) return;
        searchStatus.textContent = 'Searching MovieLens...';
        searchList.textContent = '';
        apiFetch('/api/search?q=' + encodeURIComponent(q))
          .then(function (data) {
            lastSearchItems = data.items || [];
            searchStatus.textContent = lastSearchItems.length
              ? 'Found ' + lastSearchItems.length + ' movies on MovieLens.'
              : 'No matches found on MovieLens.';
            renderList(searchList, lastSearchItems);
          })
          .catch(function (err) {
            searchStatus.textContent = 'Search failed: ' + err.message;
          });
      });
    })();
  </script>
</body>
</html>`);
  }

  async function handleApi(req, res, urlObj) {
    const pathname = urlObj.pathname;

    // 1. Passcode unlock -> issues in-memory Bearer token
    if (req.method === 'POST' && pathname === '/api/unlock') {
      const configuredPasscode = getPasscode();
      if (!configuredPasscode) {
        sendJson(res, 503, { error: 'RATING_PASSCODE is not configured on the server.' });
        return true;
      }

      const ip = getClientIp(req);
      if (isRateLimited(ip)) {
        sendJson(res, 429, { error: 'Too many failed attempts. Try again in 15 minutes.' });
        return true;
      }

      try {
        const body = await readJsonBody(req);
        if (!safeEqual(body && body.passcode, configuredPasscode)) {
          recordUnlockFailure(ip);
          sendJson(res, 401, { error: 'Incorrect passcode.' });
          return true;
        }
        failedAttempts.delete(ip);
        sendJson(res, 200, { token: issueToken() });
      } catch (e) {
        sendJson(res, 400, { error: e.message });
      }
      return true;
    }

    // All remaining /api/* routes require a valid Bearer token
    if (!verifyBearer(req)) {
      sendJson(res, 401, { error: 'Unauthorized. Please unlock with your passcode.' });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/unrated') {
      if (!movielens.isConfigured()) {
        sendJson(res, 503, { error: 'MovieLens credentials are not configured on the server.' });
        return true;
      }

      const forceRefresh = urlObj.searchParams.get('refresh') === '1';
      if (forceRefresh) movielens.clearCaches();

      if (!trakt.isConfigured()) {
        sendJson(res, 200, { traktConfigured: false, items: [] });
        return true;
      }

      try {
        const recent = await trakt.getRecentWatched(25, forceRefresh);
        const enriched = [];

        for (let i = 0; i < recent.length; i += 5) {
          const batch = recent.slice(i, i + 5);
          const batchRes = await Promise.all(
            batch.map(async m => {
              const [mlMatch, meta] = await Promise.all([
                movielens.lookupMovie(m.imdbId, m.title, m.year).catch(() => null),
                m.imdbId ? cinemeta.resolve(m.imdbId).catch(() => null) : Promise.resolve(null),
              ]);
              return {
                imdbId: m.imdbId,
                movieLensId: mlMatch ? mlMatch.movieLensId : null,
                title: (mlMatch && mlMatch.title) || m.title,
                year: (mlMatch && mlMatch.year) || m.year,
                poster: meta ? meta.poster : null,
                predictedRating: mlMatch ? mlMatch.predictedRating : null,
                userRating: mlMatch ? mlMatch.userRating : null,
                lastWatchedAt: m.lastWatchedAt,
              };
            })
          );
          enriched.push(...batchRes);
        }

        // Put unrated movies first (preserving recent watch order within each group)
        enriched.sort((a, b) => {
          const aRated = (typeof a.userRating === 'number' && a.userRating > 0) || a.userRating === -1 ? 1 : 0;
          const bRated = (typeof b.userRating === 'number' && b.userRating > 0) || b.userRating === -1 ? 1 : 0;
          return aRated - bRated;
        });

        sendJson(res, 200, { traktConfigured: true, items: enriched });
      } catch (e) {
        sendJson(res, 502, { error: e.message || 'Failed to sync Trakt and MovieLens' });
      }
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/search') {
      if (!movielens.isConfigured()) {
        sendJson(res, 503, { error: 'MovieLens credentials are not configured on the server.' });
        return true;
      }

      const q = String(urlObj.searchParams.get('q') || '').trim();
      if (!q || q.length > 120) {
        sendJson(res, 400, { error: 'Provide a search query (1–120 characters).' });
        return true;
      }

      try {
        const { entries } = await movielens.searchMovies(q, 1);
        const top = entries.slice(0, 15);
        const items = await Promise.all(
          top.map(async e => {
            const meta = e.imdbId ? await cinemeta.resolve(e.imdbId).catch(() => null) : null;
            return {
              imdbId: e.imdbId,
              movieLensId: e.movieLensId,
              title: e.title,
              year: e.year,
              poster: meta ? meta.poster : null,
              predictedRating: e.predictedRating,
              userRating: e.userRating,
            };
          })
        );
        sendJson(res, 200, { items });
      } catch (e) {
        sendJson(res, 502, { error: e.message || 'MovieLens search failed' });
      }
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/rate') {
      if (!movielens.isConfigured()) {
        sendJson(res, 503, { error: 'MovieLens credentials are not configured on the server.' });
        return true;
      }

      try {
        const body = await readJsonBody(req);
        const movieId = Number(body && body.movieId);
        const action = String((body && body.action) || 'rate');
        const rating = action === 'hide' ? -1 : Number(body && body.rating);

        const result = await movielens.rateMovie(movieId, rating);
        sendJson(res, 200, { ok: true, ...result });
      } catch (e) {
        const status = /Invalid|Rating must/.test(e.message) ? 400 : 502;
        sendJson(res, status, { error: e.message });
      }
      return true;
    }

    sendJson(res, 404, { error: 'API route not found' });
    return true;
  }

  return {
    renderStatusPage,
    renderRatePage,
    handleApi,
  };
}

module.exports = { createCompanion };
