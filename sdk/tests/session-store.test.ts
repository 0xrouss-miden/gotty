import assert from 'node:assert/strict';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { AuthSecretKey, MidenClient } from '@miden-sdk/miden-sdk';
import { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { EcdsaSigner } from '@openzeppelin/miden-multisig-client';
import { midenTestnet } from '@gotty/miden';
import { MidenPilotWallet } from '@gotty/miden/miden';
import { createSessionStore } from '#session-store';

test('a native store owns only its own temporary database and keystore', async t => {
  const a = await createSessionStore();
  t.after(() => a.remove());
  const b = await createSessionStore();
  t.after(() => b.remove());
  assert.ok(isAbsolute(a.name) && isAbsolute(b.name));
  assert.notEqual(dirname(a.name), dirname(b.name));
  // The native client contacts its node even with autoSync off. Model the files here to keep this test offline.
  await Promise.all([a, b].map(async store => {
    await writeFile(store.name, '');
    await writeFile(store.name + '-wal', '');
    await mkdir(join(dirname(store.name), 'keystore'));
  }));
  await a.remove();
  await assert.rejects(access(dirname(a.name)), { code: 'ENOENT' });
  await access(b.name);
  await access(b.name + '-wal');
  await access(join(dirname(b.name), 'keystore'));
});

test('a failed session waits for sync before tearing down its own SQLite directory', async t => {
  const failure = new Error('Guardian unreachable');
  const signer = new EcdsaSigner(AuthSecretKey.ecdsaWithRNG());
  let path = '', drained = false;
  t.mock.method(GuardianHttpClient.prototype, 'getStatus', async () => { throw failure; });
  t.mock.method(MidenClient, 'create', async (options: Parameters<typeof MidenClient.create>[0]) => {
    assert.ok(options?.storeName && isAbsolute(options.storeName));
    assert.equal(options.exclusive, true);
    path = options.storeName;
    await writeFile(path, '');
    const client = await MidenClient.createMock();
    t.mock.method(client, 'syncChain', async () => {
      await new Promise(resolve => setImmediate(resolve));
      await access(path);
      drained = true;
      throw new Error('Sync failed');
    });
    return client;
  });
  await assert.rejects(MidenPilotWallet.open(midenTestnet, signer, () => {}),
    error => error === failure);
  assert.ok(drained);
  await assert.rejects(access(dirname(path)), { code: 'ENOENT' });
});

test('a partial native store is removed even when creation fails before returning a client', async t => {
  const failure = new Error('Cannot load genesis');
  let path = '';
  t.mock.method(MidenClient, 'create', async (options: Parameters<typeof MidenClient.create>[0]) => {
    assert.ok(options?.storeName && isAbsolute(options.storeName));
    path = options.storeName;
    await writeFile(path, '');
    throw failure;
  });
  const signer = new EcdsaSigner(AuthSecretKey.ecdsaWithRNG());
  await assert.rejects(MidenPilotWallet.open(midenTestnet, signer, () => {}), error => error === failure);
  await assert.rejects(access(dirname(path)), { code: 'ENOENT' });
});
