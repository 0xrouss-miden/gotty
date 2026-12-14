import { accountId } from '../address.ts';
import { validateAmount } from '../amount.ts';
import type { SwapAsset, SwapOfferFiles } from './types.ts';

export function swapAsset(input: SwapAsset): SwapAsset {
  return Object.freeze({ faucetId: accountId(input.faucetId), amount: validateAmount(input.amount) });
}

export function copyOfferFiles(files: SwapOfferFiles): SwapOfferFiles {
  return { ...files, offer: swapAsset(files.offer), request: swapAsset(files.request),
    offerFile: Uint8Array.from(files.offerFile), returnFile: Uint8Array.from(files.returnFile) };
}
