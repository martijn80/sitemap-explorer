const state = {
  baseOrigin: '',
  robots: null,
  sitemaps: new Map(),
  entries: [],
  errors: [],
  timeline: [],
  page: 1,
  pageSize: 50,
  filtered: [],
  throttle: { minDelayMs: 500, maxPerWindow: 2, windowMs: 1000 },
};

const fallbackPaths = [
  '/sitemap.xml',
  '/sitemap_index.xml',
  '/wp-sitemap.xml',
  '/sitemap-index.xml',
  '/post-sitemap.xml',
  '/page-sitemap.xml',
  '/category-sitemap.xml',
];

const els = {
  siteUrl: document.querySelector('#siteUrl'),
  analyzeBtn: document.querySelector('#analyzeBtn'),
  useProxy: document.querySelector('#useProxy'),
  proxyUrl: document.querySelector('#proxyUrl'),
  statusLine: document.querySelector('#statusLine'),
  kpiSitemaps: document.querySelector('#kpiSitemaps'),
  kpiEntries: document.querySelector('#kpiEntries'),
  kpiErrors: document.querySelector('#kpiErrors'),
  kpiLastmod: document.querySelector('#kpiLastmod'),
  timeline: document.querySelector('#timeline'),
  sitemapsList: document.querySelector('#sitemapsList'),
  urlsBody: document.querySelector('#urlsBody'),
  pageInfo: document.querySelector('#pageInfo'),
  prevPage: document.querySelector('#prevPage'),
  nextPage: document.querySelector('#nextPage'),
  errorsList: document.querySelector('#errorsList'),
  rawOutput: document.querySelector('#rawOutput'),
  searchInput: document.querySelector('#searchInput'),
  hostFilter: document.querySelector('#hostFilter'),
  sortSelect: document.querySelector('#sortSelect'),
  exportCsv: document.querySelector('#exportCsv'),
  exportJson: document.querySelector('#exportJson'),
};

function setStatus(text, isError = false) {
  els.statusLine.textContent = text;
  els.statusLine.classList.toggle('error', isError);
}

function addTimeline(step) {
  state.timeline.push(`${new Date().toLocaleTimeString()} — ${step}`);
  renderTimeline();
}

function normalizeOrigin(input) {
  let value = input.trim();
  if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
  const url = new URL(value);
  return url.origin;
}

function proxyWrap(url) {
  if (!els.useProxy.checked || !els.proxyUrl.value.trim()) return url;
  return `${els.proxyUrl.value.trim()}${encodeURIComponent(url)}`;
}

async function throttledFetch(url, options = {}) {
  if (!state._nextAt) state._nextAt = 0;
  const wait = Math.max(0, state._nextAt - Date.now());
  if (wait) await new Promise((r) => setTimeout(r, wait));
  const jitter = Math.floor(Math.random() * 200) - 100;
  state._nextAt = Date.now() + state.throttle.minDelayMs + jitter;
  return fetch(proxyWrap(url), options);
}

function parseRobots(text, origin) {
  const out = { sitemaps: [], crawlDelaySec: undefined, requestRate: undefined };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.split('#')[0].trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (key === 'sitemap') {
      try {
        out.sitemaps.push(new URL(value, origin).toString());
      } catch {}
    }
    if (key === 'crawl-delay') {
      const sec = Number(value);
      if (!Number.isNaN(sec) && sec > 0) out.crawlDelaySec = sec;
    }
    if (key === 'request-rate') {
      const m = value.match(/^(\d+)\s*\/\s*(\d+)$/);
      if (m) out.requestRate = { requests: Number(m[1]), seconds: Number(m[2]) };
    }
  }
  return out;
}

function deriveThrottle(robots) {
  let minDelayMs = 500;
  if (robots?.crawlDelaySec) minDelayMs = Math.max(minDelayMs, robots.crawlDelaySec * 1000);
  if (robots?.requestRate?.requests && robots.requestRate?.seconds) {
    const rateDelay = (robots.requestRate.seconds * 1000) / robots.requestRate.requests;
    minDelayMs = Math.max(minDelayMs, rateDelay);
  }
  state.throttle.minDelayMs = Math.round(minDelayMs);
}

