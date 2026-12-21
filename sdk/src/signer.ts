import { bindGuardianSigner } from './evm/guardian.ts';
import type { Eip712Signer } from '@openzeppelin/miden-multisig-client';
import type { Address, TypedDataDefinition } from 'viem';
import type { SignTypedData } from './evm/types.ts';
export type { SignTypedData } from './evm/types.ts';

export async function connectGuardianSigner(
  address: Address,
  signTypedData: (data: TypedDataDefinition, operation?: AbortSignal, beforePrompt?: () => Promise<void>) => ReturnType<SignTypedData>,
  assertActive: () => void,
): Promise<Eip712Signer> {
  return bindGuardianSigner(address, signTypedData, assertActive);
}
