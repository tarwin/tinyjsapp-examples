// The database and the indexer, in a Worker: blocking file I/O is only
// allowed off the page's thread, and decoding photos here keeps the UI
// smooth.
//
//   Postgres:  PGlite + pgvector, its data folder in the app's own folder
//              (tiny.files.getDirectory()/postgres), through TinyFS.
//   Photos:    read from the library folder the page passed in, a
//              read-only handle from the backend's app.files.grant().
//
// Messages in: { id, op, args }. Out: { id, result } | { id, error }, and
// { event: 'progress' | 'indexed', … } while indexing.
import { PGlite } from './vendor/pglite/index.js';
import { vector } from './vendor/pglite/vector/index.js';
import { files } from '/__tiny/files.js';
import { TinyFS } from './tinyfs.js';
import { signature, colourQuery, vec, PALETTE, SIG } from './features.js';

const IMAGE = /\.(jpe?g|png|gif|webp|avif|heic|heif|bmp|tiff?)$/i;
const THUMB = 360; // longest edge of the stored thumbnail, px
const ROW = 'id, rel, width, height, thumb';

let db, fs, root, rootKey;
const post = (m, transfer = []) => postMessage(m, transfer);
const ms = (t0) => +(performance.now() - t0).toFixed(1);
// thumbnails go to the page by transfer: each gets a buffer of its own
// first, in case the driver hands back views into a shared one
const thumbs = (rows) => rows.filter((r) => r.thumb).map((r) => (r.thumb = r.thumb.slice()).buffer);

const SCHEMA = `
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE IF NOT EXISTS photos (
  id         serial PRIMARY KEY,
  root       text NOT NULL,              -- the library folder
  rel        text NOT NULL,              -- path inside it
  size       bigint NOT NULL,
  mtime      double precision NOT NULL,
  width      int,
  height     int,
  thumb      bytea,                      -- ${THUMB}px JPEG
  swatches   text[],                     -- main colours, for show
  palette    vector(${PALETTE}),         -- how much of each colour
  sig        vector(${SIG}),             -- palette + 4×4 layout
  indexed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (root, rel)
);
CREATE INDEX IF NOT EXISTS photos_sig_hnsw ON photos USING hnsw (sig vector_cosine_ops);
CREATE INDEX IF NOT EXISTS photos_palette_hnsw ON photos USING hnsw (palette vector_cosine_ops);
`;

