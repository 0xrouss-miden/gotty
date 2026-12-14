import type { NoteAssets } from '@miden-sdk/miden-sdk';

export type OwnNativeHandle = <T extends { free(): void }>(handle: T) => T;

/** The web SDK allocates WASM wrappers. Native Node objects are garbage collected. */
export function nativeHandleScope() {
  const handles: Array<{ free(): void }> = [];
  const own: OwnNativeHandle = handle => { handles.push(handle); return handle; };
  return { own, close() { for (const handle of handles.reverse()) handle.free?.(); } };
}

// This scope ends when the callback returns. Use nativeHandleScope across an await.
export function withNativeHandles<T>(action: (own: OwnNativeHandle) => T): T {
  const scope = nativeHandleScope();
  try { return action(scope.own); } finally { scope.close(); }
}

export function matchesSerializedBytes(source: { serialize(): Uint8Array }, bytes: Uint8Array): boolean {
  const encoded = source.serialize();
  return encoded.length === bytes.length && encoded.every((byte, index) => byte === bytes[index]);
}

/** The typed projections omit assets that do not fit their standard layout. */
export function noteAssetCount(assets: NoteAssets): number {
  return withNativeHandles(own => assets.assets().map(own).length);
}
