import type { RpcClient, Word } from '@miden-sdk/miden-sdk';
import { PilotError } from '../errors.ts';
import { rpcTip } from '../operation-recovery/chain.ts';
import { isBlock } from '../operation-recovery/handle.ts';

export type SpendRpc = Pick<RpcClient, 'getNullifierCommitHeight' | 'getBlockHeaderByNumber'>;

/** Confirm a positive result against a fresh tip before treating a spend as final. */
export async function hasSpend(rpc: SpendRpc, nullifier: Word, earliest: number, check: () => void, from = earliest): Promise<boolean> {
  const height = await rpc.getNullifierCommitHeight(nullifier, from);
  check();
  if (height == null) return false;
  const valid = isBlock(height) && height >= earliest && height <= await rpcTip(rpc);
  check();
  if (!valid) throw new PilotError('The RPC reported an invalid note consumption block.');
  return true;
}
