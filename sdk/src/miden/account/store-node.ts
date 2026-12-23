import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** A plain store name persists under ~/.miden. An absolute .db path isolates SQLite and its keystore. */
export async function createSessionStore() {
  const directory = await mkdtemp(resolve(tmpdir(), 'gotty-session-'));
  return {
    name: join(directory, 'session.db'),
    remove: () => rm(directory, { recursive: true, force: true, maxRetries: 3 }),
  };
}
