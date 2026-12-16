// Copies the media libraries into the extension (extension pages can't resolve bare imports).
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
const root = new URL('../', import.meta.url);
const mb = new URL('node_modules/mediabunny/', root);
const mp3 = new URL('node_modules/@mediabunny/mp3-encoder/', root);
const out = new URL('extension/vendor/', root);

await mkdir(out, { recursive: true });
await copyFile(new URL('dist/bundles/mediabunny.min.mjs', mb), new URL('mediabunny.mjs', out));
await copyFile(new URL('dist/bundles/mediabunny.worker.js', mb), new URL('mediabunny.worker.js', out));
await copyFile(new URL('LICENSE', mb), new URL('LICENSE-mediabunny.txt', out));
await copyFile(new URL('dist/bundles/mediabunny-mp3-encoder.worker.js', mp3), new URL('mp3-encoder.worker.js', out));
const code = await readFile(new URL('dist/bundles/mediabunny-mp3-encoder.min.mjs', mp3), 'utf8');
const patched = code.replace(/from\s*"mediabunny"/, 'from"./mediabunny.mjs"');
if (patched === code) throw new Error('mediabunny import not found in the MP3 encoder bundle');
await writeFile(new URL('mp3-encoder.mjs', out), patched);
console.log('vendor files updated');
