import type { PublicClient } from 'viem';
import { BridgeError } from '../../core/errors.ts';
import { arcRoute, embeddedId, xReserveAbi } from './terms.ts';

// Both direct deposits and CCTP forwarding name the domain and local token.
// The issuer that receives them is determined by the live xReserve mapping.
export async function verifyArcIssuer(client: Pick<PublicClient, 'readContract'>) {
  const { xReserve, midenDomain, usdc, faucetId } = arcRoute;
  const [registered, remote] = await Promise.all([
    client.readContract({ address: xReserve, abi: xReserveAbi, functionName: 'isRemoteDomainRegistered', args: [midenDomain] }),
    client.readContract({ address: xReserve, abi: xReserveAbi, functionName: 'getRemoteToken', args: [midenDomain, usdc] }),
  ]);
  if (!registered || remote !== embeddedId(faucetId)) throw new BridgeError('Arc does not confirm the Miden Testnet USDCx issuer.');
}
