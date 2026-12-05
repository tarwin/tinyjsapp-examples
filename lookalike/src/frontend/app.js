// Lookalike's page: the UI, talking to db-worker.js (Postgres + indexing).
//
// The tiny.files parts, in the order they happen:
//   1. tiny.files.fromGrant(token): the library folder as a directory
//      handle, read-only (the backend granted it, see src/main.js)
//   2. tiny.files.forWorker(handle): passed to the Worker, which reads the
//      photos and keeps Postgres in tiny.files.getDirectory()
//   3. file.url(): the full-size photo in the detail panel, straight from
//      disk (byte ranges, no copy through JS)
//   4. FileSystemObserver: photos added, changed or deleted while the app
//      is open are re-indexed by themselves
const $ = (s, el = document) => el.querySelector(s);
const h = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const k of kids.flat()) if (k != null) n.append(k);
  return n;
};

const COLOURS = ['#d8453a', '#e8873a', '#e9c645', '#4f9a4a', '#3aa6a0', '#2f7fd6', '#8a5cc7', '#e07aa8', '#f2f0ea', '#1c1c1e'];
const IS_MAC = /Mac/.test(navigator.platform);

// --- the worker ------------------------------------------------------------
const worker = new Worker('./db-worker.js', { type: 'module' });
const waiting = new Map();
let seq = 0;
function rpc(op, args, transfer = []) {
  const id = ++seq;
  worker.postMessage({ id, op, args }, transfer);
  return new Promise((res, rej) => waiting.set(id, { res, rej }));
}
worker.onmessage = ({ data }) => {
  if (data.event) return onEvent(data);
  const w = waiting.get(data.id);
  waiting.delete(data.id);
  if (data.error) w?.rej(new Error(data.error));
  else w?.res(data.result);
};
worker.onerror = (e) => fatal('The database worker didn\'t start' + (e.message ? `: ${e.message}` : '') +
  '. Is PGlite vendored? Run npm install in the app folder.');

// --- state -----------------------------------------------------------------
const S = { lib: null, root: null, view: 'recent', ref: null, hex: null, within: 0.02, sel: null, stats: null };
let urls = []; // blob: URLs of what's on screen
const dirs = new Map();

function fatal(msg) {
  $('#welcome').hidden = false;
  $('#main').hidden = true;
  $('.welcome-card').replaceChildren(h('h1', {}, 'Lookalike can\'t start'), h('p', {}, msg));
}

async function fileAt(rel) {
  const parts = rel.split('/');
  let d = S.root, at = '';
  for (const p of parts.slice(0, -1)) {
    at = at ? at + '/' + p : p;
    if (!dirs.has(at)) dirs.set(at, await d.getDirectoryHandle(p));
    d = dirs.get(at);
  }
  return d.getFileHandle(parts.at(-1));
}

const fmtBytes = (n) => n < 1024 ** 2 ? `${(n / 1024).toFixed(0)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`;
const baseName = (rel) => rel.split('/').pop();
const timing = (what, ms) => { $('#timing').textContent = `${what} · ${ms} ms`; };

function showStats(s) {
  S.stats = s;
  $('#stats').textContent = `${s.photos.toLocaleString()} photo${s.photos === 1 ? '' : 's'} · ${fmtBytes(s.bytes)} database`;
  $('#engine').textContent = `Postgres ${s.pg} · pgvector ${s.vector}`;
}

