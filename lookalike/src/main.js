// Lookalike — point it at a folder of photos and it finds the ones that look
// alike. Everything interesting happens in the page: PGlite (Postgres in
// WASM) with pgvector runs in a Worker, its data folder on disk through
// tiny.files, and the photos are read straight from the folder you chose.
//
// The backend's only job is the folder itself. It runs the picker, keeps
// the path between runs (the page never sees a path, only handles), and
// hands the window a READ-ONLY grant with app.files.grant(): Lookalike can
// look at your photos but has no way to change them.
const KEY = 'library';
// dev knobs: LOOKALIKE_LIBRARY=/some/folder skips the picker;
// LOOKALIKE_SELFTEST=1 makes the page drive itself and print
// "lookalike: …" lines here (see selftest in app.js)
const DEV_LIBRARY = tjs.env.LOOKALIKE_LIBRARY;
const SELFTEST = !!tjs.env.LOOKALIKE_SELFTEST;

async function grant(app, win, path) {
  const token = await app.files.grant(win, path, { kind: 'directory', mode: 'read' });
  return { token, root: path, name: path.split(/[\\/]/).filter(Boolean).pop() || path, selftest: SELFTEST };
}

export const api = {
  // the folder from last time, if it's still there
  async library(_p, app, meta) {
    const path = DEV_LIBRARY || (await app.store.get(KEY));
    if (!path) return null;
    try {
      if (!(await tjs.stat(path)).isDirectory) return null;
    } catch {
      return null;
    }
    return grant(app, meta.window, path);
  },

  async chooseLibrary(_p, app, meta) {
    const path = await app.dialog.pickFolder();
    if (!path) return null;
    await app.store.set(KEY, path);
    return grant(app, meta.window, path);
  },

  // show a photo in Finder / Explorer; rel is relative to the library
  async reveal({ rel }, app) {
    const root = DEV_LIBRARY || (await app.store.get(KEY));
    const parts = String(rel).split('/');
    if (!root || parts.some((p) => !p || p === '.' || p === '..')) return false;
    await app.shell.reveal(root + '/' + parts.join('/'));
    return true;
  },

  // self-test only: change the library from outside the page, so the
  // page's FileSystemObserver has something to see
  async selftestFile({ op, from, to }) {
    if (!SELFTEST || !DEV_LIBRARY) return false;
    if (op === 'copy') await tjs.writeFile(DEV_LIBRARY + '/' + to, await tjs.readFile(DEV_LIBRARY + '/' + from));
    else await tjs.remove(DEV_LIBRARY + '/' + to);
    return true;
  },

  selftestLog({ line }) {
    if (SELFTEST) console.log('lookalike: ' + line);
    return true;
  },
};

export function init(app) {
  app.menu.set([{ title: 'Help', items: [{ id: 'check-updates', label: 'Check for Updates…' }] }]);
}

export function onMenu(id, app) {
  if (id === 'check-updates') checkForUpdates(app);
}

// ── self-update (uniform across the examples) ──────────────────────────────
// The runtime does the real work (sha256 + signature verified, swap +
// relaunch). "Check for Updates…" runs this; the daily background check
// just taps you on the shoulder via a notification.
async function checkForUpdates(app) {
  try {
    const r = await app.update.check();
    if (r && r.available) {
      app.notify('Updating…', 'v' + r.latest + ' is downloading — the app will relaunch.');
      await app.update.install();
    } else {
      app.notify("You're up to date", 'v' + ((r && r.current) || '') + ' is the latest.');
    }
  } catch (e) {
    app.notify('Update check failed', String((e && e.message) || e));
  }
}

export function onUpdateAvailable(info, app) {
  app.notify('Update available', 'v' + info.latest + ' is ready — use "Check for Updates…" to install.');
}