const ops = {
  async open() {
    const t0 = performance.now();
    const dir = await (await files.getDirectory()).getDirectoryHandle('postgres', { create: true });
    fs = new TinyFS(dir);
    const tick = setInterval(() => post({ event: 'boot', text: `Opening Postgres… ${(ms(t0) / 1000).toFixed(1)} s` }), 500);
    db = await PGlite.create({ fs, extensions: { vector } });
    clearInterval(tick);
    await db.exec(SCHEMA);
    // a library is one root among several: let HNSW scans keep going past
    // other libraries' rows instead of coming back short
    await db.exec('SET hnsw.ef_search = 200');
    try { await db.exec('SET hnsw.iterative_scan = relaxed_order'); } catch { /* pgvector < 0.8 */ }
    return { ms: ms(t0), ...(await ops.stats()) };
  },

  async library({ dir, root: key }) {
    root = files.fromMessage(dir);
    rootKey = key;
    dirs.clear();
    // for hand-written SQL: WHERE root = current_setting('lookalike.root')
    await db.query(`SELECT set_config('lookalike.root', $1, false)`, [key]);
    return true;
  },

  async stats() {
    const { rows: [r] } = await db.query(`
      SELECT (SELECT count(*)::int FROM photos WHERE root = $1) AS photos,
             pg_database_size(current_database())::float8 AS bytes,
             current_setting('server_version') AS pg,
             (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS vector`, [rootKey ?? '']);
    return r;
  },

  scan,

  async recent({ limit = 300 }) {
    const t0 = performance.now();
    const { rows } = await db.query(
      `SELECT ${ROW} FROM photos WHERE root = $1 ORDER BY mtime DESC LIMIT $2`, [rootKey, limit]);
    return [{ rows, ms: ms(t0) }, thumbs(rows)];
  },

  // nearest neighbours on the combined signature, through the HNSW index
  async similar({ id, limit = 60 }) {
    const t0 = performance.now();
    const { rows } = await db.query(`
      SELECT ${ROW}, sig <=> (SELECT sig FROM photos WHERE id = $1) AS dist
      FROM photos WHERE root = $2 AND id <> $1
      ORDER BY sig <=> (SELECT sig FROM photos WHERE id = $1) LIMIT $3`, [id, rootKey, limit]);
    return [{ rows, ms: ms(t0) }, thumbs(rows)];
  },

  async colour({ hex, limit = 120 }) {
    const t0 = performance.now();
    const { rows } = await db.query(`
      SELECT ${ROW}, palette <=> $1 AS dist FROM photos WHERE root = $2
      ORDER BY palette <=> $1 LIMIT $3`, [vec(colourQuery(hex)), rootKey, limit]);
    return [{ rows, ms: ms(t0) }, thumbs(rows)];
  },

  // every photo's nearest neighbour (a LATERAL join, one index scan per
  // photo), kept when it's closer than `within`
  async dupes({ within = 0.02, limit = 80 }) {
    const t0 = performance.now();
    const { rows: pairs } = await db.query(`
      SELECT a.id AS a, n.id AS b, n.dist
      FROM photos a CROSS JOIN LATERAL (
        SELECT p.id, p.sig <=> a.sig AS dist FROM photos p
        WHERE p.root = a.root AND p.id <> a.id
        ORDER BY p.sig <=> a.sig LIMIT 1
      ) n
      WHERE a.root = $1 AND a.id < n.id AND n.dist < $2
      ORDER BY n.dist LIMIT $3`, [rootKey, within, limit]);
    const ids = [...new Set(pairs.flatMap((p) => [p.a, p.b]))];
    const { rows } = await db.query(`SELECT ${ROW} FROM photos WHERE id = ANY($1)`, [ids]);
    return [{ pairs, rows, ms: ms(t0) }, thumbs(rows)];
  },

  async photo({ id }) {
    const { rows } = await db.query(
      `SELECT id, rel, size::float8 AS size, mtime, width, height, swatches, thumb, indexed_at FROM photos WHERE id = $1`, [id]);
    return [rows[0] ?? null, thumbs(rows)];
  },

  // the SQL drawer: it's your database, on your disk, so anything goes
  async sql({ text }) {
    const t0 = performance.now();
    const results = await db.exec(text);
    const last = results.at(-1) ?? { fields: [], rows: [] };
    const show = (v) => {
      if (v instanceof Uint8Array) return `‹${v.length} bytes›`;
      if (v instanceof Date) return v.toISOString();
      if (v && typeof v === 'object') v = JSON.stringify(v);
      v = String(v ?? 'NULL');
      return v.length > 160 ? v.slice(0, 157) + '…' : v;
    };
    return {
      ms: ms(t0),
      statements: results.length,
      affected: last.affectedRows ?? 0,
      fields: last.fields.map((f) => f.name),
      rows: last.rows.slice(0, 500).map((r) => last.fields.map((f) => show(r[f.name]))),
      more: Math.max(0, last.rows.length - 500),
    };
  },
};

// --- indexing -------------------------------------------------------------
// Incremental: one listing of the whole folder (with sizes and dates, a
// single request), compared with what's in the table. New and changed
// photos are decoded four at a time and written 32 to a transaction.
let scanning = null;
let again = false;
async function scan() {
  if (scanning) { again = true; return scanning; }
  scanning = (async () => {
    try {
      do { again = false; await scanOnce(); } while (again);
    } finally {
      scanning = null;
    }
  })();
  return scanning;
}

const dirs = new Map(); // folder path → handle
async function fileAt(rel) {
  const parts = rel.split('/');
  let d = root, at = '';
  for (const p of parts.slice(0, -1)) {
    at = at ? at + '/' + p : p;
    let h = dirs.get(at);
    if (!h) { h = await d.getDirectoryHandle(p); dirs.set(at, h); }
    d = h;
  }
  return d.getFileHandle(parts.at(-1));
}

