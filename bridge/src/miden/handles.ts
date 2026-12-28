export function handles() {
  const resources: { free(): void }[] = [];
  return {
    keep<T extends { free(): void }>(value: T) { resources.push(value); return value; },
    close() { for (const resource of resources.reverse()) resource.free?.(); },
  };
}
