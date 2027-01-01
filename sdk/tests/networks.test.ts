import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountId, Address, NetworkId } from '@miden-sdk/miden-sdk';
import { midenMainnet, midenTestnet, snapshotNetwork } from '../src/miden/network.ts';
import { getMidenAsset, knownIssuers } from '../src/miden/asset-metadata.ts';
import { accountId, assetId, networkAddress } from '../src/miden/address.ts';
import { formatAmount, parseAmount } from '../src/miden/amount.ts';
import { readCandidateCheckpoint } from '../src/miden/candidate-recovery/checkpoint.ts';
import { isIncludedReceipt, mergeOperationHandle, parseOperationHandle, waitForInclusion } from '../src/operations.ts';

test('Mainnet is explicit, snapshots all providers, and cannot use Testnet services or pins', () => {
  const config = { ...midenMainnet };
  const saved = snapshotNetwork(config);
  assert.ok(Object.isFrozen(saved) && Object.isFrozen(midenMainnet) && Object.isFrozen(midenTestnet));
  assert.equal(saved.network, 'mainnet');
  assert.equal(snapshotNetwork(midenTestnet).network, 'testnet');
  assert.notEqual(saved.genesisCommitment, midenTestnet.genesisCommitment);
  for (const key of ['guardianUrl', 'rpcUrl', 'proverUrl', 'noteTransportUrl', 'tokenId', 'guardianCommitment', 'genesisCommitment'] as const) {
    assert.throws(() => snapshotNetwork({ ...config, [key]: midenTestnet[key] }), key);
    assert.throws(() => snapshotNetwork({ ...config, [key]: undefined }), key);
  }
  for (const rpcUrl of ['https://name:pw@rpc.invalid', 'http://rpc.invalid', 'https://rpc.invalid?a=b', 'https://rpc.invalid/#', 'testnet']) {
    assert.throws(() => snapshotNetwork({ ...config, rpcUrl }));
  }
  assert.throws(() => snapshotNetwork({ ...config, network: 'main' as never }));
  assert.throws(() => snapshotNetwork({ ...config, tokenDecimals: 8 }));
});

test('a custom Testnet fee token preserves verified precision and cannot relabel a known Mainnet issuer', () => {
  const local = { ...midenTestnet, rpcUrl: 'https://node.invalid', tokenDecimals: undefined };
  const id = '0xe33498f1176661512b5ac4ded86ec7';
  const address = networkAddress(id, 'testnet');
  for (const tokenId of [id, address]) {
    assert.equal(snapshotNetwork({ ...local, tokenId }).tokenDecimals, 8);
    assert.throws(() => snapshotNetwork({ ...local, tokenId, tokenDecimals: 6 }));
    assert.throws(() => snapshotNetwork({ ...midenTestnet, tokenId, tokenDecimals: 8 }));
  }
  for (const foreign of knownIssuers('mainnet')) {
    assert.throws(() => snapshotNetwork({ ...local, tokenId: foreign }));
    assert.throws(() => snapshotNetwork({ ...local, tokenId: networkAddress(foreign, 'testnet') }));
  }
  const tokenId = '0x05374baea7087bd11e1e860eb0b698';
  assert.equal(snapshotNetwork({ ...local, tokenId }).tokenDecimals, 6);
  assert.equal(snapshotNetwork({ ...local, tokenId, tokenDecimals: 2 }).tokenDecimals, 2);
  assert.throws(() => snapshotNetwork({ ...local, tokenId, tokenDecimals: 13 }));
});

test('native addresses and fee issuers are qualified by the deployment', () => {
  for (const network of [midenMainnet, midenTestnet]) {
    const id = accountId(network.tokenId, network.network);
    const expected = Address.fromAccountId(AccountId.fromHex(id)).toBech32(NetworkId[network.network]());
    assert.equal(networkAddress(id, network.network), expected);
    assert.equal(accountId(expected, network.network), id);
    assert.throws(() => accountId(expected, network.network === 'mainnet' ? 'testnet' : 'mainnet'));
  }
});

test('asset precision comes from the issuer and exact units survive display and entry', () => {
  for (const decimals of [0, 1, 2, 6, 8, 12]) {
    for (const amount of [1n, 1234n, 9_223_372_034_707_292_160n]) {
      assert.equal(parseAmount(formatAmount(amount, decimals), decimals), amount);
    }
    assert.throws(() => parseAmount('1.' + '0'.repeat(decimals) + '1', decimals));
  }
  assert.equal(parseAmount('1.00000001', 8), 100_000_001n);
  assert.equal(formatAmount(1234n, 0), '1234');
  for (const decimals of [-1, 13, 1.5, NaN, '6' as never]) assert.throws(() => formatAmount(10n, decimals));
});

