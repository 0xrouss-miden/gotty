import './claim.js';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

// Nothing can look inside Safari from the test, so the page reports on itself.
const report = (step, state = {}) => fetch('/report/' + step, { method: 'POST', body: JSON.stringify(state) });
const count = items => items.filter(({ name }) => name.startsWith('gotty-')).length;

async function sessionState() {
  const session = window.openSession;
  const notes = await session.refresh().then(snapshot => snapshot.notes.length, error => error.message);
  return {
    ended: session.signal.aborted, notes,
    locks: count((await navigator.locks.query()).held), stores: count(await indexedDB.databases()),
  };
}

const signer = privateKeyToAccount(generatePrivateKey());
window.signForTest = data => signer.signTypedData(data);
try {
  await window.claimOnDevice(signer.address, { leaveOpen: true });
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden) return report('hidden');
    // Give the session time to notice that it lost its lock.
    await new Promise(resolve => setTimeout(resolve, 500));
    return report('returned', await sessionState());
  });
  await report('opened', await sessionState());
} catch (error) {
  await report('opened', { error: error.message });
}
