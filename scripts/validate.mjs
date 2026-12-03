import { readFile } from 'node:fs/promises';
import { access } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

const required = ['index.html', 'aura-1.js', 'aura-2.js', 'sw.js', 'manifest.webmanifest', 'feed.json', 'icon.svg'];
const fail = (message) => { console.error(`✖ ${message}`); process.exitCode = 1; };

for (const file of required) {
  try { await access(file); } catch { fail(`Missing required file: ${file}`); }
}

for (const file of ['aura-1.js', 'aura-2.js', 'sw.js']) {
  try { execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' }); console.log(`✓ syntax ${file}`); }
  catch (error) { fail(`Invalid JavaScript: ${file}\n${error.stderr?.toString() || ''}`); }
}

for (const file of ['manifest.webmanifest', 'feed.json']) {
  try { JSON.parse(await readFile(file, 'utf8')); console.log(`✓ json ${file}`); }
  catch (error) { fail(`Invalid JSON: ${file} (${error.message})`); }
}

const app = await readFile('aura-1.js', 'utf8');
const sw = await readFile('sw.js', 'utf8');
const appVersion = app.match(/AURA_VERSION\s*=\s*['"]([^'"]+)/)?.[1];
const swVersion = sw.match(/VERSION\s*=\s*['"]aura-([^'"]+)/)?.[1];
if (!appVersion || appVersion !== swVersion) fail(`Version mismatch: app=${appVersion || 'missing'} sw=${swVersion || 'missing'}`);
else console.log(`✓ version ${appVersion}`);

const manifest = JSON.parse(await readFile('manifest.webmanifest', 'utf8'));
for (const icon of manifest.icons || []) {
  try { await access(icon.src); } catch { fail(`Manifest icon is missing: ${icon.src}`); }
}

for (const icon of manifest.icons || []) {
  const path = `./${icon.src.replace(/^\.\//, '')}`;
  if (!sw.includes(`'${path}'`) && !sw.includes(`"${path}"`)) {
    fail(`PWA icon is not precached by sw.js: ${icon.src}`);
  }
}

const feed = JSON.parse(await readFile('feed.json', 'utf8'));
for (const item of feed.items || []) {
  for (const field of ['src', 'thumb']) {
    const value = item?.[field];
    if (!value || /^(https?:|blob:|data:)/i.test(value)) continue;
    try { await access(value.split('?')[0].split('#')[0]); }
    catch { fail(`Feed item ${item.id || '(unnamed)'} has a missing ${field}: ${value}`); }
  }
}
console.log(`✓ feed media ${(feed.items || []).length} item(s)`);
console.log('Validation complete.');
if (process.exitCode) process.exit(1);
