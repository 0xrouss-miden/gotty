import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { candidateSlot, cleanCommit, retainCandidate } from './release/candidate.mjs';
import { verifyVersion } from './release/version.mjs';

const { values } = parseArgs({
  options: { 'package-only': { type: 'boolean' }, testnet: { type: 'boolean' }, candidate: { type: 'boolean' } },
});
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run verification through npm run verify.');

function run(args, env = process.env) {
  console.log(`\n> npm ${args.join(' ')}`);
  execFileSync(process.execPath, [npm, ...args], { env, stdio: 'inherit' });
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

// Both development installs are part of the same fresh-checkout workflow.
function checkNodeEngines() {
  const expected = readJson('package.json').engines.node;
  assert.equal(readJson('examples/package.json').engines.node, expected, 'The examples and workspace must support the same Node versions.');
  for (const path of ['package-lock.json', 'examples/package-lock.json']) {
    assert.equal(readJson(path).packages[''].engines.node, expected, 'Refresh the Node range in ' + path);
  }
}

function packageFiles(workspace) {
  const sources = readdirSync(join(workspace, 'src'), { recursive: true }).filter(file => file.endsWith('.ts'));
  const docs = workspace === 'bridge'
    ? ['NOTICE', ...readdirSync('bridge').filter(file => file.endsWith('.md'))]
    : ['README.md', ...readdirSync('sdk/guides', { recursive: true }).filter(file => /\.(md|ts)$/.test(file)).map(file => `guides/${file}`)];
  return [
    'package.json', ...docs,
    ...sources.flatMap(file => ['.js', '.d.ts'].map(ext => `dist/${file.slice(0, -3)}${ext}`)),
  ].map(file => file.replaceAll('\\', '/')).sort();
}

function pack(workspace, destination) {
  mkdirSync(destination);
  const result = execFileSync(process.execPath, [npm, 'pack', '--json', '--workspace', './' + workspace, '--pack-destination', destination],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  const [archive] = JSON.parse(result);
  const manifest = readJson(join(workspace, 'package.json'));
  assert.equal(archive.name, manifest.name);
  assert.equal(archive.version, manifest.version);
  const files = archive.files.map(file => file.path).sort();
  assert.deepEqual(files, packageFiles(workspace), `Check ${manifest.name} for stale dist files or missing package outputs.`);
  const stores = workspace === 'sdk' ? Object.values(manifest.imports['#session-store']) : [];
  for (const path of [...Object.values(manifest.exports), ...stores]) {
    assert.ok(files.includes(path.slice(2)), `Missing package entry ${path}`);
    assert.ok(files.includes(path.slice(2).replace(/\.js$/, '.d.ts')), `Missing declaration for ${path}`);
  }
  const path = join(destination, archive.filename);
  const digest = createHash('sha256').update(readFileSync(path)).digest('hex');
  console.log(`${archive.filename} · ${files.length} files · ${archive.size} bytes · SHA-256 ${digest}`);
  return { path, digest };
}

function checkApi() {
  execFileSync(process.execPath, ['scripts/api/verify.mjs'], { stdio: 'inherit' });
}

if (values.candidate && (values['package-only'] || !values.testnet)) {
  throw new Error('A candidate requires full verification and read-only testnet sync. Use npm run beta:verify.');
}
const commit = values.candidate ? cleanCommit('Commit the candidate changes first.') : undefined;
if (commit) candidateSlot(commit);
else verifyVersion();
if (!values['package-only']) {
  run(['run', 'test:release']);
  checkNodeEngines();
  // Development must work before anything builds sdk/dist.
  run(['run', 'test:demo']);
  run(['run', 'build']);
  checkApi();
  run(['test']);
  // install-links copies the local SDK. Refresh it only after compiling the current source.
  run(['ci', '--prefix', 'examples', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund']);
  run(['run', 'lint']);
  run(['run', 'build', '--prefix', 'examples']);
  run(['test', '--prefix', 'examples']);
  run(['run', 'test:examples']);
}

const dir = mkdtempSync(join(tmpdir(), 'gotty-verify-'));
try {
  if (!values['package-only']) pack('bridge', join(dir, 'bridge'));
  const archive = pack('sdk', join(dir, 'first'));
  if (values['package-only']) {
    // Full verification has already run these export checks as part of npm test.
    checkApi();
    execFileSync(process.execPath, ['--experimental-strip-types', '--test', 'sdk/tests/public-api.test.ts'], { stdio: 'inherit' });
  }
  const rebuilt = pack('sdk', join(dir, 'second'));
  assert.equal(rebuilt.digest, archive.digest, 'Packing the SDK twice produced different bytes.');
  // A separate compatibility run must never replace the same-archive Mainnet checks.
  const env = { ...process.env, GOTTY_SDK_TARBALL: archive.path, GOTTY_DAPP_TARBALL: archive.path, GOTTY_TESTNET_MERCHANT_TARBALL: '' };
  run(['run', 'test:skill'], env);
  run(['run', 'check:performance'], env);
  run(['run', 'test:package'], env);
  run(['run', 'test:next'], env);
  run(['run', 'test:dapp'], env);
  if (values.testnet) run(['run', 'check:testnet'], env);
  if (commit) {
    assert.equal(cleanCommit('The checkout changed during verification.'), commit, 'HEAD changed during verification.');
    console.log('Verified private testnet candidate in ' + retainCandidate(archive, commit));
    run(['run', 'beta:trial']);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
