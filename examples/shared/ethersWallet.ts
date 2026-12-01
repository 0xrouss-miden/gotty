import { fromTypedDataSigner } from '@gotty/miden';
import type { Signer, TypedDataField } from 'ethers';
import type { Address } from 'viem';

/** The host supplies its selected address and ethers v6 signer. */
export function fromEthersSigner(address: Address, signer: Signer) {
  return fromTypedDataSigner({ address, signTypedData({ domain, types, message }) {
    // ethers derives EIP712Domain from domain and expects mutable field arrays.
    const fields: Record<string, TypedDataField[]> = {};
    for (const [type, members] of Object.entries(types)) {
      if (type !== 'EIP712Domain' && members) fields[type] = [...members];
    }
    return signer.signTypedData(domain ?? {}, fields, message);
  } });
}
