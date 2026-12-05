// Copies the browser half of PGlite (and the pgvector extension) out of
// node_modules into src/frontend/vendor/pglite/, where the page can load
// it: the app's pages are served from src/frontend, and node_modules never
// ships. Runs as npm's postinstall.
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'node_modules', '@electric-sql', 'pglite', 'dist');
const out = join(root, 'src', 'frontend', 'vendor', 'pglite');
if (!existsSync(dist)) throw new Error('no ' + dist + ': run npm install');

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'fs'), { recursive: true });
mkdirSync(join(out, 'vector'), { recursive: true });
for (const f of ['index.js', 'pglite.wasm', 'pglite.data', 'vector.tar.gz']) cpSync(join(dist, f), join(out, f));
for (const f of readdirSync(dist)) if (/^chunk-.*\.js$/.test(f)) cpSync(join(dist, f), join(out, f));
cpSync(join(dist, 'fs', 'base.js'), join(out, 'fs', 'base.js'));
cpSync(join(dist, 'vector', 'index.js'), join(out, 'vector', 'index.js'));
console.log('PGlite + pgvector → src/frontend/vendor/pglite');
