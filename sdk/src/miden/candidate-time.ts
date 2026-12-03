/** Guardian serializes UTC timestamps with up to nine fractional digits. */
export function guardianTime(value: unknown): bigint | null {
  if (typeof value !== 'string' || value.length > 35) return null;
  const match = /^(\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,9}))?(?:Z|\+00:00)$/.exec(value);
  if (!match) return null;
  const millis = Date.parse(match[1] + 'Z');
  if (!Number.isFinite(millis) || new Date(millis).toISOString().slice(0, 19) !== match[1]) return null;
  return BigInt(millis) * 1_000_000n + BigInt((match[2] ?? '').padEnd(9, '0'));
}

export function candidateTimeAtOrAfter(value: unknown, start: string): value is string {
  const observed = guardianTime(value), earliest = guardianTime(start);
  return observed !== null && earliest !== null && observed >= earliest;
}
