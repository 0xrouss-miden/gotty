import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';

const sdk = '@gotty/miden';
const heading = '## Unreleased';
const installGuides = ['README.md', 'sdk/README.md', 'trials/first-payment/START.md'];
const archive = version => 'gotty-miden-' + version + '.tgz';
const read = (root, path) => fs.readFileSync(join(root, path), 'utf8');

function parts(version) {
  assert.match(version, /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-dev\.(?:0|[1-9]\d*)$/,
    'Choose a private version such as 0.24.0-dev.12.');
  return version.replace('-dev.', '.').split('.').map(BigInt);
}

export function verifyVersion(root = '.') {
  const json = path => JSON.parse(read(root, path));
  const manifest = json('sdk/package.json');
  assert.equal(manifest.name, sdk);
  assert.equal(manifest.private, true, 'The beta must remain private.');
  const { version } = manifest;
  parts(version);
  const lock = json('package-lock.json').packages;
  assert.equal(json('demo/package.json').dependencies[sdk], version, 'Update the demo dependency.');
  assert.equal(lock.sdk.version, version, 'Update the SDK workspace lock.');
  assert.equal(lock.demo.dependencies[sdk], version, 'Update the demo workspace lock.');
  assert.equal(json('examples/package-lock.json').packages['node_modules/' + sdk].version, version, 'Update the examples lock.');
  assert.ok(read(root, 'sdk/README.md').includes('Private development build ' + version + '.'));
  for (const path of installGuides) {
    // Join shell line continuations in the narrow-screen example.
    const guide = read(root, path).replace(/\\\r?\n[ \t]*/g, '');
    assert.ok(guide.includes('npm install ./vendor/' + archive(version)), 'Update the install command in ' + path);
    for (const [filename] of guide.matchAll(/gotty-miden-[\w.-]+\.tgz/g)) {
      assert.equal(filename, archive(version), 'Stale SDK archive in ' + path);
    }
  }
  const sections = read(root, 'CHANGELOG.md').split(/^## /m);
  assert.equal(sections[1]?.split('\n')[0], 'Unreleased');
  assert.equal(sections[2]?.split('\n')[0], version, 'The latest changelog entry must match the SDK.');
  assert.match(sections[2], /^- \S/m, 'Add a release note for the SDK.');
  return version;
}

export function prepareVersion(next, root = '.') {
  const version = verifyVersion(root);
  const current = parts(version);
  const target = parts(next);
  const changed = current.findIndex((part, index) => part !== target[index]);
  assert.ok(changed !== -1 && target[changed] > current[changed], 'Choose a newer development version.');

  // Validate every expected edit before writing. Preserve the formatting of the
  // hand-edited manifests and leave historical versions in the changelog alone.
  const edits = [];
  function edit(path, update) {
    const source = read(root, path);
    edits.push({ path: join(root, path), source, result: update(source) });
  }
  for (const [path, count] of [
    ['sdk/package.json', 1], ['demo/package.json', 1], ['package-lock.json', 2], ['examples/package-lock.json', 1],
  ]) {
    edit(path, text => {
      const token = JSON.stringify(version);
      assert.equal(text.split(token).length - 1, count, 'Unexpected version references in ' + path);
      return text.replaceAll(token, JSON.stringify(next));
    });
  }
  for (const path of installGuides) {
    edit(path, text => text
      .replace('Private development build ' + version + '.', 'Private development build ' + next + '.')
      .replaceAll(archive(version), archive(next)));
  }
  edit('CHANGELOG.md', text => {
    const notes = text.split(/^## /m)[1];
    assert.match(notes, /^- \S/m, 'Add release notes under Unreleased before preparing a version.');
    return text.replace(/^## Unreleased$/m, heading + '\n\n## ' + next);
  });

  // A failed write may have truncated its target. Include it in rollback.
  const attempted = [];
  try {
    for (const entry of edits) {
      attempted.push(entry);
      fs.writeFileSync(entry.path, entry.result);
    }
    assert.equal(verifyVersion(root), next);
  } catch (error) {
    const failures = [];
    for (const { path, source } of attempted.reverse()) {
      try {
        if (fs.readFileSync(path, 'utf8') !== source) fs.writeFileSync(path, source);
      } catch (failure) {
        // A broken file must not stop restoration of the other manifests.
        failures.push(failure);
      }
    }
    if (failures.length) {
      throw new AggregateError([error, ...failures], 'Version preparation failed and some files could not be restored.', { cause: error });
    }
    throw error;
  }
}
