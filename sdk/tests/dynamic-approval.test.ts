import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { UserRejectedError } from '@dynamic-labs-sdk/client';
import { getCore } from '@dynamic-labs-sdk/client/core';
import { RpcClient } from '@miden-sdk/miden-sdk';
import { UnknownRpcError, UserRejectedRequestError } from 'viem';
import {
  connectEvmSigner, fromTypedDataSigner, ReviewCanceledError, ReviewExpiredError, ReviewPreflightError,
  SpendingSignatureRejectedError, WalletRequestError, type EvmWallet,
} from '@gotty/miden';
import { fromDynamicWallet, verifiedEvmWallets } from '@gotty/miden/dynamic';
import type { AccountSigner } from '../src/miden/guardian/authority.ts';
import { createClaimFixture } from './helpers/claim-fixture.ts';
import { createDynamicProvider } from './helpers/dynamic-provider.ts';

type Spend = NonNullable<AccountSigner['signCommitmentWithSignal']>;

// Use the packaged connector for spending and the mock chain's signer for session authentication.
async function claimWithWallet(t: TestContext, wallet: EvmWallet, wrap?: (sign: Spend) => Spend) {
  const binding = await connectEvmSigner({ wallet, signal: new AbortController().signal });
  t.after(() => binding.close());
  const signer: AccountSigner = binding.signer;
  assert.ok(signer.signCommitmentWithSignal);
  const spend = signer.signCommitmentWithSignal;
  const { session, controls, prepare, drafts, otherDraft, header, post } = await createClaimFixture(t, wrap ? wrap(spend) : spend);
  controls.allowJournal = true;
  drafts.delete(otherDraft.id);
  return { session, header, post, prepare };
}

async function dynamicClaim(t: TestContext, wrap?: (sign: Spend) => Spend) {
  const { client, state, provider, grant } = createDynamicProvider();
  const wallet = fromDynamicWallet({ client, wallet: verifiedEvmWallets(client)[0] });
  return { ...await claimWithWallet(t, wallet, wrap), state, provider, grant };
}

function embeddedWallet(t: TestContext) {
  const { client, state } = createDynamicProvider({ embedded: true });
  const core = getCore(client);
  let required = false;
  t.mock.method(core, 'fetch', async () => Response.json({ isRequired: required, credentials: [{ id: 'one', format: 'totp' }] }));
  const onStepUp = t.mock.fn(async (): Promise<void> => { assert.fail('Unexpected verification request'); });
  const wallet = fromDynamicWallet({ client, wallet: verifiedEvmWallets(client)[0], onStepUp });
  function setVerificationRequired(value: boolean) {
    required = value;
    core.state.set({ stepUpNotRequiredScopes: [] });
  }
  return { wallet, state, onStepUp, setVerificationRequired };
}

test('cancellation during each Dynamic wallet check identifies an unsigned claim only before signing', async t => {
  const { session, state, header, post, prepare } = await dynamicClaim(t);
  const writes = post.mock.callCount();
  let onHeight: (() => void) | undefined;
  t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async (block?: number) => {
    if (block === undefined) onHeight?.();
    return header;
  });
  for (const boundary of [1, 2, 'accounts', 3, 'signed']) {
    const review = await prepare();
    const cancel = () => session.cancelReview(review.id);
    let heights = 0, prompts = 0;
    state.read = async () => {
      if (boundary === 'accounts') cancel();
      return state.addresses;
    };
    state.afterSignature = () => { prompts++; cancel(); };
    await assert.rejects(session.authorize(review.id, undefined, undefined, () => {
      onHeight = () => { if (++heights === boundary) cancel(); };
    }), error => {
      assert.ok(error instanceof DOMException && error.name === 'AbortError');
      if (boundary === 'signed') assert.ok(!(error instanceof ReviewCanceledError));
      else {
        assert.ok(error instanceof ReviewCanceledError, 'canceled at ' + boundary);
        assert.equal(error.unsignedProposalId, review.id);
      }
      return true;
    });
    onHeight = undefined;
    assert.equal(prompts, Number(boundary === 'signed'));
    assert.equal(post.mock.callCount(), writes);
  }
});

