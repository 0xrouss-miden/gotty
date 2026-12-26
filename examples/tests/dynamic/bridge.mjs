// Use the package's real calldata, receipt, attestation and WASM note checks.
// Only the network and selected wallet are simulated.
import { createArcBridge as create } from '../../../bridge/src/index.ts';
import { arcFixture } from '../../../bridge/tests/arc-fixture.ts';
export * from '../../../bridge/src/index.ts';

export function createArcBridge() {
  const { services, state } = arcFixture();
  state.approved = Boolean(sessionStorage.approved);
  state.deposited = Boolean(sessionStorage.deposited);
  state.input = sessionStorage.depositData;
  if (sessionStorage.circleOffline) services.getAttestation = async () => { throw new Error('Circle unavailable'); };
  window.signing.arc = state;
  return create(services);
}
