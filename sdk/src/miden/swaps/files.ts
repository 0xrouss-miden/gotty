import type { MidenNetworkName } from '../network.ts';
import { assetId } from '../address.ts';
import { validateAmount } from '../amount.ts';
import type { SwapAsset, SwapOfferFiles } from './types.ts';

export function swapAsset(input: SwapAsset, network?: MidenNetworkName): SwapAsset {
  return Object.freeze({ faucetId: assetId(input.faucetId, network), amount: validateAmount(input.amount) });
}

export function copyOfferFiles(files: SwapOfferFiles, network?: MidenNetworkName): SwapOfferFiles {
  return { ...files, offer: swapAsset(files.offer, network), request: swapAsset(files.request, network),
    offerFile: Uint8Array.from(files.offerFile), returnFile: Uint8Array.from(files.returnFile) };
}