for (const stage of ['verification', 'signing', 'verification after a lost reply']) {
  test('ending the session during Dynamic ' + stage + ' preserves the spending decision', async t => {
    const { wallet, state, onStepUp, setVerificationRequired } = embeddedWallet(t);
    const caller = new AbortController();
    function disconnect() {
      caller.abort();
      void session.close();
    }
    onStepUp.mock.mockImplementationOnce(async () => disconnect());
    const { session, post, prepare } = await claimWithWallet(t, wallet);
    const writes = post.mock.callCount();
    const review = await prepare();
    const checkpoint = t.mock.fn(() => {});
    const sign = t.mock.fn(() => {
      if (stage === 'signing') disconnect();
      else throw new Error('Signature reply lost');
    });
    state.afterSignature = sign;
    const authorize = () => session.authorize(review.id, caller.signal, undefined, checkpoint);
    if (stage === 'verification after a lost reply') await assert.rejects(authorize(), /Signature reply lost/);
    setVerificationRequired(stage !== 'signing');
    await assert.rejects(authorize(), error => {
      assert.ok(error instanceof DOMException && error.name === 'AbortError');
      if (stage === 'verification') {
        assert.ok(error instanceof ReviewCanceledError);
        assert.equal(error.unsignedProposalId, review.id);
      } else assert.equal(error, session.signal.reason);
      return true;
    });
    assert.ok(session.signal.aborted && checkpoint.mock.callCount() > 0);
    assert.equal(onStepUp.mock.callCount(), Number(stage !== 'signing'));
    assert.equal(sign.mock.callCount(), Number(stage !== 'verification'));
    assert.equal(post.mock.callCount(), writes);
  });
}

test('Dynamic verification distinguishes a provider failure from caller cancellation', async t => {
  const { wallet, state, onStepUp, setVerificationRequired } = embeddedWallet(t);
  const { session, post, prepare } = await claimWithWallet(t, wallet);
  const writes = post.mock.callCount();
  const signed = t.mock.fn();
  state.afterSignature = signed;
  const review = await prepare();
  setVerificationRequired(true);
  const interrupted = new DOMException('Verification interrupted', 'AbortError');
  for (const failure of [interrupted, new WalletRequestError('wallet_method_unsupported', 4200, undefined)]) {
    onStepUp.mock.mockImplementationOnce(async () => { throw failure; });
    await assert.rejects(session.authorize(review.id), error => {
      assert.ok(error instanceof ReviewPreflightError);
      assert.equal(error.code, 'review_wallet_unavailable');
      assert.equal(error.unsignedProposalId, review.id);
      assert.ok(error.cause === failure);
      return true;
    });
  }
  const caller = new AbortController();
  onStepUp.mock.mockImplementationOnce(async () => { caller.abort(interrupted); throw interrupted; });
  await assert.rejects(session.authorize(review.id, caller.signal), error => error === interrupted);
  assert.equal(onStepUp.mock.callCount(), 3);
  assert.equal(signed.mock.callCount(), 0);
  assert.equal(post.mock.callCount(), writes);
});

test('only the initial Dynamic account read can identify an unsigned claim', async t => {
  const { session, state, post, prepare } = await dynamicClaim(t);
  const writes = post.mock.callCount();
  const review = await prepare();
  const offline = async () => { throw new Error('Account lookup unavailable'); };
  const signed = t.mock.fn(() => { state.read = offline; });
  state.afterSignature = signed;
  state.read = offline;
  await assert.rejects(session.authorize(review.id), error => {
    assert.ok(error instanceof ReviewPreflightError);
    assert.equal(error.code, 'review_wallet_unavailable');
    assert.equal(error.unsignedProposalId, review.id);
    return true;
  });
  assert.equal(signed.mock.callCount(), 0);

  state.read = undefined;
  // The same lookup now fails after signing, then before the next request.
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(session.authorize(review.id), error => {
      assert.ok(error instanceof Error && !(error instanceof ReviewPreflightError));
      assert.match(error.message, /Could not read the accounts/);
      assert.match(error.message, /Check the status of any pending request before signing again/);
      return true;
    });
    assert.equal(signed.mock.callCount(), 1);
    assert.equal(post.mock.callCount(), writes);
  }
});

