import { Eip712Signer, type Eip1193SignerProvider } from '@openzeppelin/miden-multisig-client';
import type { RequestAuthPayload } from '@openzeppelin/guardian-client';
import type { Address, TypedDataDefinition } from 'viem';
import type { PromptCheck } from './preflight.ts';
import type { SignTypedData } from './types.ts';

// Both entry points load this module on demand. Naming the two dependencies here
// keeps unrelated signers and the account client out of the first wallet prompt.
export { IndexedDbSessionKeyStore } from '@openzeppelin/miden-multisig-client';

export async function bindGuardianSigner(
  address: Address,
  signTypedData: (data: TypedDataDefinition, operation?: AbortSignal, beforePrompt?: PromptCheck) => ReturnType<SignTypedData>,
  assertActive: () => void,
  publicKey?: string,
  forgetInvalidKey?: () => void,
) {
  const provider = (operation?: AbortSignal, beforePrompt?: PromptCheck): Eip1193SignerProvider => ({
    async request({ method, params }) {
      assertActive();
      operation?.throwIfAborted();
      if (method === 'eth_requestAccounts') return [address];
      const [requestedAddress, payload] = params;
      if (
        method !== 'eth_signTypedData_v4' || typeof requestedAddress !== 'string' ||
        requestedAddress.toLowerCase() !== address.toLowerCase() || typeof payload !== 'string'
      ) {
        throw new Error('The signing request is incompatible with the connected wallet.');
      }

      // The pinned Guardian SDK owns the domain, types, primary type and message.
      const signature = await signTypedData(JSON.parse(payload) as TypedDataDefinition, operation, beforePrompt);
      assertActive();
      operation?.throwIfAborted();
      return signature;
    },
  });
  assertActive();
  // The official constructor validates the key and derives the selected EVM address.
  let signer: Eip712Signer;
  if (publicKey) {
    try { signer = new Eip712Signer(provider(), publicKey, address); }
    catch (error) {
      forgetInvalidKey?.();
      throw error;
    }
  } else signer = await Eip712Signer.connect(provider());
  return Object.assign(signer, {
    // Reuse the verified key so a reviewed operation can supply its own prompt lifetime.
    signCommitmentWithSignal(id: string, operation: AbortSignal, beforePrompt?: PromptCheck) {
      return new Eip712Signer(provider(operation, beforePrompt), signer.publicKey, address).signCommitment(id);
    },
    signRequestWithSignal(id: string, timestamp: number, payload: RequestAuthPayload, operation: AbortSignal) {
      return new Eip712Signer(provider(operation), signer.publicKey, address).signRequest(id, timestamp, payload);
    },
  });
}
