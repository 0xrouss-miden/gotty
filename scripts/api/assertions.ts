// Compiled inside the generated consumer. Assignment alone accepts a change
// from a writable property to readonly, even if existing callers write to it.
type SameProperty<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type WritableKeys<T> = {
  [K in keyof T]-?: SameProperty<Pick<T, K>, Readonly<Pick<T, K>>> extends true ? never : K
}[keyof T];

// keyof a union only includes shared keys. Distribute before collecting all
// keys and writable keys, keeping each set together with its original variant.
type Shape<T> = T extends unknown ? [T, keyof T, WritableKeys<T>] : never;
export type Compatible<A, B> =
  [A] extends [B] ? [B] extends [A] ?
    [Shape<A>] extends [Shape<B>] ? [Shape<B>] extends [Shape<A>] ? true
      : 'Current property names or writable keys differ from dev.1'
      : 'A dev.1 property was removed or made readonly'
    : 'Current values cannot be used by a dev.1 consumer'
    : 'A dev.1 value no longer fits the current type';
export type Assert<T extends true> = T;

// Negative controls run in the same compiler pass as the SDK comparison.
// @ts-expect-error An existing app may update a writable receipt.
export type ChangedModifier = Assert<Compatible<{ block?: number }, { readonly block?: number }>>;
// @ts-expect-error A new required field breaks an old caller.
export type ChangedRequirement = Assert<Compatible<{ id?: string }, { id: string }>>;
// @ts-expect-error Optional readonly fields are still visible to readers.
export type RemovedKey = Assert<Compatible<{ id: string; readonly mode?: string }, { id: string }>>;
type A = { kind: 'coin'; amount: bigint };
type B = { kind: 'nft'; value: string };
// @ts-expect-error The writable key only exists on the coin variant.
export type ChangedAsset = Assert<Compatible<A | B, Readonly<A> | B>>;
type C = { kind: 'token'; amount: bigint };
// @ts-expect-error Changing which variant allows writes leaves the set of field names unchanged.
export type MovedKey = Assert<Compatible<A | Readonly<C>, Readonly<A> | C>>;