// --- events from the worker -------------------------------------------------
let lastRefresh = 0;
function onEvent(m) {
  if (m.event === 'boot') { $('#timing').textContent = m.text; return; } // while Postgres opens
  const bar = $('#progress');
  if (m.event === 'progress') {
    if (!m.total) { bar.hidden = true; return; }
    bar.hidden = m.done >= m.total;
    $('.fill', bar).style.width = `${(100 * m.done) / m.total}%`;
    $('.text', bar).textContent = `Indexing ${m.done.toLocaleString()} / ${m.total.toLocaleString()}`;
    // show photos as they arrive, a couple of times a second at most
    if (S.view === 'recent' && performance.now() - lastRefresh > 1500) { lastRefresh = performance.now(); render(); }
  } else if (m.event === 'indexed') {
    for (const f of indexedWaiters.splice(0)) f(m);
    bar.hidden = true;
    showStats(m);
    if (m.added || m.removed) {
      timing(`indexed ${m.added} · removed ${m.removed}${m.failed ? ` · ${m.failed} unreadable` : ''}`, m.ms);
      render();
    }
  }
}

// --- the library -------------------------------------------------------------
let observer;
async function useLibrary(lib) {
  if (!lib) return;
  S.lib = lib;
  S.root = await tiny.files.fromGrant(lib.token);
  dirs.clear();
  const m = tiny.files.forWorker(S.root);
  await rpc('library', { dir: m, root: lib.root }, m.transfer);
  $('.folder-name').textContent = lib.name;
  for (const id of ['#folder', '#tabs', '#colours', '#sqlBtn', '#main']) $(id).hidden = false;
  $('#welcome').hidden = true;
  showStats(await rpc('stats'));
  go('recent');
  rpc('scan');
  // changes made by anything else (Finder, a camera import, a sync client)
  observer?.disconnect();
  let t;
  observer = new tiny.files.FileSystemObserver(() => {
    clearTimeout(t);
    t = setTimeout(() => rpc('scan'), 600);
  });
  await observer.observe(S.root, { recursive: true });
}

async function choose() {
  const lib = await tiny.api.call('chooseLibrary');
  if (lib) { select(null); await useLibrary(lib); }
}
$('#choose').onclick = choose;
$('#folder').onclick = choose;

// --- views -------------------------------------------------------------------
function go(view, opts = {}) {
  Object.assign(S, { view }, opts);
  for (const b of $('#tabs').children) b.classList.toggle('on', b.dataset.view === view);
  for (const b of $('.swatches').children) b.classList.toggle('on', view === 'colour' && b.dataset.hex === S.hex);
  $('.results').scrollTop = 0;
  render();
}
$('#tabs').onclick = (e) => e.target.dataset.view && go(e.target.dataset.view);

function card(row, dist) {
  const url = URL.createObjectURL(new Blob([row.thumb], { type: 'image/jpeg' }));
  urls.push(url);
  const c = h('div', { className: 'card' + (S.sel === row.id ? ' sel' : ''), title: row.rel },
    h('img', { src: url, loading: 'lazy', decoding: 'async' }),
    dist != null ? h('span', { className: 'dist' }, dist.toFixed(3)) : null,
    h('span', { className: 'name' }, baseName(row.rel)));
  c.dataset.id = row.id;
  c.onclick = () => select(row.id);
  c.ondblclick = () => go('similar', { ref: row });
  return c;
}