test('a missing Dynamic signing method stops a fresh review before the wallet prompt', async t => {
  const { session, state, provider, post, prepare } = await dynamicClaim(t);
  const writes = post.mock.callCount();
  const review = await prepare();
  const signed = t.mock.fn();
  state.afterSignature = signed;
  delete provider.request;
  await assert.rejects(session.authorize(review.id), error => {
    assert.ok(error instanceof ReviewPreflightError);
    assert.equal(error.code, 'review_wallet_unavailable');
    assert.equal(error.unsignedProposalId, review.id);
    assert.ok(error.cause instanceof Error && error.cause.message.includes('EIP-712'));
    return true;
  });
  assert.equal(signed.mock.callCount(), 0);
  assert.equal(post.mock.callCount(), writes);
});

test('WalletConnect needs signing access for this account on the active network at handoff', async t => {
  const { session, state, provider, grant, post, prepare } = await dynamicClaim(t);
  const writes = post.mock.callCount();
  provider.walletProviderType = 'walletConnect';
  const request = t.mock.fn(async () => { throw Object.assign(new Error('Request already sent'), { code: 4100 }); });
  provider.request = request;
  const original = structuredClone(grant);
  const arc = 'eip155:5042002';
  const other = arc + ':0x1111111111111111111111111111111111111111';
  let networkId = '1';
  provider.getActiveNetworkId = async () => ({ networkId });
  for (const change of ['account', 'method', 'chain', 'network']) {
    const review = await prepare();
    let checked = false;
    state.read = async () => { checked = true; return state.addresses; };
    await assert.rejects(session.authorize(review.id, undefined, undefined, () => {
      if (!checked) return;
      // The final checkpoint can outlast the pairing's previous permissions.
      if (change === 'account') grant.accounts = [arc + ':' + state.addresses[0], other];
      if (change === 'method') grant.methods = ['eth_sendTransaction'];
      if (change === 'chain') grant.chains = [arc];
      if (change === 'network') {
        grant.chains = ['eip155:1', arc];
        grant.accounts = [...original.accounts, other];
        networkId = '5042002';
      }
    }), error => {
      assert.ok(error instanceof ReviewPreflightError, change);
      assert.equal(error.code, 'review_wallet_unavailable');
      assert.equal(error.unsignedProposalId, review.id);
      return true;
    });
    assert.equal(request.mock.callCount(), 0);
    session.cancelReview(review.id);
    Object.assign(grant, original);
    networkId = '1';
  }
  // Once the request has left the connector, a permission error proves nothing about signing.
  const review = await prepare();
  await assert.rejects(session.authorize(review.id), /Request already sent/);
  grant.methods = [];
  await assert.rejects(session.authorize(review.id), error => {
    assert.ok(error instanceof Error && !('unsignedProposalId' in error));
    return true;
  });
  assert.equal(request.mock.callCount(), 1);
  assert.equal(post.mock.callCount(), writes);
});

test('a wallet refusal from a host checkpoint is not a spending decision', async t => {
  const { session, state, post, prepare } = await dynamicClaim(t);
  const writes = post.mock.callCount();
  const signed = t.mock.fn();
  state.afterSignature = signed;
  for (const refusal of [new WalletRequestError('wallet_request_rejected', 4001, new Error('Other request')),
    new UserRejectedError({ action: 'verify unrelated request' })]) {
    const review = await prepare();
    let connectionChecked = false;
    state.read = async () => { connectionChecked = true; return state.addresses; };
    await assert.rejects(session.authorize(review.id, undefined, undefined, () => {
      if (connectionChecked) throw refusal;
    }), error => error === refusal);
    session.cancelReview(review.id);
  }
  assert.equal(signed.mock.callCount(), 0);
  assert.equal(post.mock.callCount(), writes);
});

