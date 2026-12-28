import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectEvmSigner, fromTypedDataSigner, WalletRequestError } from '@gotty/miden';
import { BaseError, InternalRpcError, UnknownRpcError, UserRejectedRequestError } from 'viem';
import { buildRequest } from 'viem/utils';
import { isUnknownChain, walletErrorCode } from '../../demo/src/wallet-errors.ts';

// Funding uses the provider directly. Claims use the installed SDK.
// Both paths must agree even when the host uses a different copy of viem.
test('the demo and packaged signer distinguish nested refusals, missing methods and disconnects', async () => {
  for (const [code, expected] of [
    [4001, 'wallet_request_rejected'], [5000, undefined],
    [4200, 'wallet_method_unsupported'], [-32601, 'wallet_method_unsupported'],
    [4900, 'AbortError'], [4901, undefined], [4100, undefined],
  ]) {
    const raw = Object.assign(new Error('Wallet call failed'), { code });
    // Let the installed viem version normalize each provider code.
    const request = buildRequest(async () => { throw raw; }, { retryCount: 0 });
    const wrapped = await request({ method: 'eth_signTypedData_v4' }).catch(error => error);
    if (code === 4001 || code === 5000) assert.ok(wrapped instanceof UserRejectedRequestError);
    for (const failure of [raw, wrapped, new UserRejectedRequestError(wrapped),
      new BaseError('Wallet request', { cause: wrapped }), new UnknownRpcError(wrapped), new InternalRpcError(wrapped)]) {
      const wallet = fromTypedDataSigner({
        address: '0x' + '11'.repeat(20),
        async signTypedData() { throw failure; },
      });
      await assert.rejects(connectEvmSigner({ wallet, signal: new AbortController().signal }), error => {
        if (expected === 'AbortError') assert.equal(error.name, expected);
        else if (expected) {
          assert.ok(error instanceof WalletRequestError);
          assert.equal(error.code, expected);
          assert.equal(error.providerCode, code);
          assert.equal(error.cause, failure);
        } else assert.equal(error, failure);
        return true;
      });
      assert.equal(walletErrorCode(failure), code, failure.name);
    }
  }
});

test('a nested refusal cannot override cancellation or an unrelated provider error', () => {
  const canceled = Object.assign(new Error('Canceled', { cause: { code: 4001 } }), { name: 'AbortError' });
  assert.equal(walletErrorCode(new InternalRpcError(canceled)), undefined);
  assert.equal(walletErrorCode({ code: 429, cause: { code: 4001 } }), 429);
  const cycle = new Error('Pending');
  cycle.cause = cycle;
  assert.equal(walletErrorCode(cycle), undefined);
});

test('only paired MetaMask reads the wallet code inside an RPC invocation error', () => {
  for (const rpcCode of [4001, 4100, -32603]) {
    const error = new UnknownRpcError(Object.assign(new Error('Wallet call failed'), { code: 53, rpcCode }));
    assert.equal(walletErrorCode(error, true), rpcCode);
    assert.equal(walletErrorCode(error), 53);
  }
});

test('only a network switch can use the original unknown-chain code inside a provider error', () => {
  const missing = { code: 4902 };
  const nested = Object.assign(new Error('Network unavailable'), { code: -32603, data: { originalError: missing } });
  assert.ok(isUnknownChain(missing));
  for (const error of [nested, new InternalRpcError(nested), new BaseError('Switch failed', { cause: nested })]) {
    assert.ok(isUnknownChain(error));
    assert.equal(walletErrorCode(error), -32603);
  }
  for (const originalError of [null, { code: 4001 }, { code: 4100 }, { code: 5000 }]) {
    const error = { code: -32603, data: { originalError } };
    assert.equal(isUnknownChain(error), false);
    assert.equal(walletErrorCode(error), -32603);
  }
  assert.equal(isUnknownChain({ code: 4001, data: nested.data }), false);
  assert.equal(isUnknownChain({ name: 'AbortError', cause: nested }), false);
});
