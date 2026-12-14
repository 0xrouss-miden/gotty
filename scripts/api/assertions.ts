// Compiled inside the generated consumer. Assignment alone accepts a change
// from a writable property to readonly, even if existing callers write to it.
type AssignableBothWays<A, B> = [A] extends [B] ? [B] extends [A] ? true : false : false;
type SameProperty<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type WritableKeys<T> = {
  [K in keyof T]-?: SameProperty<Pick<T, K>, Readonly<Pick<T, K>>> extends true ? never : K
}[keyof T];
export type Compatible<A, B> = AssignableBothWays<A, B> extends true
  ? AssignableBothWays<WritableKeys<A>, WritableKeys<B>> : false;
export type Assert<T extends true> = T;

// Negative controls run in the same compiler pass as the SDK comparison.
// @ts-expect-error An existing app may update a writable receipt.
export type ChangedModifier = Assert<Compatible<{ block?: number }, { readonly block?: number }>>;
// @ts-expect-error A new required field breaks an old caller.
export type ChangedRequirement = Assert<Compatible<{ id?: string }, { id: string }>>;
