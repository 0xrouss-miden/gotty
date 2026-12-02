/** SHA-256 of exactly the delivered bytes, encoded as lowercase hex without a prefix. */
export async function privatePaymentDigest(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}