let renderSeq = 0;
async function render() {
  const n = ++renderSeq;
  const old = urls;
  urls = [];
  let res, title;
  try {
    if (S.view === 'recent') {
      res = await rpc('recent', { limit: 400 });
      title = [h('strong', {}, 'Recent'), ` · newest first${S.stats?.photos > 400 ? ', the latest 400' : ''}. Double-click a photo for more like it.`];
    } else if (S.view === 'similar') {
      res = await rpc('similar', { id: S.ref.id, limit: 80 });
      const thumb = URL.createObjectURL(new Blob([S.ref.thumb], { type: 'image/jpeg' }));
      urls.push(thumb);
      title = ['Looks like', h('img', { src: thumb }), h('strong', {}, baseName(S.ref.rel)),
        ' · nearest by colour and layout (cosine distance on a 112-d vector, HNSW index)'];
    } else if (S.view === 'colour') {
      res = await rpc('colour', { hex: S.hex, limit: 160 });
      title = ['Most', h('span', { className: 'chip', style: `background:${S.hex}` }), h('strong', {}, S.hex),
        ' · by share of the picture (palette vector, HNSW index)'];
    } else {
      res = await rpc('dupes', { within: S.within, limit: 90 });
      const range = h('input', { type: 'range', min: 0.002, max: 0.08, step: 0.002, value: S.within });
      range.oninput = () => { S.within = +range.value; range.nextSibling.textContent = S.within.toFixed(3); };
      range.onchange = () => render();
      title = [h('strong', {}, 'Near-duplicates'), ' · each photo\'s nearest neighbour, closer than', range,
        h('span', {}, S.within.toFixed(3))];
    }
  } catch (e) {
    title = ['Query failed: ' + e.message];
    res = { rows: [], ms: 0 };
  }
  if (n !== renderSeq) return; // a newer render started
  for (const u of old) URL.revokeObjectURL(u);
  $('#heading').replaceChildren(...title);
  timing(S.view === 'recent' ? 'recent' : S.view === 'dupes' ? 'nearest-neighbour join' : 'vector search', res.ms);

  let kids;
  if (S.view === 'dupes') {
    const byId = new Map(res.rows.map((r) => [r.id, r]));
    kids = [h('div', { className: 'pairs' }, res.pairs.map((p) =>
      h('div', { className: 'pair' }, card(byId.get(p.a)), card(byId.get(p.b)),
        h('span', { className: 'score' }, p.dist.toFixed(4)))))];
  } else {
    kids = res.rows.map((r) => card(r, r.dist));
  }
  $('#grid').replaceChildren(...kids);
  const empty = $('#empty');
  empty.hidden = res.rows.length > 0;
  empty.textContent = S.view === 'dupes' ? 'Nothing that close. Drag the slider right to loosen it.'
    : S.stats?.photos ? 'No matches.' : 'No photos indexed yet.';
}

// --- detail panel -------------------------------------------------------------
let detailSeq = 0;
async function select(id) {
  S.sel = id;
  for (const c of document.querySelectorAll('.card')) c.classList.toggle('sel', +c.dataset.id === id);
  const d = $('#detail');
  if (id == null) { d.hidden = true; return; }
  const n = ++detailSeq;
  const p = await rpc('photo', { id });
  if (!p || n !== detailSeq) return;
  d.hidden = false;
  const img = $('.hero img', d);
  img.removeAttribute('src');
  // the real file, from disk, through a read-only app:// URL
  fileAt(p.rel).then((f) => f.url()).then((u) => { if (n === detailSeq) img.src = u; }).catch(() => {});
  $('.name', d).textContent = baseName(p.rel);
  $('.where', d).textContent = p.rel.includes('/') ? p.rel.slice(0, p.rel.lastIndexOf('/')) : S.lib.name;
  $('.facts', d).textContent = `${p.width} × ${p.height} · ${fmtBytes(p.size)} · ${new Date(p.mtime).toLocaleDateString()}`;
  $('.pal', d).replaceChildren(...(p.swatches ?? []).map((c) => {
    const b = h('button', { title: `More ${c}`, style: `background:${c}` });
    b.onclick = () => go('colour', { hex: c });
    return b;
  }));
  $('.like', d).onclick = () => go('similar', { ref: p });
  $('.reveal', d).onclick = () => tiny.api.call('reveal', { rel: p.rel });
}
$('#detail .close').onclick = () => select(null);
$('.reveal').textContent = IS_MAC ? 'Show in Finder' : 'Show in folder';
addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!$('#sql').hidden) $('#sql').hidden = true;
    else select(null);
  }
});

// --- colour search --------------------------------------------------------------
$('.swatches').replaceChildren(...COLOURS.map((c) => {
  const b = h('button', { title: c, style: `background:${c}` });
  b.dataset.hex = c;
  b.onclick = () => go('colour', { hex: c });
  return b;
}));
$('.pick input').oninput = (e) => go('colour', { hex: e.target.value });