function parseSitemapXml(xmlText) {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('XML parse error');
  const root = doc.documentElement?.localName;
  if (root === 'urlset') {
    const entries = [...doc.querySelectorAll('url')].map((n) => ({
      loc: n.querySelector('loc')?.textContent?.trim() || '',
      lastmod: n.querySelector('lastmod')?.textContent?.trim() || '',
      changefreq: n.querySelector('changefreq')?.textContent?.trim() || '',
      priority: n.querySelector('priority')?.textContent?.trim() || '',
    })).filter((e) => e.loc);
    return { kind: 'urlset', entries, children: [] };
  }
  if (root === 'sitemapindex') {
    const children = [...doc.querySelectorAll('sitemap > loc')]
      .map((n) => n.textContent?.trim())
      .filter(Boolean);
    return { kind: 'index', entries: [], children };
  }
  return { kind: 'unknown', entries: [], children: [] };
}

async function fetchText(url) {
  let lastError;
  for (let i = 0; i < 2; i++) {
    try {
      const res = await throttledFetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
}

async function analyze() {
  state.sitemaps.clear();
  state.entries = [];
  state.errors = [];
  state.timeline = [];
  state.page = 1;
  renderAll();

  try {
    state.baseOrigin = normalizeOrigin(els.siteUrl.value);
  } catch {
    setStatus('Ongeldige URL.', true);
    return;
  }

  addTimeline('robots.txt ophalen');
  let sitemapCandidates = [];
  try {
    const robotsTxt = await fetchText(`${state.baseOrigin}/robots.txt`);
    state.robots = parseRobots(robotsTxt, state.baseOrigin);
    deriveThrottle(state.robots);
    sitemapCandidates = [...state.robots.sitemaps];
  } catch (e) {
    state.errors.push(`robots.txt niet bruikbaar: ${e.message}`);
  }

  if (!sitemapCandidates.length) {
    addTimeline('fallback sitemap paden testen');
    sitemapCandidates = fallbackPaths.map((p) => `${state.baseOrigin}${p}`);
  }

  addTimeline('sitemaps recursief verwerken');
  const queue = [...new Set(sitemapCandidates)];
  const visited = new Set();
  const entriesMap = new Map();

  while (queue.length && visited.size < 200) {
    const url = queue.shift();
    if (!url || visited.has(url)) continue;
    visited.add(url);

    try {
      const text = await fetchText(url);
      const parsed = parseSitemapXml(text);
      state.sitemaps.set(url, { ...parsed, status: 'ok' });
      parsed.children.forEach((child) => {
        if (!visited.has(child)) queue.push(child);
      });
      parsed.entries.forEach((entry) => {
        if (!entriesMap.has(entry.loc)) {
          entriesMap.set(entry.loc, { ...entry, sourceSitemap: url });
        }
      });
      setStatus(`Verwerkt: ${visited.size} sitemaps, ${entriesMap.size} URLs`);
      renderAll();
    } catch (e) {
      state.sitemaps.set(url, { kind: 'unknown', entries: [], children: [], status: 'error', error: e.message });
      state.errors.push(`${url} → ${e.message}`);
      renderAll();
    }
  }

  state.entries = [...entriesMap.values()].slice(0, 500000);
  addTimeline('entries normaliseren en tonen');
  setStatus(`Klaar: ${state.sitemaps.size} sitemaps, ${state.entries.length} URLs`);
  renderAll();
}

function applyFilters() {
  const q = els.searchInput.value.trim().toLowerCase();
  const hostFilter = els.hostFilter.value.trim().toLowerCase();
  const sort = els.sortSelect.value;

  state.filtered = state.entries.filter((e) => {
    if (q && !e.loc.toLowerCase().includes(q)) return false;
    if (hostFilter) {
      try {
        if (!new URL(e.loc).host.toLowerCase().includes(hostFilter)) return false;
      } catch {
        return false;
      }
    }
    return true;
  });

  state.filtered.sort((a, b) => {
    if (sort === 'loc-asc') return a.loc.localeCompare(b.loc);
    if (sort === 'loc-desc') return b.loc.localeCompare(a.loc);
    if (sort === 'lastmod-desc') return (b.lastmod || '').localeCompare(a.lastmod || '');
    if (sort === 'lastmod-asc') return (a.lastmod || '').localeCompare(b.lastmod || '');
    return 0;
  });
}

function renderKpis() {
  els.kpiSitemaps.textContent = String(state.sitemaps.size);
  els.kpiEntries.textContent = String(state.entries.length);
  els.kpiErrors.textContent = String(state.errors.length);
  const latest = state.entries.map((e) => e.lastmod).filter(Boolean).sort().pop();
  els.kpiLastmod.textContent = latest || '-';
}

function renderTimeline() {
  els.timeline.innerHTML = state.timeline.map((x) => `<li>${x}</li>`).join('');
}

function renderSitemaps() {
  els.sitemapsList.innerHTML = [...state.sitemaps.entries()].map(([url, data]) => (
    `<li><strong>${data.status}</strong> — <a href="${url}" target="_blank">${url}</a> (${data.kind}) entries:${data.entries.length} children:${data.children.length}${data.error ? ` — ${data.error}` : ''}</li>`
  )).join('');
}

function renderUrls() {
  applyFilters();
  const pages = Math.max(1, Math.ceil(state.filtered.length / state.pageSize));
  state.page = Math.min(state.page, pages);
  const start = (state.page - 1) * state.pageSize;
  const slice = state.filtered.slice(start, start + state.pageSize);
  els.urlsBody.innerHTML = slice.map((e) => `<tr>
    <td><a href="${e.loc}" target="_blank">${e.loc}</a></td>
    <td>${e.lastmod || ''}</td>
    <td>${e.changefreq || ''}</td>
    <td>${e.priority || ''}</td>
    <td>${e.sourceSitemap}</td>
  </tr>`).join('');
  els.pageInfo.textContent = `Pagina ${state.page} / ${pages} (${state.filtered.length} resultaten)`;
}

function renderErrors() {
  els.errorsList.innerHTML = state.errors.map((e) => `<li>${e}</li>`).join('');
}

function renderRaw() {
  const raw = {
    origin: state.baseOrigin,
    robots: state.robots,
    throttle: state.throttle,
    sitemaps: [...state.sitemaps.entries()],
    entriesSample: state.entries.slice(0, 200),
    errors: state.errors,
  };
  els.rawOutput.textContent = JSON.stringify(raw, null, 2);
}

function renderAll() {
  renderKpis();
  renderTimeline();
  renderSitemaps();
  renderUrls();
  renderErrors();
  renderRaw();
}

for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
    tab.classList.add('active');
    document.querySelector(`#tab-${tab.dataset.tab}`).classList.add('active');
  });
}

