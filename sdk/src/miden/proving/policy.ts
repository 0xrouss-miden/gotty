import { LocalProverUnavailableError, PilotError } from '../errors.ts';

type Provers = {
  remote: { mode?: 'remote'; url: string; receives: 'transaction-witness' };
  local: Readonly<{ mode: 'local' }>;
};

/** Where this Miden session generates transaction proofs. */
export type ProvingMode = keyof Provers;
export type ProverDisclosure<Mode extends ProvingMode = 'remote'> = Provers[Mode];
export type ProvingServices<Mode extends ProvingMode> = Readonly<{
  guardianUrl: string;
  rpcUrl: string;
  prover: ProverDisclosure<Mode>;
}>;

export function assertLocalProvingAvailable(): void {
  if (typeof Worker !== 'function') throw new LocalProverUnavailableError();
}

export function readProvingMode(value: unknown): ProvingMode {
  if (value === undefined) return 'remote';
  if (value === 'local' || value === 'remote') return value;
  throw new PilotError('The proving option must be "local" or "remote".');
}

export function proverDisclosure<Mode extends ProvingMode>(mode: Mode, remoteUrl: string): ProverDisclosure<Mode> {
  const provers: Provers = {
    local: Object.freeze({ mode: 'local' }),
    remote: Object.freeze({ url: remoteUrl, receives: 'transaction-witness' }),
  };
  return provers[mode];
}
