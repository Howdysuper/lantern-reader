// Download the exact runtime files used for this release. No installer or global changes.
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
const local = name => new URL('./vendor/' + name, import.meta.url);
const hashOf = data => createHash('sha256').update(data).digest('hex');
const files = JSON.parse(await readFile(local('manifest.json'), 'utf8'));
for (const {name,hash} of files) {
  if (!/^[a-z0-9_.-]+$/i.test(name)) throw Error('Invalid asset name');
  const old = await readFile(local(name)).catch(()=>null);
  if (old && hashOf(old)===hash) continue;
  if (process.argv.includes('--check')) throw Error('Missing or different: '+name);
  console.log('Fetching '+name);
  const res = await fetch('https://lantern-reader-nve.pages.dev/vendor/'+name);
  if (!res.ok) throw Error(name+': '+res.status);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (hashOf(bytes)!==hash) throw Error('Unexpected file: '+name);
  await writeFile(local(name),bytes);
}
console.log('Verified '+files.length+' runtime files.');