async function analyse(entry) {
  const file = await (await fileAt(entry.path)).getFile();
  const bmp = await createImageBitmap(file);
  const { width, height } = bmp;
  const k = Math.min(1, THUMB / Math.max(width, height));
  const tc = new OffscreenCanvas(Math.max(1, Math.round(width * k)), Math.max(1, Math.round(height * k)));
  const tx = tc.getContext('2d');
  tx.imageSmoothingQuality = 'high';
  tx.drawImage(bmp, 0, 0, tc.width, tc.height);
  const thumb = new Uint8Array(await (await tc.convertToBlob({ type: 'image/jpeg', quality: 0.8 })).arrayBuffer());
  // the signature is taken from the thumbnail: same result, far less work
  const fc = new OffscreenCanvas(32, 32);
  const fx = fc.getContext('2d', { willReadFrequently: true });
  fx.imageSmoothingQuality = 'high';
  fx.drawImage(tc, 0, 0, 32, 32);
  bmp.close();
  return { width, height, thumb, ...signature(fx.getImageData(0, 0, 32, 32).data) };
}

async function scanOnce() {
  if (!root) return;
  const t0 = performance.now();
  const entries = (await root.list({ recursive: true, stat: true })).filter(
    (e) => e.kind === 'file' && IMAGE.test(e.name) && !e.path.split('/').some((p) => p.startsWith('.')));
  const { rows: known } = await db.query('SELECT rel, size::float8 AS size, mtime FROM photos WHERE root = $1', [rootKey]);
  const have = new Map(known.map((r) => [r.rel, r]));
  const todo = entries.filter((e) => {
    const h = have.get(e.path);
    return !h || h.size !== e.size || h.mtime !== e.lastModified;
  });
  const seen = new Set(entries.map((e) => e.path));
  const gone = known.map((r) => r.rel).filter((r) => !seen.has(r));
  if (gone.length) await db.query('DELETE FROM photos WHERE root = $1 AND rel = ANY($2)', [rootKey, gone]);

  let done = 0, failed = 0, next = 0, batch = [], writing = Promise.resolve();
  const report = () => post({ event: 'progress', done, failed, total: todo.length, removed: gone.length });
  const write = () => {
    const rows = batch;
    batch = [];
    writing = writing.then(() => db.transaction(async (tx) => {
      for (const r of rows) {
        await tx.query(`
          INSERT INTO photos (root, rel, size, mtime, width, height, thumb, swatches, palette, sig)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
          ON CONFLICT (root, rel) DO UPDATE SET size = $3, mtime = $4, width = $5, height = $6,
            thumb = $7, swatches = $8, palette = $9, sig = $10, indexed_at = now()`,
          [rootKey, r.path, r.size, r.lastModified, r.width, r.height, r.thumb, r.swatches, vec(r.palette), vec(r.sig)]);
      }
    }));
    return writing;
  };
  report();
  const lane = async () => {
    while (next < todo.length) {
      const e = todo[next++];
      try {
        // not batch.push({ …await }): that reads `batch` before the await,
        // and a flush in between would swallow the row
        const row = { ...e, ...(await analyse(e)) };
        batch.push(row);
      } catch {
        failed++; // not an image this webview can decode
      }
      done++;
      if (batch.length >= 32) await write();
      if (done % 4 === 0) report();
    }
  };
  await Promise.all([lane(), lane(), lane(), lane()]);
  await write();
  report();
  post({ event: 'indexed', added: todo.length - failed, failed, removed: gone.length, ms: ms(t0), ...(await ops.stats()) });
}

onmessage = async ({ data: { id, op, args } }) => {
  try {
    const out = await ops[op](args ?? {});
    const [result, transfer] = Array.isArray(out) && op !== 'scan' ? out : [out, []];
    post({ id, result }, transfer);
  } catch (e) {
    post({ id, error: `${e?.name ?? 'Error'}: ${e?.message ?? e}` });
  }
};
