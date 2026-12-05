# Lookalike

<img src="assets/icon.png" alt="lookalike icon" height="64" style="float: left; margin-right: 24px;">

<img src="../_images/lookalike.webp" alt="lookalike screenshot" width="640">

**⬇ Download:** macOS [Apple Silicon](https://github.com/tarwin/tinyjsapp-examples/releases/download/lookalike-v0.1.0/lookalike-0.1.0-macos-arm64.dmg) / [Intel](https://github.com/tarwin/tinyjsapp-examples/releases/download/lookalike-v0.1.0/lookalike-0.1.0-macos-x86_64.dmg) **(9.1 MB)** — prebuilt, signed & notarized; open and drag to Applications.

Point it at a folder of photos and it finds the ones that look alike: more
like this, search by colour, and a near-duplicate finder. The index is a real
Postgres database with pgvector, running in the page and stored on your disk.

It's the example for `tiny.files`, tinyjs's version of the browser's File
System API on real files (docs: tinyjs.app/docs/files). Needs a tinyjs with
`tiny.files` (macOS, Windows and Linux).

```sh
npm install        # fetches PGlite and copies its browser files into src/frontend/vendor/
tinyjs dev
```

## How it works

- **The folder** (`src/main.js`): the backend runs the folder picker, keeps
  the path for next time, and hands the window a read-only grant
  (`app.files.grant(win, path, { mode: 'read' })`). The page only ever gets a
  directory handle, never a path, and can't change a thing in your photos.
- **The database** (`db-worker.js`): PGlite 0.3 with the pgvector extension,
  in a Worker. Its data folder is `tiny.files.getDirectory()/postgres`, the
  app's own folder, through `tinyfs.js`, a small PGlite filesystem on
  `files.syncDirectory()`. Copy `tinyfs.js` into your own app. It isn't part
  of tinyjs.
- **Indexing**: one `list({ recursive: true, stat: true })` of the folder,
  compared with the table, so only new and changed photos are decoded (four
  at a time, `createImageBitmap` + `OffscreenCanvas`) and written (32 per
  transaction). Each photo gets a 360 px JPEG thumbnail (`bytea`) and two
  vectors from a 32×32 copy in OKLab (`features.js`):
  - `palette vector(64)`: how much of the picture is each colour
  - `sig vector(112)`: palette + the average colour of a 4×4 grid
- **Searching**: HNSW indexes (`vector_cosine_ops`) on both. "More like this"
  orders by `sig <=> …`, colour search by `palette <=>` a one-colour palette,
  and near-duplicates is every photo's nearest neighbour through a
  `CROSS JOIN LATERAL`.
- **Live**: a `FileSystemObserver` on the folder rescans when anything adds,
  changes or deletes a photo while the app is open.
- **The full-size photo** in the side panel is `fileHandle.url()`: an
  `app://` URL straight from disk, no copy through JavaScript.
- **SQL**: the SQL button opens a drawer onto the database. It's yours.
  `current_setting('lookalike.root')` is the open folder.

## Testing

`LOOKALIKE_LIBRARY=/a/folder` skips the picker. With `LOOKALIKE_SELFTEST=1`
as well, the page drives itself and prints `lookalike: PASS|FAIL …` lines in
the dev console. It expects a library with a `copies/` folder of shrunken
copies of other photos in it, and a yellow picture or two (the macOS
wallpaper thumbnails in `/System/Library/Desktop Pictures/.thumbnails`, made
into JPEGs with `sips`, do nicely).
