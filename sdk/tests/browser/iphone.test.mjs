import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync } from 'node:fs';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { buildConsumer, consumerProject } from './consumer.mjs';

const run = promisify(execFile);
const xcode = process.env.DEVELOPER_DIR ?? '/Applications/Xcode.app/Contents/Developer';
const simctl = async (...args) =>
  (await run('xcrun', ['simctl', ...args], { env: { ...process.env, DEVELOPER_DIR: xcode } })).stdout.trim();

// Find the pages of this simulator through its own launchd. Other simulators and Safari on the Mac stay untouched.
async function pageProcesses(device) {
  const { stdout } = await run('ps', ['-Ao', 'pid=,ppid=,command='], { maxBuffer: 64e6 });
  const processes = Array.from(stdout.matchAll(/^ *(\d+) +(\d+) +(.*)$/gm), ([, pid, parent, command]) => ({ pid, parent, command }));
  const launchd = processes.find(({ command }) => command.includes('launchd_sim') && command.includes(device));
  return processes.filter(({ parent, command }) => parent === launchd?.pid && command.includes('com.apple.WebKit.WebContent'))
    .map(({ pid }) => Number(pid));
}

// A real iPhone freezes the page seconds after the user moves to the wallet app. The simulator keeps it running,
// so stop the page's processes instead. The session runs on MockChain and needs no network, key or phone.
test('a Miden session survives an iPhone freezing its page', { timeout: 480_000 }, async t => {
  assert.ok(existsSync(xcode), 'Install Xcode with an iPhone 17 simulator, or set DEVELOPER_DIR to its developer folder.');
  t.diagnostic('SDK from ' + (process.env.GOTTY_SDK_TARBALL ?? 'this checkout'));
  const { dir, open } = await consumerProject(t, 'gotty-iphone-', (path, signal) =>
    buildConsumer(path, signal, process.env.GOTTY_SDK_TARBALL, 'iphone.js'));
  const reports = new EventEmitter();
  let requested = false;
  const { preview } = await import('vite');
  const server = await open(() => preview({
    root: dir, configFile: false, logLevel: 'error', preview: { host: '127.0.0.1', port: 0 },
    plugins: [{ name: 'page-reports', configurePreviewServer({ middlewares }) {
      middlewares.use((request, response, next) => { requested = true; next(); });
      middlewares.use('/report', async (request, response) => {
        reports.emit(request.url.slice(1), await json(request));
        response.end();
      });
    } }],
  }));
  // Node drops idle connections after a few seconds. If Safari asks for a script just then, the import fails.
  server.httpServer.keepAliveTimeout = 0;
  const reported = step => once(reports, step, { signal: AbortSignal.any([t.signal, AbortSignal.timeout(120_000)]) })
    .then(([state]) => state);

  const { device } = await open(async () => {
    const created = await simctl('create', 'gotty-check', 'iPhone 17');
    return { device: created, close: async () => {
      await simctl('shutdown', created).catch(() => undefined);
      await simctl('delete', created);
    } };
  });
  await simctl('bootstatus', device, '-b');
  const opened = reported('opened');
  // Safari can take longer to start than openurl waits. Ask again only if the page was never requested.
  for (let attempt = 0; !requested; attempt++) {
    assert.ok(attempt < 5, 'Safari did not open the page.');
    await simctl('openurl', device, 'http://localhost:' + server.httpServer.address().port).catch(() => undefined);
    for (let i = 0; i < 30 && !requested; i++) await delay(500, undefined, { signal: t.signal });
  }
  const healthy = { ended: false, notes: 1, locks: 1, stores: 1 };
  assert.deepEqual(await opened, healthy);

  const hidden = reported('hidden');
  await simctl('launch', device, 'com.apple.Preferences');
  await hidden;
  await delay(4_000, undefined, { signal: t.signal });
  const pages = await pageProcesses(device);
  assert.ok(pages.length, 'Found no page to freeze.');
  try {
    for (const pid of pages) process.kill(pid, 'SIGSTOP');
    await delay(35_000, undefined, { signal: t.signal });
  } finally {
    for (const pid of pages) {
      try { process.kill(pid, 'SIGCONT'); } catch { /* iOS already ended this one. */ }
    }
  }
  const returned = reported('returned').catch(cause => {
    throw new Error('The page did not come back. iOS closes frozen pages when memory is short. Repeat this on an idle Mac.', { cause });
  });
  await simctl('launch', device, 'com.apple.mobilesafari');
  assert.deepEqual(await returned, healthy);
});
