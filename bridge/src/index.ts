import { directArc, fundingRoute } from './catalog.ts';
import { captureServices } from './core/services.ts';
import type { FundingProvider, FundingServices } from './core/types.ts';
import { captureAgglayerServices, type AgglayerServices } from './providers/agglayer/services.ts';
import { createArcProvider } from './providers/arc/provider.ts';

export { testnetRoutes, fundingRoute, directArc, agglayerRoutes, cctpRoutes, epochRoutes } from './catalog.ts';
export { BridgeError, WalletRequestDeclinedError, WalletRequestDeclinedError as ArcRequestDeclined } from './core/errors.ts';
export type {
  FundingAction, FundingCall, FundingChain, FundingEvidence, FundingOwner, FundingProvider, FundingRecord,
  FundingRequest, FundingRoute, FundingServices, FundingSubmission, ProviderStatus,
} from './core/types.ts';
export { createArcProvider };
export { arcTestnet } from './chains.ts';
export { createArcBridge, type ArcServices, type ArcStatus, type ArcSubmission } from './providers/arc/client.ts';
export {
  arcRoute, parseArcTransfer, prepareArcDeposit, type ArcCall, type ArcStep, type ArcTransfer,
} from './providers/arc/terms.ts';

/** Resolve from the pinned catalog. Never take a provider or URL from a receipt. */
export async function fundingProvider(id: string, host: FundingServices | AgglayerServices = {}): Promise<FundingProvider> {
  const route = fundingRoute(id);
  if (route.id === directArc.id) return createArcProvider(host);
  const services = route.provider === 'agglayer' ? captureAgglayerServices(host) : captureServices(host);
  if (route.provider === 'agglayer') return (await import('./providers/agglayer/provider.ts')).createAgglayerProvider(services);
  if (route.provider === 'epoch') return (await import('./providers/epoch/provider.ts')).createEpochProvider(services);
  return (await import('./providers/cctp/provider.ts')).createCctpProvider(services);
}
