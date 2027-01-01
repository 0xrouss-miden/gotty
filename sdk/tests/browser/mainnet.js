import { checkMidenNetwork, midenMainnet } from '@gotty/miden';

window.checkMainnet = async () => {
  const identity = await checkMidenNetwork(midenMainnet, AbortSignal.timeout(90_000));
  return { identity, stores: (await indexedDB.databases()).map(db => db.name) };
};
