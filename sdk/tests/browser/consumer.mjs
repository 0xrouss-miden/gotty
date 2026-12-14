import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import { build, preview } from 'vite';

const exec = promisify(execFile);
export const root = fileURLToPath(new URL('../../../', import.meta.url));

// Always install into a fresh project outside the workspace so hoisted dependencies cannot mask missing peers.
export async function installConsumer(dir, signal, { archive, dependencies = [] } = {}) {
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('Run this browser test through npm.');
  if (!archive) {
    const { stdout } = await exec(process.execPath, [npm, 'pack', '--json', '--workspace', './sdk', '--pack-destination', dir],
      { cwd: root, signal });
    archive = join(dir, JSON.parse(stdout)[0].filename);
  }
  await writeFile(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  await exec(process.execPath, [npm, 'install', '--ignore-scripts', '--no-audit', '--no-fund',
    '--prefer-offline', resolve(archive), ...dependencies], { cwd: dir, signal });
}

export async function serveConsumer(dir, signal, { archive, entry = 'wallet.js' } = {}) {
  await installConsumer(dir, signal, { archive });
  await copyFile(new URL('./consumer-types.ts', import.meta.url), join(dir, 'consumer-types.ts'));
  await copyFile(join(dir, 'node_modules/@gotty/miden/guides/first-payment.ts'), join(dir, 'first-payment.ts'));
  const compilers = [['esnext', 'bundler']];
  if (entry === 'package.js') compilers.push(['nodenext', 'nodenext']);
  for (const [module, resolution] of compilers) {
    await exec(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict',
      '--skipLibCheck', 'false', '--module', module, '--moduleResolution', resolution, '--target', 'es2022',
      '--lib', 'ESNext,DOM,DOM.Iterable', 'consumer-types.ts', 'first-payment.ts'], { cwd: dir, signal })
      .catch(error => { throw new Error(error.stdout || error.message, { cause: error }); });
  }
  await writeFile(join(dir, 'index.html'), `<!doctype html><script type="module" src="/${entry}"></script>`);
  await copyFile(new URL('./' + entry, import.meta.url), join(dir, entry));
  await build({ root: dir, configFile: false, logLevel: 'error', worker: { format: 'es' },
    resolve: { dedupe: ['@miden-sdk/miden-sdk'] }, build: { target: 'esnext' } });
  return preview({ root: dir, configFile: false, logLevel: 'error', preview: { host: '127.0.0.1', port: 0 } });
}

export function launchChrome() {
  const executablePath = process.env.GOTTY_CHROME_PATH;
  return chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' });
}

export async function launchConsumer(t, entry) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'gotty-consumer-'));
  let server, browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      try { await server?.close(); }
      finally { await rm(dir, { recursive: true, force: true }); }
    }
  });
  server = await serveConsumer(dir, t.signal, { archive: process.env.GOTTY_SDK_TARBALL, entry });
  browser = await launchChrome();
  return { dir, page: await browser.newPage(), origin: new URL(server.resolvedUrls.local[0]).origin };
}
