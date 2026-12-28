import { sender as arcSender } from '../../../bridge/tests/arc-fixture.ts';

export const params = new URLSearchParams(location.search);
export const word = number => '0x' + number.toString(16).padStart(64, '0');
export const funding = params.has('bridge');
export const eth = params.has('eth');
export const sender = params.has('sepolia') ? '0x' + '11'.repeat(20) : arcSender;

export const scenario = window.signing = {
  authRefreshes: 0, profileReads: 0, lookups: 0, creations: 0,
  connections: 0, signatures: 0, resumes: 0, submissions: 0, challenges: 0, connectionChecks: 0, attempts: 0, deliveries: [], claimChecks: [],
};
export const hold = name => new Promise(resolve => { scenario[name] = resolve; });

export function countPrompt(action) {
  sessionStorage.prompts = JSON.stringify([...JSON.parse(sessionStorage.prompts ?? '[]'), action]);
}
