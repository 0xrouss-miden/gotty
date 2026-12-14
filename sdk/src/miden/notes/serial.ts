export const GOLDILOCKS_MODULUS = 0xffffffff00000001n;

export function randomNoteWord(): BigUint64Array {
  // Reject out-of-field samples instead of reducing a uniformly random u64 modulo the field.
  const values = new BigUint64Array(4);
  do { crypto.getRandomValues(values); } while (values.some(value => value >= GOLDILOCKS_MODULUS));
  return values;
}
