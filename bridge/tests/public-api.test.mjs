import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import * as bridge from '@gotty/bridge';
import { agglayerRoutes, createAgglayerProvider } from '@gotty/bridge/agglayer';
import { cctpRoutes, createCctpProvider } from '@gotty/bridge/cctp';
import { epochRoutes, createEpochProvider } from '@gotty/bridge/epoch';
import { createNearBridge, nearRoutes } from '@gotty/bridge/near';
import { createNearHandler } from '@gotty/bridge/near/server';

test('public declarations keep native Miden types out of the host application', () => {
  const root = fileURLToPath(new URL('../', import.meta.resolve('@gotty/bridge')));
  const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
  const files = new Set(Object.values(manifest.exports).map(entry => resolve(root, entry.replace(/\.js$/, '.d.ts'))));
  for (const file of files) {
    for (const { fileName } of ts.preProcessFile(readFileSync(file, 'utf8'), true, true).importedFiles) {
      assert.ok(!fileName.startsWith('@miden-sdk/'), file + ' exposes ' + fileName);
      if (!fileName.startsWith('.')) continue;
      const target = ts.resolveModuleName(fileName, file, { moduleResolution: ts.ModuleResolutionKind.Bundler }, ts.sys).resolvedModule;
      assert.ok(target, 'Missing declaration for ' + fileName + ' in ' + file);
      files.add(target.resolvedFileName);
    }
  }
});

test('the compiled entry points share Testnet routes and keep NEAR client and server exports separate', () => {
  assert.equal(bridge.agglayerRoutes, agglayerRoutes);
  assert.equal(bridge.cctpRoutes, cctpRoutes);
  assert.equal(bridge.epochRoutes, epochRoutes);
  for (const create of [bridge.createArcProvider, bridge.createArcBridge, createAgglayerProvider, createCctpProvider,
    createEpochProvider, createNearBridge, createNearHandler]) assert.equal(typeof create, 'function');
  assert.ok(nearRoutes.length > 0);
  assert.equal('createNearBridge' in bridge, false);
  assert.equal('createNearHandler' in bridge, false);
});

test('legacy Arc refusal errors retain their identity across providers', () => {
  assert.equal(bridge.ArcRequestDeclined, bridge.WalletRequestDeclinedError);
  assert.ok(new bridge.ArcRequestDeclined() instanceof bridge.BridgeError);
});

test('Arc is available at the package root and has no separate subpath', async () => {
  assert.equal(typeof bridge.createArcProvider, 'function');
  await assert.rejects(import('@gotty/bridge/arc'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
});
