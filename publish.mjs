// Tests the app, stamps a new version and puts it online. Installed copies then
// offer the new release for manual activation. Run with "Publish Update.cmd" or: node publish.mjs
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const wrangler = process.env.WRANGLER || join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const parts = ['index.html', 'app.js', 'style.css', 'tts-worker.js', 'sound-worker.js', 'sw.js', 'version.js', 'app.webmanifest', 'icon.svg', 'sample.txt', '_headers', 'lib', 'icons', 'vendor'];
const branch = process.argv.includes('--preview') ? 'preview' : 'main';   // preview goes to a test address
const run = (args, cwd) => {
  if (spawnSync(process.execPath, args, { cwd, stdio: 'inherit', env: { ...process.env, CI: '1' } }).status !== 0) {
    console.error('\nStopped. Nothing new was published.'); process.exit(1);
  }
};

run(['--test', 'test/run.mjs', 'test/sync.mjs', 'test/core.mjs'], root);
const work = await mkdtemp(join(tmpdir(), 'lantern-')), site = join(work, 'public');
try {
  for (const p of ['functions', 'wrangler.toml']) await cp(join(root, p), join(work, p), { recursive: true });
  for (const p of parts) await cp(join(root, p), join(site, p), { recursive: true });
  const d = new Date(), two = (n) => String(n).padStart(2, '0');
  const version = `${d.getFullYear()}.${two(d.getMonth() + 1)}.${two(d.getDate())}.${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
  const files = (await readdir(site, { recursive: true, withFileTypes: true })).filter((f) => f.isFile())
    .map((f) => join(f.parentPath, f.name).slice(site.length + 1).replaceAll('\\', '/'))
    // The voice engine is saved on first use. The rest is saved when the app installs.
    .filter((f) => !['_headers', 'sw.js', 'index.html'].includes(f) && !/^vendor\/(?!.*\.woff2$|lamejs\.js$)/.test(f));
  await writeFile(join(site, 'version.js'), `export const VERSION = '${version}';\n`);
  const sw = await readFile(join(site, 'sw.js'), 'utf8');
  await writeFile(join(site, 'sw.js'), sw.replace("'__VERSION__'", `'${version}'`).replace("['__FILES__']", JSON.stringify(await Promise.all([['./', 'index.html'], ...files.map((f) => [f, f])].map(async ([path, f]) => [path, createHash('sha256').update(await readFile(join(site, f))).digest('hex')])))));
  run([wrangler, 'pages', 'deploy', '--branch', branch, '--commit-dirty=true'], work);
  console.log("Published version " + version);
} finally { await rm(work, { recursive: true, force: true }).catch(() => {}); }

