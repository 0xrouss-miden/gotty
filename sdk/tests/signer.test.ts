import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { BaseError, MethodNotFoundRpcError, recoverTypedDataAddress, UserRejectedRequestError, type TypedDataDefinition } from 'viem';
import { connectGuardianSigner, type SignTypedData } from '../src/signer.ts';
import { connectEvmSigner, fromEip1193, fromTypedDataSigner, type Eip1193Provider } from '../src/index.ts';

const commitment = `0x01${'00'.repeat(31)}`;

test('typed-data callbacks keep their class receiver and also accept standalone functions', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  class Wallet {
    readonly address = account.address;
    #account = account;
    #active = true;
    get active() { return this.#active; }
    assertActive() { assert.ok(this.#active); }
    subscribeDisconnect() { return () => { this.#active = false; }; }
    signTypedData(data: TypedDataDefinition) { return this.#account.signTypedData(data); }
  }
  const wallet = new Wallet();
  for (const source of [wallet, { address: wallet.address, signTypedData: account.signTypedData }]) {
    const binding = await connectEvmSigner({ wallet: fromTypedDataSigner(source), signal: new AbortController().signal });
    assert.ok(await binding.signer.signCommitment(commitment));
    binding.close();
  }
  assert.equal(wallet.active, false);
});

test('Guardian sends the unchanged transaction typed data to the selected wallet', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  let signed: TypedDataDefinition | undefined;
  const signer = await connectGuardianSigner(account.address, async data => {
    signed = data;
    return account.signTypedData(data);
  }, () => {});
  const signature = await signer.signCommitment(commitment);
  assert.equal(signed?.primaryType, 'MidenTransaction');
  assert.equal(signed?.domain?.name, 'Miden Transaction');
  assert.equal((signed?.message as { txSummaryHash: string }).txSummaryHash, commitment);
  assert.equal(await recoverTypedDataAddress({ ...signed!, signature: signature as `0x${string}` }), account.address);
});

test('Guardian rejects a replacement wallet and a modified transaction signature', async () => {
  const selected = privateKeyToAccount(generatePrivateKey());
  const other = privateKeyToAccount(generatePrivateKey());
  let sign: SignTypedData = selected.signTypedData;
  const signer = await connectGuardianSigner(selected.address, data => sign(data), () => {});
  sign = other.signTypedData;
  await assert.rejects(signer.signCommitment(commitment), /different key/);
  sign = data => selected.signTypedData({ ...data, message: { ...data.message, txSummaryHash: `0x02${'00'.repeat(31)}` } } as TypedDataDefinition);
  await assert.rejects(signer.signCommitment(commitment), /different key/);
});

test('ending the host session cancels an outstanding typed-data approval', async () => {
  const selected = privateKeyToAccount(generatePrivateKey());
  const lifetime = new AbortController();
  let sign: SignTypedData = selected.signTypedData;
  const wallet = fromTypedDataSigner({ address: selected.address, signTypedData: data => sign(data) });
  const binding = await connectEvmSigner({ wallet, signal: lifetime.signal });
  let finish!: () => void;
  const inWallet = new Promise<void>(opened => {
    sign = async data => {
      opened();
      await new Promise<void>(approved => { finish = approved; });
      return selected.signTypedData(data);
    };
  });
  const pending = Promise.resolve(binding.signer.signCommitment(commitment));
  await inWallet;
  lifetime.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  finish();
  await assert.rejects(async () => binding.signer.signCommitment(commitment), { name: 'AbortError' });
});

test('a signer reporting an already disconnected wallet releases its subscription before discovery', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  let signatures = 0, subscriptions = 0;
  const wallet = fromTypedDataSigner({
    address: account.address,
    subscribeDisconnect(disconnect) {
      subscriptions++;
      disconnect();
      return () => { subscriptions--; };
    },
    async signTypedData(data) { signatures++; return account.signTypedData(data); },
  });
  await assert.rejects(connectEvmSigner({ wallet, signal: new AbortController().signal }), { name: 'AbortError' });
  assert.equal(subscriptions, 0);
  assert.equal(signatures, 0);
});

test('the provider signs for the host-selected account and a primary-account switch closes the binding', async () => {
  const selected = privateKeyToAccount(generatePrivateKey());
  const primary = privateKeyToAccount(generatePrivateKey()).address;
  const events = new EventEmitter();
  let accounts = [primary, selected.address];
  const provider: Eip1193Provider = {
    on: events.on.bind(events),
    removeListener: events.removeListener.bind(events),
    async request(request) {
      if (request.method === 'eth_accounts') return accounts;
      assert.equal(request.method, 'eth_signTypedData_v4');
      const [address, json] = request.params;
      assert.equal(address, selected.address);
      return selected.signTypedData(JSON.parse(json));
    },
  };
  const wallet = fromEip1193({ provider, address: selected.address });
  const binding = await connectEvmSigner({ wallet, signal: new AbortController().signal });
  assert.equal(binding.signer.address, selected.address);
  const signature = await binding.signer.signCommitment(commitment);
  assert.equal(typeof signature, 'string');
  accounts = [selected.address, primary];
  events.emit('accountsChanged', accounts);
  await assert.rejects(async () => binding.signer.signCommitment(commitment), { name: 'AbortError' });
  assert.equal(events.listenerCount('accountsChanged') + events.listenerCount('disconnect'), 0);
});

test('a provider without events cannot return an approval after revoking the selected account', async () => {
  const selected = privateKeyToAccount(generatePrivateKey());
  let accounts = [selected.address];
  let signs = 0;
  const provider: Eip1193Provider = {
    async request(request) {
      if (request.method === 'eth_accounts') return accounts;
      const signature = await selected.signTypedData(JSON.parse(request.params[1]));
      if (++signs === 2) accounts = [];
      return signature;
    },
  };
  const wallet = fromEip1193({ provider, address: selected.address });
  const signal = new AbortController().signal;
  const binding = await connectEvmSigner({ wallet, signal });
  await assert.rejects(async () => binding.signer.signCommitment(commitment), { name: 'AbortError' });
  await assert.rejects(connectEvmSigner({ wallet, signal }), { name: 'AbortError' });
  assert.equal(signs, 2);
});

test('provider disconnection and loss of account access invalidate the binding even without events', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  for (const [method, code, terminal] of [
    ['eth_accounts', 4100, true], ['eth_accounts', 4900, true],
    ['eth_signTypedData_v4', 4900, true], ['eth_signTypedData_v4', 4100, false],
    ['eth_signTypedData_v4', 4001, false],
  ] as const) {
    let refused = false;
    const error = Object.assign(new Error('Provider request refused'), { code });
    const provider: Eip1193Provider = {
      async request(request) {
        if (refused && request.method === method) throw error;
        if (request.method === 'eth_accounts') return [account.address];
        return account.signTypedData(JSON.parse(request.params[1]));
      },
    };
    const binding = await connectEvmSigner({
      wallet: fromEip1193({ address: account.address, provider }), signal: new AbortController().signal,
    });
    refused = true;
    await assert.rejects(async () => binding.signer.signCommitment(commitment));
    assert.equal(binding.signal.aborted, terminal, `${method} error ${code}`);
    refused = false;
    if (terminal) assert.throws(binding.assertActive, { name: 'AbortError' });
    else await binding.signer.signCommitment(commitment);
    binding.close();
  }
});

test('a refused account read is never a signature refusal, even after the signing prompt', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  for (const stage of ['before', 'after'] as const) {
    let active = false, prompts = 0;
    const refused = Object.assign(new Error('Account request canceled'), { code: 4001 });
    const provider: Eip1193Provider = { async request(request) {
      if (request.method === 'eth_accounts') {
        if (active && (stage === 'before' || prompts)) throw refused;
        return [account.address];
      }
      if (active) prompts++;
      return account.signTypedData(JSON.parse(request.params[1]));
    } };
    const binding = await connectEvmSigner({
      wallet: fromEip1193({ address: account.address, provider }), signal: new AbortController().signal,
    });
    active = true;
    await assert.rejects(async () => binding.signer.signCommitment(commitment), { message: /Could not read/, cause: refused });
    assert.equal(prompts, Number(stage === 'after'));
    binding.assertActive();
    binding.close();
  }
});

test('apps can distinguish wallet refusal and unsupported RPCs through either connector input', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const rejected = new BaseError('Wallet call failed', { cause: new UserRejectedRequestError(new Error('Declined')) });
  const unavailable = new MethodNotFoundRpcError(new Error('Unavailable'), { method: 'eth_signTypedData_v4' });
  const ethersDeclined = Object.assign(new Error('Declined'), {
    code: 'ACTION_REJECTED', reason: 'rejected', info: { error: { code: 4001 } },
  });
  const ethersPending = Object.assign(new Error('Prompt already open'), { code: 'ACTION_REJECTED', reason: 'pending' });
  const limited = Object.assign(new Error('Try later'), { code: 429 });
  let failure: unknown;
  const sign: SignTypedData = data => {
    if (failure) throw failure;
    return account.signTypedData(data);
  };
  const provider: Eip1193Provider = { async request(request) {
    return request.method === 'eth_accounts' ? [account.address] : sign(JSON.parse(request.params[1]));
  } };
  for (const wallet of [fromEip1193({ address: account.address, provider }),
    fromTypedDataSigner({ address: account.address, signTypedData: sign })]) {
    const binding = await connectEvmSigner({ wallet, signal: new AbortController().signal });
    for (const [cause, code, providerCode] of [
      [rejected, 'wallet_request_rejected', 4001],
      [unavailable, 'wallet_method_unsupported', -32601],
      [ethersDeclined, 'wallet_request_rejected', 4001],
      [{ code: 4200 }, 'wallet_method_unsupported', 4200],
    ] as const) {
      failure = cause;
      await assert.rejects(async () => binding.signer.signCommitment(commitment),
        { name: 'WalletRequestError', code, providerCode, cause });
    }
    for (const unrelated of [limited, ethersPending]) {
      failure = unrelated;
      await assert.rejects(async () => binding.signer.signCommitment(commitment), error => error === unrelated);
    }
    failure = undefined;
    assert.ok(await binding.signer.signCommitment(commitment));
    failure = Object.assign(new Error('Disconnected'), { code: 4900 });
    await assert.rejects(async () => binding.signer.signCommitment(commitment), { name: 'AbortError' });
    assert.equal(binding.signal.aborted, true);
    binding.close();
    failure = undefined;
  }
});