test('only a refusal defined by the selected Dynamic provider releases an unsigned claim', async t => {
  const { session, state, provider, post, prepare } = await dynamicClaim(t);
  const writes = post.mock.callCount();
  const wrapped = new UserRejectedRequestError(Object.assign(new Error('Provider failed'), { code: 5000 }));
  const mobile = new UnknownRpcError(Object.assign(new Error('MetaMask declined'), { code: 53, rpcCode: 4001 }));
  for (const [type, name, failure, refused] of [
    ['browserExtension', 'MetaMask', { code: 4001 }, true],
    ['walletConnect', 'External wallet', { code: 5000 }, true],
    ['walletConnect', 'External wallet', wrapped, true],
    ['browserExtension', 'External wallet', { code: 5000 }, false],
    ['browserExtension', 'External wallet', wrapped, false],
    ['qrCode', 'MetaMask', { code: 53, rpcCode: 4001 }, true],
    ['qrCode', 'MetaMask', mobile, true],
    ['browserExtension', 'MetaMask', mobile, false],
    ['qrCode', 'MetaMask', { code: 53, rpcCode: -32603 }, false],
    ['qrCode', 'External wallet', { code: 53, rpcCode: 4001 }, false],
    ['browserExtension', 'MetaMask', { code: 53, rpcCode: 4001 }, false],
  ] as const) {
    provider.walletProviderType = type;
    provider.metadata.displayName = name;
    const review = await prepare();
    state.signError = failure instanceof Error ? failure : Object.assign(new Error('Wallet request failed'), failure);
    await assert.rejects(session.authorize(review.id), error => {
      assert.equal(error instanceof SpendingSignatureRejectedError, refused, type + ' ' + JSON.stringify(failure));
      if (error instanceof SpendingSignatureRejectedError) {
        assert.equal(error.proposalId, review.id);
        assert.equal(error.providerCode, type === 'walletConnect' ? 5000 : 4001);
      } else assert.equal(error, state.signError);
      return true;
    });
    state.signError = undefined;
    session.cancelReview(review.id);
  }
  assert.equal(post.mock.callCount(), writes);
});

for (const delegated of [false, true]) {
  test('canceling embedded verification ' + (delegated ? 'preserves an earlier signer handoff' : 'releases a fresh claim'), async t => {
    const { wallet, state, onStepUp, setVerificationRequired } = embeddedWallet(t);
    const fallback = (sign: Spend): Spend => async (id, signal, check) => {
      // The primary signature is lost before the fallback starts verification.
      setVerificationRequired(false);
      await sign(id, signal);
      setVerificationRequired(true);
      return sign(id, signal, check);
    };
    const { session, header, post, prepare } = await claimWithWallet(t, wallet, delegated ? fallback : undefined);
    const writes = post.mock.callCount();
    const signed = t.mock.fn();
    state.afterSignature = signed;
    let expiredAt: number | undefined;
    t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async (block?: number) =>
      block === undefined && expiredAt !== undefined ? { blockNum: () => expiredAt } : header);
    for (const refusal of [new WalletRequestError('wallet_request_rejected', 'MFA_CANCEL', undefined),
      new UserRejectedError({ action: 'verify MFA' })]) {
      onStepUp.mock.mockImplementationOnce(async () => { throw refusal; });
      expiredAt = undefined;
      const review = await prepare();
      setVerificationRequired(true);
      await assert.rejects(session.authorize(review.id), error => {
        assert.ok(error instanceof WalletRequestError);
        assert.equal(error.code, 'wallet_request_rejected');
        assert.equal(error.providerCode, refusal instanceof WalletRequestError ? refusal.providerCode : refusal.code);
        assert.equal(error instanceof SpendingSignatureRejectedError, !delegated);
        return true;
      });
      expiredAt = review.expiresAt;
      await assert.rejects(session.authorize(review.id), error => {
        assert.ok(error instanceof ReviewExpiredError);
        assert.equal(error.unsignedProposalId, delegated ? undefined : review.id);
        return true;
      });
      session.cancelReview(review.id);
    }
    assert.equal(onStepUp.mock.callCount(), 2);
    assert.equal(signed.mock.callCount(), delegated ? 2 : 0);
    assert.equal(post.mock.callCount(), writes);
  });
}

