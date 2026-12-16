import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { candidateSlot, retainCandidate } from './candidate.mjs';
import { prepareVersion, verifyVersion } from './version.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'gotty-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of ['sdk/package.json', 'demo/package.json', 'package-lock.json', 'examples/package-lock.json',
    'README.md', 'sdk/README.md', 'CHANGELOG.md', 'scripts/release/checklist.md']) cpSync(path, join(root, path));
  const read = path => readFileSync(join(root, path), 'utf8');
  const write = (path, body) => writeFileSync(join(root, path), body);
  const current = verifyVersion(root);
  const [version, number] = current.split('-dev.');
  const next = version + '-dev.' + (BigInt(number) + 1n);
  return { root, read, write, current, next };
}

test('private version preparation updates both installs and promotes the curated release notes', t => {
  const { root, read, write, current, next } = fixture(t);
  const note = '- Test the new candidate.';
  write('CHANGELOG.md', read('CHANGELOG.md').replace('## Unreleased', '## Unreleased\n\n' + note));
  prepareVersion(next, root);
  assert.equal(verifyVersion(root), next);
  assert.ok(read('CHANGELOG.md').includes('## Unreleased\n\n## ' + next + '\n\n' + note));
  assert.ok(read('CHANGELOG.md').includes('## ' + current + '\n'));
  assert.ok(read('sdk/README.md').includes('sdk/gotty-miden-' + next + '.tgz'));
  for (const path of ['README.md', 'sdk/README.md']) {
    assert.ok(read(path).includes('./vendor/gotty-miden-' + next + '.tgz'), path);
    assert.ok(!read(path).includes('./vendor/gotty-miden-' + current + '.tgz'), path);
  }
  assert.equal(existsSync(join(root, 'artifacts')), false);
});

test('a stale installation command in either README blocks version preparation', t => {
  const { root, next, current, read, write } = fixture(t);
  for (const path of ['README.md', 'sdk/README.md']) {
    const original = read(path);
    write(path, original.replace('./vendor/gotty-miden-' + current, './vendor/gotty-miden-0.0.0'));
    assert.throws(() => prepareVersion(next, root), /Update the install command/);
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
    'README.md', 'sdk/README.md', 'CHANGELOG.md'];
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
