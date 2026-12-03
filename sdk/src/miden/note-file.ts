import type { NoteAssets, NoteFile } from '@miden-sdk/miden-sdk';

export type OwnNoteHandle = <T extends { free(): void }>(handle: T) => T;

/** The web SDK allocates WASM wrappers. Native Node objects are garbage collected. */
export function noteHandleScope() {
  const handles: Array<{ free(): void }> = [];
  const own: OwnNoteHandle = handle => { handles.push(handle); return handle; };
  return { own, close() { for (const handle of handles.reverse()) handle.free?.(); } };
}

export function withNoteHandles<T>(action: (own: OwnNoteHandle) => T): T {
  const scope = noteHandleScope();
  try { return action(scope.own); } finally { scope.close(); }
}

export function matchesNoteFileEncoding(source: Pick<NoteFile, 'serialize'>, bytes: Uint8Array): boolean {
  const encoded = source.serialize();
  return encoded.length === bytes.length && encoded.every((byte, index) => byte === bytes[index]);
}

/** The typed projections omit assets that do not fit their standard layout. */
export function noteAssetCount(assets: NoteAssets): number {
  return withNoteHandles(own => assets.assets().map(own).length);
}