els.analyzeBtn.addEventListener('click', analyze);
els.searchInput.addEventListener('input', () => { state.page = 1; renderUrls(); });
els.hostFilter.addEventListener('input', () => { state.page = 1; renderUrls(); });
els.sortSelect.addEventListener('change', () => { state.page = 1; renderUrls(); });
els.prevPage.addEventListener('click', () => { state.page = Math.max(1, state.page - 1); renderUrls(); });
els.nextPage.addEventListener('click', () => { state.page += 1; renderUrls(); });
els.useProxy.addEventListener('change', () => { els.proxyUrl.disabled = !els.useProxy.checked; });

function download(name, content, type) {
  const blob = new Blob([content], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

els.exportCsv.addEventListener('click', () => {
  const rows = [['loc', 'lastmod', 'changefreq', 'priority', 'sourceSitemap']]
    .concat(state.filtered.map((e) => [e.loc, e.lastmod || '', e.changefreq || '', e.priority || '', e.sourceSitemap]));
  const csv = rows.map((r) => r.map((v) => `"${String(v).replaceAll('"', '""')}"`).join(',')).join('\n');
  download('sitemap-entries.csv', csv, 'text/csv;charset=utf-8');
});

els.exportJson.addEventListener('click', () => {
  download('sitemap-entries.json', JSON.stringify(state.filtered, null, 2), 'application/json');
});

renderAll();
