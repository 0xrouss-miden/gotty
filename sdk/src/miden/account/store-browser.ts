/** Each session owns one IndexedDB database, including when client creation fails. */
export async function createSessionStore() {
  const name = `gotty-${crypto.randomUUID()}`;
  return {
    name,
    async remove(): Promise<void> {
      if (typeof indexedDB === 'undefined') return;
      await new Promise<void>((resolve, reject) => {
        const deletion = indexedDB.deleteDatabase(name);
        deletion.onsuccess = () => resolve();
        deletion.onerror = () => reject(deletion.error);
      });
    },
  };
}
