import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readCandidate } from '../../scripts/release/candidate.mjs';

const { version, filename, bytes, sums } = readCandidate();
const env = { ...process.env, TZ: 'UTC', LC_ALL: 'C', COPYFILE_DISABLE: '1', ZIPOPT: '' };
const tar = (...args) => execFileSync('tar', args, { input: bytes, env, encoding: 'utf8' });
const extract = path => tar('-xOzf', '-', 'package/' + path);
const manifest = JSON.parse(extract('package.json'));
assert.equal(manifest.name, '@gotty/miden');
assert.equal(manifest.version, version, 'The packaged SDK version differs from the verified candidate.');
assert.deepEqual(manifest.peerDependencies, JSON.parse(readFileSync('sdk/package.json', 'utf8')).peerDependencies);

// Read only participant materials from the verified tarball. Never zip an evidence directory.
const guides = tar('-tzf', '-').split('\n').filter(path => /^package\/guides\/[\w.-]+\.(md|ts)$/.test(path));
const brief = readFileSync('trials/first-payment/START.md', 'utf8').replaceAll('](../../sdk/', '](quickstart/');
const files = new Map([['START.md', brief], ['SHA256SUMS', sums], [filename, bytes], ['quickstart/README.md', extract('README.md')]]);
for (const path of guides) {
  const relative = path.slice('package/'.length);
  files.set('quickstart/' + relative, extract(relative));
}
for (const [, target] of brief.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
  assert.ok(files.has(target), 'Missing participant guide ' + target);
}

const base = 'artifacts/trials';
mkdirSync(base, { recursive: true, mode: 0o700 });
const output = join(base, version);
const stage = mkdtempSync(join(base, '.first-payment-'));
const kit = join(stage, 'gotty-trial');
const zip = 'gotty-trial.zip';
try {
  mkdirSync(join(kit, 'quickstart/guides'), { recursive: true });
  const entries = [...files.keys()].sort();
  for (const entry of entries) {
    const path = join(kit, entry);
    writeFileSync(path, files.get(entry), { mode: 0o600 });
    // ZIP stores local time and permissions even when extra attributes are stripped.
    utimesSync(path, 946684800, 946684800);
  }
  execFileSync('zip', ['-q', '-X', zip, ...entries.map(entry => 'gotty-trial/' + entry)], { cwd: stage, env });
  rmSync(kit, { recursive: true });
  const digest = createHash('sha256').update(readFileSync(join(stage, zip))).digest('hex');
  const checksum = digest + '  ' + zip + '\n';
  if (existsSync(output)) {
    assert.equal(readFileSync(join(output, 'SHA256SUMS'), 'utf8'), checksum, 'Preserve the previous trial and prepare a new version.');
    assert.ok(readFileSync(join(output, zip)).equals(readFileSync(join(stage, zip))), 'The retained trial ZIP has changed.');
  } else {
    writeFileSync(join(stage, 'SHA256SUMS'), checksum);
    renameSync(stage, output);
  }
  console.log(digest + '  ' + join(output, zip));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
