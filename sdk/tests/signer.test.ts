import assert from 'node:assert/strict';
import { createAccountAuthority } from '../src/miden/guardian/authority.ts';
import { entryContracts } from './helpers/entry-contracts.ts';
import { EventEmitter } from 'node:events';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { BaseError, MethodNotFoundRpcError, recoverTypedDataAddress, UserRejectedRequestError, type TypedDataDefinition } from 'viem';
import { connectGuardianSigner as sourceSigner, type SignTypedData } from '../src/signer.ts';
import { connectGuardianSigner as packagedSigner } from '@gotty/miden/signer';
import * as sourceApi from '../src/index.ts';
import * as packagedApi from '@gotty/miden';
import type { Eip1193Provider } from '../src/index.ts';

const signerTest = entryContracts(sourceSigner, packagedSigner);
const walletTest = entryContracts(sourceApi, packagedApi);

const commitment = `0x01${'00'.repeat(31)}`;

walletTest('typed-data callbacks keep their class receiver and also accept standalone functions', async (_, { connectEvmSigner, fromTypedDataSigner }) => {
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

signerTest('Guardian sends the unchanged transaction typed data to the selected wallet', async (_, connectGuardianSigner) => {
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

signerTest('Guardian rejects a replacement wallet and a modified transaction signature', async (_, connectGuardianSigner) => {
  const selected = privateKeyToAccount(generatePrivateKey());
  const other = privateKeyToAccount(generatePrivateKey());
  let sign: SignTypedData = selected.signTypedData;
  const signer = await connectGuardianSigner(selected.address, data => sign(data), () => {});
  sign = other.signTypedData;
  await assert.rejects(signer.signCommitment(commitment), /different key/);
  sign = data => selected.signTypedData({ ...data, message: { ...data.message, txSummaryHash: `0x02${'00'.repeat(31)}` } } as TypedDataDefinition);
  await assert.rejects(signer.signCommitment(commitment), /different key/);
});

walletTest('ending the host session cancels an outstanding typed-data approval', async (_, { connectEvmSigner, fromTypedDataSigner }) => {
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

walletTest('a signer reporting an already disconnected wallet releases its subscription before discovery', async (_, { connectEvmSigner, fromTypedDataSigner }) => {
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

walletTest('the provider signs for the host-selected account and a primary-account switch closes the binding', async (_, { connectEvmSigner, fromEip1193 }) => {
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

walletTest('a provider without events cannot return an approval after revoking the selected account', async (_, { connectEvmSigner, fromEip1193 }) => {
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

walletTest('provider disconnection and loss of account access invalidate the binding even without events', async (_, { connectEvmSigner, fromEip1193 }) => {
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

walletTest('a refused account read is never a signature refusal, even after the signing prompt', async (_, api) => {
  const { connectEvmSigner, fromEip1193, WalletRequestError } = api;
  const account = privateKeyToAccount(generatePrivateKey());
  for (const stage of ['before', 'after'] as const) {
    let refused: Error | undefined, prompts = 0;
    const provider: Eip1193Provider = { async request(request) {
      if (request.method === 'eth_accounts') {
        if (refused && (stage === 'before' || prompts)) throw refused;
        return [account.address];
      }
      if (refused) prompts++;
      return account.signTypedData(JSON.parse(request.params[1]));
    } };
    const binding = await connectEvmSigner({
      wallet: fromEip1193({ address: account.address, provider }), signal: new AbortController().signal,
    });
    const raw = Object.assign(new Error('Account request canceled'), { code: 4001 });
    for (const failure of [raw, new WalletRequestError('wallet_request_rejected', 4001, raw)]) {
      refused = failure;
      prompts = 0;
      await assert.rejects(async () => binding.signer.signCommitment(commitment), {
        message: /Could not read.*Check the status of any pending request before signing again/, cause: failure,
      });
      assert.equal(prompts, Number(stage === 'after'));
      binding.assertActive();
    }
    binding.close();
  }
});

walletTest('apps can distinguish wallet refusal and unsupported RPCs through either connector input', async (_, { connectEvmSigner, fromEip1193, fromTypedDataSigner }) => {
  const account = privateKeyToAccount(generatePrivateKey());
  const rejected = new BaseError('Wallet call failed', { cause: new UserRejectedRequestError(new Error('Declined')) });
  const wrappedRefusal = new UserRejectedRequestError(Object.assign(new Error('Declined'), { code: 4001 }));
  const unavailable = new MethodNotFoundRpcError(new Error('Unavailable'), { method: 'eth_signTypedData_v4' });
  const ethersDeclined = Object.assign(new Error('Declined'), {
    code: 'ACTION_REJECTED', reason: 'rejected', info: { error: { code: 4001 } },
  });
  const ethersPending = Object.assign(new Error('Prompt already open'), { code: 'ACTION_REJECTED', reason: 'pending' });
  const limited = Object.assign(new Error('Try later'), { code: 429 });
  const ambiguous = Object.assign(new Error('No wallet reply'), { code: 5000 });
  const wrapped = new UserRejectedRequestError(ambiguous);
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
      [wrappedRefusal, 'wallet_request_rejected', 4001],
      [unavailable, 'wallet_method_unsupported', -32601],
      [ethersDeclined, 'wallet_request_rejected', 4001],
      [{ code: 4200 }, 'wallet_method_unsupported', 4200],
    ] as const) {
      failure = cause;
      await assert.rejects(async () => binding.signer.signCommitment(commitment),
        { name: 'WalletRequestError', code, providerCode, cause });
    }
    for (const unrelated of [limited, ethersPending, ambiguous, wrapped, new UserRejectedRequestError(wrapped)]) {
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

walletTest('replacing a bound signing callback invalidates the session before the next request', async (t, { connectEvmSigner, fromTypedDataSigner }) => {
  const account = privateKeyToAccount(generatePrivateKey());
  const wallet = fromTypedDataSigner({ address: account.address, signTypedData: account.signTypedData });
  const binding = await connectEvmSigner({ wallet, signal: new AbortController().signal });
  const replacement = t.mock.fn(account.signTypedData);
  Object.assign(wallet, { signTypedData: replacement });
  await assert.rejects(async () => binding.signer.signCommitment(commitment), { name: 'AbortError' });
  assert.equal(binding.signal.aborted, true);
  assert.equal(replacement.mock.callCount(), 0);
});

walletTest('a provider replaced during its last account check cannot receive the spending request', async (_, { connectEvmSigner, fromEip1193 }) => {
  const account = privateKeyToAccount(generatePrivateKey());
  let changed = false, prompts = 0;
  const provider: Eip1193Provider = { async request(request) {
    if (request.method === 'eth_accounts') {
      if (changed) Object.assign(wallet, { provider: { ...provider } });
      return [account.address];
    }
    prompts++;
    return account.signTypedData(JSON.parse(request.params[1]));
  } };
  const wallet = fromEip1193({ address: account.address, provider });
  const binding = await connectEvmSigner({ wallet, signal: new AbortController().signal });
  assert.equal(prompts, 1);
  changed = true;
  await assert.rejects(async () => binding.signer.signCommitment(commitment), { name: 'AbortError' });
  assert.equal(prompts, 1);
});

walletTest('an account read after EIP-1193 signing never looks like a failed wallet preflight',
  async (t, { connectEvmSigner, fromEip1193 }) => {
    const account = privateKeyToAccount(generatePrivateKey());
    const failure = new Error('Accounts unavailable');
    let offline = false, spending = false, prompts = 0;
    const wallet = fromEip1193({ address: account.address, provider: { async request(request) {
      if (request.method === 'eth_accounts') {
        if (offline) throw failure;
        return [account.address];
      }
      if (spending) { prompts++; offline = true; }
      return account.signTypedData(JSON.parse(request.params[1]));
    } } });
    const binding = await connectEvmSigner({ wallet, signal: new AbortController().signal });
    t.after(() => binding.close());
    const authority = createAccountAuthority(binding.signer, binding.assertActive, binding.signal);
    const proposal = { accountId: '0xb9ed5b35ce20a1016f70b64e54aad7', commitment, txSummary: 'AQ==',
      guardianEndpoint: 'https://guardian.invalid' };
    const approve = () => authority.approve(proposal, binding.signal,
      () => Promise.resolve(authority.signer.signCommitment(commitment)), async () => {});
    offline = spending = true;
    await assert.rejects(approve(), { message: /verify the wallet before signing/, cause: failure });
    assert.equal(prompts, 0);
    offline = false;
    await assert.rejects(approve(), error => error === failure);
    assert.equal(prompts, 1);
  });

for (const step of ['provider', 'signer', 'host']) {
  walletTest('a checkpoint read failure before a ' + step + ' prompt is not a wallet decision',
    async (t, { connectEvmSigner, fromEip1193, fromTypedDataSigner }) => {
      const proposal = { accountId: '0xb9ed5b35ce20a1016f70b64e54aad7', commitment, txSummary: 'AQ==',
        guardianEndpoint: 'https://guardian.invalid' };
      const account = privateKeyToAccount(generatePrivateKey());
      const sign = t.mock.fn(account.signTypedData);
      const wallet = step === 'provider' ? fromEip1193({ address: account.address, provider: { async request(request) {
        return request.method === 'eth_accounts' ? [account.address] : sign(JSON.parse(request.params[1]));
      } } }) : fromTypedDataSigner({ address: account.address, async signTypedData(data, _signal, check) {
        await check?.();
        return sign(data);
      } });
      const binding = await connectEvmSigner({ wallet, signal: new AbortController().signal });
      t.after(() => binding.close());
      const initial = sign.mock.callCount();
      const authority = createAccountAuthority(binding.signer, binding.assertActive, binding.signal);
      for (const code of [4001, 4900]) {
        const failure = new Error('Order storage unavailable', { cause: { code } });
        let checks = 0;
        const approve = authority.approve(proposal, binding.signal, () => Promise.resolve(authority.signer.signCommitment(proposal.commitment)),
          async () => { if (++checks === (step === 'host' ? 3 : 2)) throw failure; });
        await assert.rejects(approve, error => error === failure);
        assert.equal(binding.signal.aborted, false);
        assert.equal(sign.mock.callCount(), initial);
      }
    });
}

walletTest('a typed signature is discarded if its connector changes while the approval is open', async (_, { connectEvmSigner, fromTypedDataSigner }) => {
  const account = privateKeyToAccount(generatePrivateKey());
  const wallet = fromTypedDataSigner({ address: account.address, async signTypedData(data) {
    const signature = await account.signTypedData(data);
    if (data.primaryType === 'MidenTransaction') Object.assign(wallet, { signTypedData: account.signTypedData });
    return signature;
  } });
  const binding = await connectEvmSigner({ wallet, signal: new AbortController().signal });
  await assert.rejects(Promise.resolve(binding.signer.signCommitment(commitment)), { name: 'AbortError' });
  assert.equal(binding.signal.aborted, true);
});
