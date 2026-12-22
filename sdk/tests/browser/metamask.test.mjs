import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { consumerProject, installConsumer } from './consumer.mjs';

const dependencies = ['@metamask/eth-json-rpc-middleware@26.1.0', '@metamask/json-rpc-engine@11.1.0',
  '@metamask/signature-controller@40.1.5', '@metamask/eth-sig-util@11.0.0', '@metamask/rpc-errors@7.0.3'];

// The published code that both MetaMask apps use for eth_signTypedData_v4, in order: middleware, request checks and signing.
// This cannot show the screens of the app.
test('MetaMask accepts every Gotty message and signs it like viem', { timeout: 240_000 }, async t => {
  t.diagnostic('SDK from ' + (process.env.GOTTY_SDK_TARBALL ?? 'this checkout'));
  const { dir } = await consumerProject(t, 'gotty-metamask-', (path, signal) =>
    installConsumer(path, signal, { archive: process.env.GOTTY_SDK_TARBALL, dependencies }));
  const load = file => import(pathToFileURL(join(dir, 'node_modules', file)));
  const [{ createWalletMiddleware }, { JsonRpcEngineV2 }, { validateTypedSignatureRequest }, { signTypedData }, { providerErrors }, messages, gotty] =
    await Promise.all([
      '@metamask/eth-json-rpc-middleware/dist/index.js', '@metamask/json-rpc-engine/dist/v2/index.js',
      '@metamask/signature-controller/dist/utils/validation.js', '@metamask/eth-sig-util/dist/index.js',
      '@metamask/rpc-errors/dist/index.mjs', '@openzeppelin/miden-multisig-client/dist/utils/eip712.js', '@gotty/miden/dist/index.js',
    ].map(load));

  const key = generatePrivateKey(), account = privateKeyToAccount(key), origin = 'http://localhost:5173';
  const address = account.address.toLowerCase(), chainId = '0xaa36a7';
  let decline = false;
  const engine = JsonRpcEngineV2.create({ middleware: [createWalletMiddleware({
    getAccounts: async () => [address],
    getNetworkClientById: () => ({ configuration: { chainId } }),
    async processTypedMessageV4(params) {
      validateTypedSignatureRequest({
        currentChainId: chainId, internalAccounts: [address], messageData: { ...params, origin }, request: { origin }, version: 'V4',
      });
      if (decline) throw providerErrors.userRejectedRequest();
      return signTypedData({ privateKey: Buffer.from(key.slice(2), 'hex'), data: JSON.parse(params.data), version: 'V4' });
    },
  })] });
  let id = 0;
  const provider = {
    request: ({ method, params = [] }) => engine.handle({ jsonrpc: '2.0', id: ++id, method, params },
      { context: new Map([['origin', origin], ['networkClientId', 'sepolia']]) }),
    on() {}, removeListener() {},
  };
  const signInMetaMask = data => provider.request({ method: 'eth_signTypedData_v4', params: [address, JSON.stringify(data)] });

  const word = Uint8Array.from({ length: 32 }, (_, i) => i * 7), hex = Buffer.from(word).toString('hex');
  const now = Math.floor(Date.now() / 1000);
  const payment = messages.midenTransactionTypedData(word);
  for (const data of [
    messages.guardianKeyDiscoveryTypedData(word), messages.guardianLookupTypedData(word), messages.guardianRequestTypedData(word), payment,
    messages.guardianSessionTypedData({ signerCommitment: '0x' + hex, sessionPublicKey: '0x02' + hex, origin,
      issuedAt: now, expiresAt: now + 3_600, guardianCommitment: '0x' + hex, network: 'testnet' }),
  ]) assert.equal(await signInMetaMask(data), await account.signTypedData(data), data.primaryType);

  const wallet = gotty.fromEip1193({ address: account.address, provider });
  const { signer, close } = await gotty.connectEvmSigner({ wallet, signal: t.signal });
  const commitment = '0x01' + '00'.repeat(31);
  assert.ok(await signer.signCommitment(commitment));
  decline = true;
  await assert.rejects(signer.signCommitment(commitment), { code: 'wallet_request_rejected', providerCode: 4001 });
  close();

  // Prove that the checks above can fail. MetaMask refuses a message for another chain.
  decline = false;
  const otherChain = { ...payment, domain: { ...payment.domain, chainId: 1 },
    types: { ...payment.types, EIP712Domain: [...payment.types.EIP712Domain, { name: 'chainId', type: 'uint256' }] } };
  await assert.rejects(signInMetaMask(otherChain), /chainId/);
});
