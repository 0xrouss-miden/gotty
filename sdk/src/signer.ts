import type { Eip712Signer, Eip1193SignerProvider } from '@openzeppelin/miden-multisig-client';
import type { Address, TypedDataDefinition } from 'viem';
import type { SignTypedData } from './evm.ts';
export type { SignTypedData } from './evm.ts';

export async function connectGuardianSigner(
  address: Address,
  signTypedData: SignTypedData,
  assertActive: () => void,
): Promise<Eip712Signer> {
  const provider: Eip1193SignerProvider = {
    async request({ method, params }) {
      assertActive();
      if (method === 'eth_requestAccounts') return [address];
      const [requestedAddress, payload] = params;
      if (
        method !== 'eth_signTypedData_v4' || typeof requestedAddress !== 'string' ||
        requestedAddress.toLowerCase() !== address.toLowerCase() || typeof payload !== 'string'
      ) {
        throw new Error('The signing request is incompatible with the connected wallet.');
      }

      // The pinned Guardian SDK owns the domain, types, primary type and message.
      const signature = await signTypedData(JSON.parse(payload) as TypedDataDefinition);
      assertActive();
      return signature;
    },
  };
  const { Eip712Signer } = await import('@openzeppelin/miden-multisig-client');
  assertActive();
  return Eip712Signer.connect(provider);
}
