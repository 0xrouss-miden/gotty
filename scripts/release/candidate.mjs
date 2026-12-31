import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { verifyVersion } from './version.mjs';

export function cleanCommit(message, root = '.') {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  assert.equal(git('status', '--porcelain', '--untracked-files=normal'), '', message);
  return git('rev-parse', '--verify', 'HEAD');
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function candidatePaths(root) {
  const version = verifyVersion(root);
  return { version, filename: 'gotty-miden-' + version + '.tgz', output: join(root, 'artifacts', version) };
}

// Use the original verified bytes even when another build has the same version.
export function readCandidate(root = '.') {
  const { version, filename, output } = candidatePaths(root);
  const read = path => readFileSync(join(output, path), 'utf8');
  const record = JSON.parse(read('verification.json'));
  assert.match(record.commit, commitId, 'Include the verified Git commit.');
  assert.equal(record.command, 'npm run beta:verify');
  assert.equal(record.name, '@gotty/miden');
  assert.equal(record.version, version);
  assert.equal(record.filename, filename);
  const bytes = readFileSync(join(output, filename));
  assert.equal(sha256(bytes), record.sha256, 'The retained SDK archive has changed. Preserve the original evidence.');
  assert.equal(bytes.length, record.bytes);
  assert.equal(sha256(gunzipSync(bytes)), record.tarSha256);
  const sums = read('SHA256SUMS');
  assert.equal(sums, record.sha256 + '  ' + filename + '\n', 'The retained checksum file no longer matches this candidate.');
  return { version, filename, bytes, sums };
}

// Check for a previous candidate both before spending time on builds and again
// at retention. A second process could have filled the slot in the meantime.
export function candidateSlot(commit, root = '.') {
  const { version, filename, output } = candidatePaths(root);
  assert.match(commit, commitId, 'Include the verified Git commit.');
  if (!existsSync(output)) return { version, filename, output };
  const previous = JSON.parse(readFileSync(join(output, 'verification.json'), 'utf8'));
  assert.equal(previous.commit, commit, 'A different candidate already exists. Preserve it and prepare another version.');
  return { version, filename, output, previous };
}

// Retain only the bytes exercised by the installed consumers and live sync.
export function retainCandidate(archive, commit, root = '.') {
  const { version, filename, output, previous } = candidateSlot(commit, root);
  const bytes = readFileSync(archive.path);
  const digest = sha256(bytes);
  assert.equal(digest, archive.digest, 'The tested archive changed during verification.');
  const record = {
    name: '@gotty/miden', version, commit, filename, sha256: digest, bytes: bytes.length,
    // Different zlib builds can compress an identical tar stream differently.
    tarSha256: sha256(gunzipSync(bytes)), zlib: process.versions.zlib,
    node: process.version, npm: process.env.npm_config_user_agent?.match(/^npm\/([\d.]+)/)?.[1],
    platform: process.platform, arch: process.arch,
    command: 'npm run beta:verify', verifiedAt: new Date().toISOString(),
  };
  const sums = digest + '  ' + filename + '\n';
  if (previous) {
    for (const key of ['name', 'version', 'filename', 'sha256', 'tarSha256', 'bytes']) {
      assert.equal(previous[key], record[key], 'A different candidate already exists. Preserve it and prepare another version.');
    }
    assert.ok(readCandidate(root).bytes.equals(bytes), 'The retained archive differs from the tested bytes.');
    assert.ok(existsSync(join(output, 'checklist.md')), 'Keep the original release checklist with the package.');
    return output;
  }

  mkdirSync(join(root, 'artifacts'), { recursive: true });
  const staging = mkdtempSync(join(root, 'artifacts', '.staging-'));
  try {
    writeFileSync(join(staging, filename), bytes);
    writeFileSync(join(staging, 'SHA256SUMS'), sums);
    writeFileSync(join(staging, 'verification.json'), JSON.stringify(record, null, 2) + '\n');
    const checklist = readFileSync(join(root, 'scripts/release/checklist.md'), 'utf8');
    writeFileSync(join(staging, 'checklist.md'), [
      '# @gotty/miden ' + version, '', 'Source commit `' + commit + '`', '', 'SHA-256 `' + digest + '`', '', checklist,
    ].join('\n'));
    renameSync(staging, output);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return output;
}
