// Compiled inside the generated consumer. Assignment alone accepts a change
// from a writable property to readonly, even if existing callers write to it.
type SameProperty<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type WritableKeys<T> = {
  [K in keyof T]-?: SameProperty<Pick<T, K>, Readonly<Pick<T, K>>> extends true ? never : K
}[keyof T];

// TypeScript allows any in either direction. Check the immediate parameter
// and return types too, including callbacks on optional options.
type HasAny<T> = 0 extends (1 & T) ? true :
  T extends (...args: infer Args) => infer Result ? 0 extends (1 & (Args[number] | Result)) ? true : false : false;
type AnyKeys<T> = { [K in keyof T]-?: true extends HasAny<T[K]> ? K : never }[keyof T];

// keyof a union only includes shared keys. Distribute before collecting all
// keys and writable keys, keeping each set together with its original variant.
type Shape<T> = T extends unknown ? [T, keyof T, WritableKeys<T>, AnyKeys<T>, HasAny<T>] : never;
export type Compatible<A, B> =
  [A] extends [B] ? [B] extends [A] ?
    [Shape<A>] extends [Shape<B>] ? [Shape<B>] extends [Shape<A>] ? true
      : 'Current property names, writability or any types differ from dev.1'
      : 'A dev.1 property changed name, writability or any type'
    : 'Current values cannot be used by a dev.1 consumer'
    : 'A dev.1 value no longer fits the current type';
export type Assert<T extends true> = T;

// Public classes in the two packages have different private brands. Check a
// caller's arguments independently of the instance returned by a constructor.
export type CallShape<Args extends unknown[]> = { [K in keyof Args]: Shape<Args[K]> };
export type StaticCall<Args extends unknown[], Result> = [CallShape<Args>, Pick<Awaited<Result>, keyof Awaited<Result>>];
export type ConstructorShape<T> = T extends abstract new (...args: infer A) => unknown ? CallShape<A> : never;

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

// @ts-expect-error A previously accepted option disappears behind an unchanged method signature.
export type ChangedInput = Assert<Compatible<CallShape<[{ id: string; onClose?: () => void }]>, CallShape<[{ id: string }]>>>;

// @ts-expect-error An optional property does not permit an explicit undefined under exact optional semantics.
export type ChangedOptional = Assert<Compatible<{ mode?: string }, { mode?: string | undefined }>>;
// @ts-expect-error Widening a callback to any loses the contextual type for an unannotated parameter.
export type ChangedCallback = Assert<Compatible<{ log?: (s: string) => void }, { log?: ReturnType<typeof JSON.parse> }>>;

// @ts-expect-error Preserving the callback itself while widening its parameter also loses type safety.
export type ChangedArgument = Assert<Compatible<{ log?: (s: string) => void }, { log?: (s: ReturnType<typeof JSON.parse>) => void }>>;
// @ts-expect-error A standalone function type can lose its return type without changing any property.
export type ChangedReturn = Assert<Compatible<() => number, () => ReturnType<typeof JSON.parse>>>;