// --- SQL drawer ------------------------------------------------------------------
const EXAMPLES = {
  'Biggest folders': `SELECT coalesce(nullif(regexp_replace(rel, '/[^/]+$', ''), rel), '(top)') AS folder,
       count(*) AS photos, pg_size_pretty(sum(size)) AS on_disk
FROM photos WHERE root = current_setting('lookalike.root')
GROUP BY 1 ORDER BY 2 DESC LIMIT 20;`,
  'Most colourful': `-- palette's squares are shares of the picture; its first 8 dimensions are greys
SELECT rel, round((1 - (SELECT sum(x * x) FROM unnest((palette::real[])[1:8]) x))::numeric, 3) AS colour_share
FROM photos WHERE root = current_setting('lookalike.root')
ORDER BY colour_share DESC LIMIT 20;`,
  'Index plan': `EXPLAIN ANALYZE
SELECT id FROM photos
ORDER BY sig <=> (SELECT sig FROM photos LIMIT 1) LIMIT 10;`,
  'Tables': `SELECT relname, pg_size_pretty(pg_total_relation_size(oid)) AS size
FROM pg_class WHERE relname LIKE 'photos%' ORDER BY pg_total_relation_size(oid) DESC;`,
  'Vector': `SELECT rel, swatches, sig FROM photos
WHERE root = current_setting('lookalike.root') LIMIT 3;`,
};
const ta = $('#sql textarea');
ta.value = EXAMPLES['Biggest folders'];
$('#sql .examples').replaceChildren(...Object.entries(EXAMPLES).map(([k, v]) => {
  const b = h('button', {}, k);
  b.onclick = () => { ta.value = v; runSql(); };
  return b;
}));
async function runSql() {
  const out = $('#sql .sql-out');
  try {
    const r = await rpc('sql', { text: ta.value });
    const note = h('div', { className: 'note' }, `${r.statements} statement${r.statements === 1 ? '' : 's'} · ${r.ms} ms` +
      (r.fields.length ? ` · ${r.rows.length + r.more} rows` : ` · ${r.affected} affected`));
    const table = r.fields.length ? h('table', {},
      h('tr', {}, r.fields.map((f) => h('th', {}, f))),
      r.rows.map((row) => h('tr', {}, row.map((v) => h('td', {}, v))))) : null;
    out.replaceChildren(note, table);
    showStats(await rpc('stats'));
  } catch (e) {
    out.replaceChildren(h('div', { className: 'err' }, e.message));
  }
}
$('#sql .run').onclick = runSql;
ta.onkeydown = (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); runSql(); } };
$('#sql .close').onclick = () => { $('#sql').hidden = true; };
$('#sqlBtn').onclick = () => { const s = $('#sql'); s.hidden = !s.hidden; if (!s.hidden) ta.focus(); };