test('v1 records are Testnet only and Mainnet v2 binds the selected genesis even for identical account and proposal IDs', () => {
  const id = '0x' + '11'.repeat(15);
  const old = { version: 1, network: 'testnet', accountId: id, guardianCommitment: '0x' + '22'.repeat(32),
    proposalId: '0x' + '33'.repeat(32), nonce: 1, scanFrom: 1 } as const;
  const next = { ...old, version: 2, network: 'mainnet', genesisCommitment: midenMainnet.genesisCommitment } as const;
  assert.deepEqual(parseOperationHandle(old, id), old);
  assert.deepEqual(parseOperationHandle(next, id, 'mainnet'), next);
  assert.throws(() => parseOperationHandle(next, id));
  assert.throws(() => parseOperationHandle(old, id, 'mainnet'));
  assert.throws(() => mergeOperationHandle(old, next));
  for (const change of [{ version: 1 }, { network: 'testnet' }, { genesisCommitment: midenTestnet.genesisCommitment }, { genesisCommitment: undefined }]) {
    assert.throws(() => parseOperationHandle({ ...next, ...change }, id, 'mainnet'));
  }
});

test('the display registry requires a specific issuer on the selected deployment', () => {
  for (const profile of [midenTestnet, midenMainnet]) {
    const { network, tokenId } = profile;
    const other = network === 'testnet' ? 'mainnet' : 'testnet';
    const native = getMidenAsset(network, tokenId)!;
    assert.equal(native.symbol, 'USDCx');
    assert.equal(native.decimals, profile.tokenDecimals);
    assert.equal(native.network, network);
    assert.equal(native.genesisCommitment, network === 'testnet' ? undefined : profile.genesisCommitment);
    assert.equal(knownIssuers(network).length, 5);
    for (const issuer of knownIssuers(network)) {
      const metadata = getMidenAsset(network, issuer)!;
      assert.ok(Object.isFrozen(metadata));
      assert.equal(metadata.faucetId, issuer);
      assert.deepEqual(getMidenAsset(network, networkAddress(issuer, network)), metadata);
      assert.equal(getMidenAsset(other, issuer), undefined);
      assert.equal(getMidenAsset(other, networkAddress(issuer, network)), undefined);
      assert.throws(() => assetId(issuer, other), /another Miden network/);
      assert.throws(() => assetId(networkAddress(issuer, other), other), /another Miden network/);
    }
    for (const input of ['0x' + '11'.repeat(15), 'USDCx', 'constructor', 'unrecognized', undefined as never]) {
      assert.equal(getMidenAsset(network, input), undefined);
    }
    assert.throws(() => snapshotNetwork({ ...profile, tokenId: '0x' + '11'.repeat(15) }));
  }
});

test('receipt readers and candidate recovery require the exact checkpoint deployment', async t => {
  const accountId = '0x' + '11'.repeat(15);
  const commitment = '0x' + '22'.repeat(32);
  const proposalId = '0x' + '33'.repeat(32);
  const txId = '0x' + '44'.repeat(32);
  const scope = { network: 'mainnet', genesisCommitment: midenMainnet.genesisCommitment } as const;
  const legacy = { version: 1, network: 'testnet', accountId, guardianCommitment: commitment,
    nonce: 3, proposalId, txId, scanFrom: 1, approvalExpiresAt: 33, txExpiresAt: 33 } as const;
  const main = { ...legacy, ...scope, version: 2 } as const;
  const oldReceipt = { proposalId, txId, block: 24 };
  const receipt = { ...oldReceipt, ...scope };
  assert.ok(isIncludedReceipt(main, receipt));
  assert.ok(isIncludedReceipt(legacy, oldReceipt));
  assert.equal(isIncludedReceipt(main, oldReceipt), false);
  assert.equal(isIncludedReceipt(legacy, receipt), false);
  const getOperationStatus = t.mock.fn(async () => ({ status: 'confirmed', receipt } as const));
  const session = { id: accountId, signal: new AbortController().signal, getOperationStatus, ...scope };
  await assert.rejects(waitForInclusion({ ...session, genesisCommitment: midenTestnet.genesisCommitment }, main));
  await assert.rejects(waitForInclusion(session, legacy));
  assert.equal(getOperationStatus.mock.callCount(), 0);
  assert.deepEqual(await waitForInclusion(session, main), { status: 'included', receipt });
  const candidate = { ...main, phase: 'prepared', prevCommitment: commitment, newCommitment: txId, boundBlock: 1,
    boundBlockCommitment: commitment, candidateTimestamp: '2026-03-20T14:00:00Z' } as const;
  assert.equal(readCandidateCheckpoint(candidate, accountId, commitment, 'mainnet').genesisCommitment, scope.genesisCommitment);
  assert.throws(() => readCandidateCheckpoint(candidate, accountId, commitment));
  assert.throws(() => readCandidateCheckpoint({ ...candidate, genesisCommitment: midenTestnet.genesisCommitment }, accountId, commitment, 'mainnet'));
});
