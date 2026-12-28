import { createNearBridge, nearRoutes } from '../../bridge/src/providers/near/provider.ts';
import { signed } from '../../bridge/tests/near-signed-quotes.ts';

// Replay a public historical fixture against a simulated same-origin 1Click relay.
const { recipient, refundTo: sender, amount, originAsset } = signed.bitcoin.quoteRequest;
const route = nearRoutes.find(item => item.originAsset === originAsset).id;
window.exampleQuote = signed.bitcoin;
window.quote = async () => {
  const bridge = createNearBridge({ sender, recipient });
  const result = await bridge.quote({ route, amount: BigInt(amount) }, new AbortController().signal);
  return [result.phase, result.output, result.route];
};
