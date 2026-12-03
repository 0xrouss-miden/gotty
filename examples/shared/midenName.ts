import { AccountId, Word } from '@miden-sdk/miden-sdk';
import type { AccountAsset } from '@gotty/miden';

// Codec 1 of the Miden Name testnet deployment in https://testnet.miden.name/config.json.
const nameFaucetId = '0x3817b63f2cbdd551387e905c7b1a86';
const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';

function issuerLimbs() {
  const id = AccountId.fromHex(nameFaucetId);
  const prefix = id.prefix(), suffix = id.suffix();
  try { return { prefix: prefix.asInt(), suffix: suffix.asInt() | 1n }; }
  finally { prefix.free?.(); suffix.free?.(); id.free?.(); }
}
const issuer = issuerLimbs();

function limbs(hex: string) {
  const word = Word.fromHex(hex);
  try { return word.toU64s(); }
  finally { word.free?.(); }
}

function decodeChunk(chunk: bigint) {
  let text = '';
  for (let n = chunk; n > 0n; n /= 37n) {
    const digit = Number(n % 37n);
    if (digit === 0) return;
    text = alphabet[digit - 1] + text;
  }
  return text;
}

export function testnetMidenName(asset: Extract<AccountAsset, { kind: 'nonFungible' }>): string | undefined {
  if (asset.issuerId !== nameFaucetId) return;
  const [a, b, suffix, prefix] = limbs(asset.vaultKey);
  const [first, second, version, reserved] = limbs(asset.value);
  if (suffix !== issuer.suffix || prefix !== issuer.prefix || a !== first || b !== second || version !== 1n || reserved !== 0n) return;
  const left = decodeChunk(first), right = decodeChunk(second);
  if (!left || left.length > 11 || right === undefined || right.length > 10 || (right && left.length !== 11)) return;
  return `${left}${right}.miden`;
}