test('a typed-data adapter forwarding a fallback refusal preserves the unresolved first signature', async t => {
  const { client, state, address } = createDynamicProvider();
  const dynamic = fromDynamicWallet({ client, wallet: verifiedEvmWallets(client)[0] });
  assert.ok('signTypedData' in dynamic);
  const request = dynamic.signTypedData;
  const wallet = fromTypedDataSigner({ address, async signTypedData(data, signal, check) {
    if (data.primaryType !== 'MidenTransaction') return request(data, signal, check);
    await check?.();
    await request(data, signal);
    state.signError = Object.assign(new Error('Fallback declined'), { code: 4001 });
    return request(data, signal);
  } });
  const { session, header, post, prepare } = await claimWithWallet(t, wallet);
  const writes = post.mock.callCount();
  const signed = t.mock.fn();
  state.afterSignature = signed;
  const review = await prepare();
  await assert.rejects(session.authorize(review.id), error => {
    assert.ok(error instanceof WalletRequestError && !(error instanceof SpendingSignatureRejectedError));
    assert.equal(error.providerCode, 4001);
    return true;
  });
  t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async (block?: number) =>
    block === undefined ? { blockNum: () => review.expiresAt } : header);
  await assert.rejects(session.authorize(review.id), error => {
    assert.ok(error instanceof ReviewExpiredError && !('unsignedProposalId' in error));
    return true;
  });
  assert.equal(signed.mock.callCount(), 1);
  assert.equal(post.mock.callCount(), writes);
});

for (const failure of ['account read', 'refusal', 'refusal with a wrapped check', 'refusal without a check']) {
  test('a delegated Dynamic ' + failure + ' cannot clear a signature lost in the same authorization', async t => {
    let delegatedAgain = false;
    const { session, state, post, prepare, header } = await dynamicClaim(t, sign => async (id, signal, check) => {
      assert.ok(check);
      await check();
      await sign(id, signal);
      // The wrapper loses the first result and delegates again. The second
      // request cannot establish what happened to the first signature.
      delegatedAgain = true;
      if (failure === 'refusal with a wrapped check') return sign(id, signal, () => check());
      if (failure === 'refusal without a check') return sign(id, signal);
      return sign(id, signal, check);
    });
    const writes = post.mock.callCount();
    const review = await prepare();
    const signed = t.mock.fn(() => {
      if (failure !== 'account read') state.signError = Object.assign(new Error('Declined'), { code: 4001 });
    });
    state.afterSignature = signed;
    state.read = async () => {
      if (delegatedAgain && failure === 'account read') throw new Error('Second account lookup unavailable');
      return state.addresses;
    };
    await assert.rejects(session.authorize(review.id), error => {
      assert.ok(error instanceof Error && !('unsignedProposalId' in error));
      if (failure !== 'account read') {
        assert.ok(error instanceof WalletRequestError && !(error instanceof SpendingSignatureRejectedError));
      } else assert.match(error.message, /Could not read the accounts/);
      return true;
    });

    assert.ok(review.expiresAt !== undefined);
    t.mock.method(RpcClient.prototype, 'getBlockHeaderByNumber', async (block?: number) =>
      block === undefined ? { blockNum: () => review.expiresAt } : header);
    await assert.rejects(session.authorize(review.id), error => {
      assert.ok(error instanceof ReviewExpiredError && !('unsignedProposalId' in error));
      return true;
    });
    assert.equal(signed.mock.callCount(), 1);
    assert.equal(post.mock.callCount(), writes);
  });
}
