/** Lowercase hex without a prefix, including on Node 22 and browsers without Uint8Array.toHex. */
export function hexBytes(bytes: Uint8Array) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}
