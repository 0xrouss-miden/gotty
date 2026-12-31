import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { candidateSlot, retainCandidate } from './candidate.mjs';
import { prepareVersion, verifyVersion } from './version.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'gotty-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of ['sdk/package.json', 'demo/package.json', 'package-lock.json', 'examples/package-lock.json',
    'README.md', 'sdk/README.md', 'trials/first-payment/START.md', 'CHANGELOG.md', 'scripts/release/checklist.md']) cpSync(path, join(root, path));
  const read = path => readFileSync(join(root, path), 'utf8');
  const write = (path, body) => writeFileSync(join(root, path), body);
  const current = verifyVersion(root);
  const [version, number] = current.split('-dev.');
  const next = version + '-dev.' + (BigInt(number) + 1n);
  return { root, read, write, current, next };
}

test('private version preparation updates the installs and participant brief and promotes the curated release notes', t => {
  const { root, read, write, current, next } = fixture(t);
  const note = '- Test the new candidate.';
  write('CHANGELOG.md', read('CHANGELOG.md').replace('## Unreleased', '## Unreleased\n\n' + note));
  prepareVersion(next, root);
  assert.equal(verifyVersion(root), next);
  assert.ok(read('CHANGELOG.md').includes('## Unreleased\n\n## ' + next + '\n\n' + note));
  assert.ok(read('CHANGELOG.md').includes('## ' + current + '\n'));
  assert.ok(read('sdk/README.md').includes('sdk/gotty-miden-' + next + '.tgz'));
  for (const path of ['README.md', 'sdk/README.md', 'trials/first-payment/START.md']) {
    assert.ok(read(path).includes('./vendor/gotty-miden-' + next + '.tgz'), path);
    assert.ok(!read(path).includes('./vendor/gotty-miden-' + current + '.tgz'), path);
  }
  assert.equal(existsSync(join(root, 'artifacts')), false);
});

test('a stale installation command in a README or the participant brief blocks version preparation', t => {
  const { root, next, current, read, write } = fixture(t);
  for (const path of ['README.md', 'sdk/README.md', 'trials/first-payment/START.md']) {
    const original = read(path);
    write(path, original.replace('./vendor/gotty-miden-' + current, './vendor/gotty-miden-0.0.0'));
    assert.throws(() => prepareVersion(next, root), /Update the install command/);
    write(path, original + '\nUse gotty-miden-0.0.0.tgz instead.\n');
    assert.throws(() => verifyVersion(root), /Stale SDK archive/);
    write(path, original);
  }
});

test('an invalid version, missing notes or drifted lock fails before writing any manifest', t => {
  const { root, next, current, read, write } = fixture(t);
  const before = read('sdk/package.json');
  const writes = t.mock.method(fs, 'writeFileSync');
  for (const version of [current, '0.0.0-dev.0', '1.0.0', '0.1.0-beta.1', '../private', '1.2.3-dev.01']) {
    assert.throws(() => prepareVersion(version, root), /development version|private version/);
  }
  write('CHANGELOG.md', '# Changes\n\n## Unreleased\n\n## ' + current + '\n\n- Earlier release.\n');
  assert.throws(() => prepareVersion(next, root), /release notes/);
  write('examples/package-lock.json', read('examples/package-lock.json').replace(current, '0.0.0'));
  assert.throws(() => prepareVersion(next, root), /examples lock/);
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(read('sdk/package.json'), before);
});

test('an unwritable changelog rolls back every earlier version edit', t => {
  const { root, read, write, next, current } = fixture(t);
  write('CHANGELOG.md', read('CHANGELOG.md').replace('## Unreleased', '## Unreleased\n\n- Test rollback.'));
  const paths = ['sdk/package.json', 'demo/package.json', 'package-lock.json', 'examples/package-lock.json',
    'README.md', 'sdk/README.md', 'trials/first-payment/START.md', 'CHANGELOG.md'];
  const before = paths.map(read);
  const denied = new Error('Read-only changelog');
  t.mock.method(fs, 'writeFileSync', (path, body) => {
    if (path === join(root, 'CHANGELOG.md')) throw denied;
    writeFileSync(path, body);
  });
  assert.throws(() => prepareVersion(next, root), error => error === denied);
  assert.deepEqual(paths.map(read), before);
  assert.equal(verifyVersion(root), current);
});

test('a partial write and failed restore report both errors and still restore the other files', t => {
  const { root, read, write, next, current } = fixture(t);
  write('CHANGELOG.md', read('CHANGELOG.md').replace('## Unreleased', '## Unreleased\n\n- Test rollback.'));
  const failure = new Error('Disk full');
  const rollback = new Error('Restore failed');
  let damaged = false;
  t.mock.method(fs, 'writeFileSync', (path, body) => {
    if (path !== join(root, 'sdk/README.md')) return writeFileSync(path, body);
    if (damaged) throw rollback;
    damaged = true;
    writeFileSync(path, body.slice(0, 10));
    throw failure;
  });
  assert.throws(() => prepareVersion(next, root), error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [failure, rollback]);
    return true;
  });
  for (const path of ['sdk/package.json', 'demo/package.json', 'package-lock.json', 'examples/package-lock.json']) {
    assert.ok(read(path).includes(current));
    assert.ok(!read(path).includes(next));
  }
});

