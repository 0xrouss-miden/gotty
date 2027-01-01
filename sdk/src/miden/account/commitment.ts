import { AccountId, Endpoint, RpcClient, type Account } from '@miden-sdk/miden-sdk';
import { AccountConflictError } from '../errors.ts';
import { withNativeHandles } from '../native-handles.ts';
import { isBlock } from '../operation-recovery/handle.ts';

export async function accountProof(rpc: RpcClient, accountId: string, check: () => void) {
  check();
  const id = AccountId.fromHex(accountId);
  try {
    const proof = await rpc.getAccountProof(id);
    return withNativeHandles(own => {
      own(proof);
      check();
      const block = proof.blockNum();
      if (!isBlock(block) || own(proof.accountId()).toString() !== accountId) {
        throw new AccountConflictError('account_state_changed');
      }
      return { block, commitment: own(proof.accountCommitment()).toHex() };
    });
  } finally { id.free?.(); }
}

/** The pinned multisig loader skips the chain check for nonce zero. An old Guardian snapshot
 * can still say zero after a first spend. Require an empty leaf or the exact genesis state. */
export async function checkInitialState(account: Account, rpcUrl: string, check: () => void, creating = false) {
  check();
  const nonce = withNativeHandles(own => own(account.nonce()).asInt());
  if (nonce !== 0n) {
    if (creating) throw new AccountConflictError('account_state_changed');
    return;
  }
  const id = withNativeHandles(own => own(account.id()).toString());
  const rpc = new RpcClient(new Endpoint(rpcUrl));
  try {
    const { commitment } = await accountProof(rpc, id, check);
    if (commitment !== '0x' + '0'.repeat(64) &&
        (creating || commitment !== withNativeHandles(own => own(account.to_commitment()).toHex()))) {
      throw new AccountConflictError('account_state_changed');
    }
  } finally { rpc.free?.(); }
}
