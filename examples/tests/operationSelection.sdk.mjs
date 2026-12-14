export { formatAmount, parseAmount } from '@gotty/miden/miden/amount';
export { PilotError } from '@gotty/miden/miden/errors';
export const midenTestnet = { proverUrl: 'https://prover.example' };
export const connectMiden = options => window.connectFixtureSession(options);
