import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// An aborted execFile can reject before the process has closed its files.
export async function runNode(args, options) {
  options.signal.throwIfAborted();
  const running = exec(process.execPath, args, options);
  const closed = new Promise(resolve => running.child.once('close', resolve));
  try { return await running; }
  finally { await closed; }
}

export const root = fileURLToPath(new URL('../../../', import.meta.url));

// Always install into a fresh project outside the workspace so hoisted dependencies cannot mask missing peers.
export async function installConsumer(dir, signal, { archive, dependencies = [] } = {}) {
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('Run this browser test through npm.');
  if (!archive) {
    const { stdout } = await runNode([npm, 'pack', '--json', '--workspace', './sdk', '--pack-destination', dir],
      { cwd: root, signal });
    archive = join(dir, JSON.parse(stdout)[0].filename);
  }
  signal.throwIfAborted();
  await writeFile(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  await runNode([npm, 'install', '--ignore-scripts', '--no-audit', '--no-fund',
    '--prefer-offline', resolve(archive), ...dependencies], { cwd: dir, signal });
  return resolve(archive);
}

// Keep the shared install fixture usable without loading a browser or Rollup's native bindings.
export async function buildConsumer(dir, signal, archive, entry) {
  const { build } = await import('vite');
  await installConsumer(dir, signal, { archive });
  signal.throwIfAborted();
  if (entry === 'package.js') {
    await copyFile(join(dir, 'node_modules/@gotty/miden/guides/first-payment.ts'), join(dir, 'first-payment.ts'));
  }
  if (['claim.js', 'iphone.js', 'rotate.js'].includes(entry)) await copyFile(new URL('../helpers/base-fee.ts', import.meta.url), join(dir, 'base-fee.ts'));
  if (entry === 'iphone.js' || entry === 'rotate.js') await copyFile(new URL('./claim.js', import.meta.url), join(dir, 'claim.js'));
  await writeFile(join(dir, 'index.html'), `<!doctype html><script type="module" src="/${entry}"></script>`);
  await copyFile(new URL('./' + entry, import.meta.url), join(dir, entry));
  signal.throwIfAborted();
  await build({ root: dir, configFile: false, logLevel: 'error', worker: { format: 'es' },
    resolve: { dedupe: ['@miden-sdk/miden-sdk'] }, build: { target: 'esnext' } });
}

export async function launchChrome() {
  const { chromium } = await import('playwright-core');
  const executablePath = process.env.GOTTY_CHROME_PATH;
  return chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' });
}

// Keep ownership through setup. A timeout can run t.after before an in-process
// build finishes writing, so transfer cleanup to the hook only after it settles.
export async function consumerProject(t, prefix, prepare) {
  t.signal.throwIfAborted();
  const dir = await mkdtemp(join(await realpath(tmpdir()), prefix));
  const remove = () => rm(dir, { recursive: true, force: true });
  try {
    t.signal.throwIfAborted();
    await prepare?.(dir, t.signal);
    t.signal.throwIfAborted();
  } catch (error) {
    await remove();
    throw error;
  }
  const cleanup = [remove];
  t.after(async () => {
    const errors = [];
    for (const close of cleanup.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Failed to close the browser fixture');
  });
  async function open(start) {
    t.signal.throwIfAborted();
    const resource = await start();
    if (t.signal.aborted) {
      await resource.close();
      t.signal.throwIfAborted();
    }
    cleanup.push(() => resource.close());
    return resource;
  }
  return { dir, open };
}

// Node can resolve t.test after a timeout. Only the parent's cancellation
// should prevent the next case or a read from the shared install.
export async function subtest(t, ...args) {
  t.signal.throwIfAborted();
  await t.test(...args);
  t.signal.throwIfAborted();
}

export async function launchConsumer(t, entry, archive = process.env.GOTTY_SDK_TARBALL) {
  const { dir, open } = await consumerProject(t, 'gotty-consumer-', (path, signal) => buildConsumer(path, signal, archive, entry));
  const { preview } = await import('vite');
  const server = await open(() => preview({ root: dir, configFile: false, logLevel: 'error', preview: { host: '127.0.0.1', port: 0 } }));
  const browser = await open(launchChrome);
  return { dir, page: await browser.newPage(), origin: new URL(server.resolvedUrls.local[0]).origin };
}