test('only the exact tested archive can be retained and a repeat preserves manual evidence', t => {
  const { root, current, read, write } = fixture(t);
  const commit = 'a'.repeat(40);
  const payload = 'the bytes installed by both consumers';
  const bytes = gzipSync(payload);
  const digest = createHash('sha256').update(bytes).digest('hex');
  write('copy.tgz', bytes);
  const archive = { path: join(root, 'copy.tgz'), digest };
  assert.throws(() => retainCandidate({ ...archive, digest: 'wrong' }, commit, root), /archive changed/);
  assert.equal(existsSync(join(root, 'artifacts')), false);
  const output = retainCandidate(archive, commit, root);
  const filename = 'gotty-miden-' + current + '.tgz';
  assert.deepEqual(readFileSync(join(output, filename)), bytes);
  assert.equal(readFileSync(join(output, 'SHA256SUMS'), 'utf8'), digest + '  ' + filename + '\n');
  const record = JSON.parse(read('artifacts/' + current + '/verification.json'));
  assert.equal(record.commit, commit);
  assert.equal(record.sha256, digest);
  assert.equal(record.tarSha256, createHash('sha256').update(payload).digest('hex'));
  assert.equal(record.zlib, process.versions.zlib);
  assert.equal(record.node, process.version);
  assert.ok(readFileSync(join(output, 'checklist.md'), 'utf8').includes(commit));
  writeFileSync(join(output, 'checklist.md'), 'Device testing in progress');
  assert.equal(retainCandidate(archive, commit, root), output);
  assert.throws(() => candidateSlot('b'.repeat(40), root), /different candidate/);
  assert.throws(() => retainCandidate(archive, 'b'.repeat(40), root), /different candidate/);
  // A different gzip header can wrap identical tar bytes. The exact archive still matters.
  const repacked = Buffer.from(bytes);
  repacked.writeUInt32LE(1, 4);
  write('copy.tgz', repacked);
  assert.throws(() => retainCandidate({
    ...archive, digest: createHash('sha256').update(repacked).digest('hex'),
  }, commit, root), /different candidate/);
  assert.equal(readFileSync(join(output, 'checklist.md'), 'utf8'), 'Device testing in progress');
  write('copy.tgz', bytes);
  writeFileSync(join(output, filename), 'different bytes');
  assert.throws(() => retainCandidate(archive, commit, root), /retained SDK archive has changed/);
});

function trial(t) {
  const { root, current, read, write } = fixture(t);
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const prepare = () => execFileSync(process.execPath, [resolve('trials/first-payment/prepare.mjs')],
    { cwd: root, stdio: 'pipe', encoding: 'utf8' });
  const dir = 'artifacts/' + current;
  const output = 'artifacts/trials/' + current;
  const filename = 'gotty-miden-' + current + '.tgz';
  const path = join(root, 'sdk.tgz');
  function retain(version = current) {
    cpSync('sdk/guides', join(root, 'package/guides'), { recursive: true });
    write('package/package.json', JSON.stringify({ ...JSON.parse(read('sdk/package.json')), version }));
    write('package/README.md', read('sdk/README.md'));
    execFileSync('tar', ['-czf', path, 'package'], { cwd: root });
    const bytes = readFileSync(path);
    retainCandidate({ path, digest: sha(bytes) }, 'b'.repeat(40), root);
    return bytes;
  }
  return { root, read, write, sha, prepare, retain, dir, output, filename };
}

test('the trial ZIP contains the original SDK, its guides and participant instructions only', t => {
  const { root, read, write, sha, prepare, retain, dir, output, filename } = trial(t);
  const bytes = retain();
  write(dir + '/private.md', 'observer notes');
  write(dir + '/checklist.md', 'manual evidence');
  const zip = join(root, output, 'gotty-trial.zip');
  const first = prepare();
  assert.equal(prepare(), first);
  assert.equal(read(output + '/SHA256SUMS'), sha(readFileSync(zip)) + '  gotty-trial.zip\n');
  const entry = name => execFileSync('unzip', ['-p', zip, 'gotty-trial/' + name]);
  const guides = fs.readdirSync(join(root, 'package/guides')).map(file => 'quickstart/guides/' + file);
  const entries = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(entries, ['START.md', 'SHA256SUMS', filename, 'quickstart/README.md', ...guides]
    .map(name => 'gotty-trial/' + name).sort());
  assert.ok(entry(filename).equals(bytes));
  assert.equal(entry('SHA256SUMS').toString(), read(dir + '/SHA256SUMS'));
  assert.equal(entry('START.md').toString(), read('trials/first-payment/START.md').replaceAll('](../../sdk/', '](quickstart/'));
  for (const guide of ['quickstart/README.md', ...guides]) {
    assert.equal(entry(guide).toString(), read(guide.replace('quickstart/', 'package/')));
  }
  write('trials/first-payment/START.md', read('trials/first-payment/START.md') + '\nChanged brief\n');
  assert.throws(prepare, /Preserve the previous trial/);
  assert.equal(read(output + '/SHA256SUMS'), sha(readFileSync(zip)) + '  gotty-trial.zip\n');
  assert.equal(read(dir + '/checklist.md'), 'manual evidence');
});

test('trial preparation fails closed on missing evidence, drift or a changed archive', t => {
  const { root, read, write, prepare, retain, dir, output, filename } = trial(t);
  assert.throws(prepare, /verification.json/);
  retain();
  const original = read(dir + '/verification.json');
  write(dir + '/verification.json', original.replace(filename, 'some-other-file.tgz'));
  assert.throws(prepare, /some-other-file/);
  write(dir + '/verification.json', original);
  const sums = read(dir + '/SHA256SUMS');
  write(dir + '/SHA256SUMS', 'unrelated digest');
  assert.throws(prepare, /retained checksum/);
  write(dir + '/SHA256SUMS', sums);
  write(dir + '/' + filename, 'changed');
  assert.throws(prepare, /retained SDK archive/);
  assert.equal(existsSync(join(root, output)), false);
});

test('renaming an older SDK and recomputing both checksums cannot pass the trial preflight', t => {
  const { prepare, retain } = trial(t);
  retain('0.0.0-dev.1');
  assert.throws(prepare, /packaged SDK version/);
});