// --- self-test (LOOKALIKE_SELFTEST=1 with LOOKALIKE_LIBRARY=<sample library>) ---
const indexedWaiters = [];
const nextIndexed = () => new Promise((r) => indexedWaiters.push(r));
async function selftest() {
  const log = (line) => tiny.api.call('selftestLog', { line });
  const ok = (cond, what) => log(`${cond ? 'PASS' : 'FAIL'} ${what}`);
  try {
    const first = await nextIndexed();
    log(`INFO indexed ${first.added} photos (${first.failed} unreadable) in ${first.ms} ms; ${fmtBytes(first.bytes)} database; Postgres ${first.pg}, pgvector ${first.vector}`);
    ok(first.photos > 100 && first.failed === 0, `every photo decoded, HEIC included (${first.photos} in the index, ${first.added} new, ${first.failed} failed)`);
    // each planted copy's nearest neighbour is its original
    const all = (await rpc('recent', { limit: 1000 })).rows;
    const copies = all.filter((r) => r.rel.startsWith('copies/'));
    let hits = 0;
    for (const c of copies) {
      const near = (await rpc('similar', { id: c.id, limit: 1 })).rows[0];
      const want = baseName(c.rel).replace(' (small)', '');
      if (near && baseName(near.rel) === want) hits++;
      else log(`INFO ${baseName(c.rel)} → ${near ? baseName(near.rel) + ' ' + near.dist.toFixed(4) : 'nothing'}`);
    }
    ok(hits === copies.length, `more like this: ${hits}/${copies.length} copies find their original first`);
    const d = await rpc('dupes', { within: 0.02, limit: 90 });
    const byId = new Map(d.rows.map((r) => [r.id, r]));
    const planted = d.pairs.filter((p) => [byId.get(p.a).rel, byId.get(p.b).rel].some((r) => r.startsWith('copies/'))).length;
    ok(planted >= copies.length - 1, `near-duplicates: ${planted}/${copies.length} planted pairs among ${d.pairs.length} pairs, in ${d.ms} ms`);
    const y = await rpc('colour', { hex: '#e9c645', limit: 5 });
    ok(y.rows.some((r) => /yellow/i.test(r.rel)), `colour: yellow's top 5 has a yellow wallpaper (${y.rows.map((r) => baseName(r.rel)).join(', ')}) in ${y.ms} ms`);
    // the full-size photo through url()
    await select(all[0].id);
    const img = $('#detail .hero img');
    await new Promise((r) => { const t = setInterval(() => { if (img.complete && img.naturalWidth) { clearInterval(t); r(); } }, 50); setTimeout(r, 4000); });
    ok(img.naturalWidth > 0 && img.src.startsWith('app://'), `detail: the real file through url() (${img.naturalWidth}×${img.naturalHeight})`);
    const plan = await rpc('sql', { text: EXAMPLES['Index plan'].replace('EXPLAIN ANALYZE', 'SET enable_seqscan = off; EXPLAIN') });
    ok(plan.rows.flat().join(' ').includes('photos_sig_hnsw'), `the HNSW index plans: ${plan.rows[0]?.[0]}`);
    await rpc('sql', { text: 'SET enable_seqscan = on' });
    const sqlr = await rpc('sql', { text: EXAMPLES['Biggest folders'] });
    ok(sqlr.rows.length === 3, `SQL drawer: ${sqlr.rows.map((r) => r.join(' ')).join('; ')}`);
    // a file added and removed by something else: the observer re-indexes
    const src = all.find((r) => r.rel.startsWith('wallpapers/')).rel;
    let wait = nextIndexed();
    await tiny.api.call('selftestFile', { op: 'copy', from: src, to: 'added by finder.jpg' });
    let r = await Promise.race([wait, new Promise((res) => setTimeout(() => res(null), 8000))]);
    ok(r?.added === 1 && r?.photos === first.photos + (first.photos === 0 ? 0 : 1), `observer: a new file is indexed by itself (${r ? `added ${r.added}` : 'nothing within 8 s'})`);
    wait = nextIndexed();
    await tiny.api.call('selftestFile', { op: 'remove', to: 'added by finder.jpg' });
    r = await Promise.race([wait, new Promise((res) => setTimeout(() => res(null), 8000))]);
    ok(r?.removed === 1, `observer: a deleted file leaves the index (${r ? `removed ${r.removed}` : 'nothing within 8 s'})`);
    go('similar', { ref: await rpc('photo', { id: copies[0]?.id ?? all[0].id }) });
  } catch (e) {
    log('FAIL selftest: ' + e.message);
  }
  log('INFO done');
}

// --- start ---
(async () => {
  if (!window.tiny?.files) return fatal('This tinyjs has no tiny.files. It needs a newer tinyjs, and "pageOrigin": "app".');
  try {
    const info = await rpc('open');
    showStats(info);
    timing('Postgres opened', info.ms);
  } catch (e) {
    return fatal('The database didn\'t open: ' + e.message);
  }
  const lib = await tiny.api.call('library');
  if (lib?.selftest) selftest();
  if (lib) await useLibrary(lib);
  else $('#welcome').hidden = false;
})();
