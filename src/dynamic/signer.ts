import { Eip712Signer, type Eip1193SignerProvider } from '@openzeppelin/miden-multisig-client';
import type { Address, Hex, TypedDataDefinition } from 'viem';

export type SignTypedData = (data: TypedDataDefinition) => Promise<Hex>;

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
  return Eip712Signer.connect(provider);
}
