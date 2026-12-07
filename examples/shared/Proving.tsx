import { useId } from 'react';
import type { ProverDisclosure, ProvingMode } from '@gotty/miden';

const localProof = 'This browser computes the proof and keeps the transaction witness on this device during proving.';
const remoteProof = (url: string) => <><code>{url}</code> receives the transaction witness to compute the proof.</>;

export function ProvingChoice({ mode, remoteUrl, disabled, onChange }: {
  mode: ProvingMode; remoteUrl: string; disabled: boolean; onChange(mode: ProvingMode): void;
}) {
  const description = useId();
  return <>
    <label>Transaction proving
      <select aria-describedby={description} value={mode} disabled={disabled} onChange={event => {
        const next = event.currentTarget.value;
        if (next === 'local' || next === 'remote') onChange(next);
      }}>
        <option value="remote">Remote prover</option>
        <option value="local">This browser</option>
      </select>
    </label>
    <p id={description}>{mode === 'local' ? localProof : remoteProof(remoteUrl)}</p>
  </>;
}

export function ProverDetails({ prover }: { prover: ProverDisclosure<ProvingMode> }) {
  return prover.mode === 'local'
    ? <><dt>Local prover</dt><dd>{localProof}</dd></>
    : <><dt>Remote prover</dt><dd>{remoteProof(prover.url)}</dd></>;
}
