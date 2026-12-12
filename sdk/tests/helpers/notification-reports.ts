import type { TestContext } from 'node:test';

export function captureReports(t: TestContext): unknown[] {
  const reports: unknown[] = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, 'reportError');
  Object.defineProperty(globalThis, 'reportError', { configurable: true, value: (error: unknown) => reports.push(error) });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'reportError', original);
    else Reflect.deleteProperty(globalThis, 'reportError');
  });
  return reports;
}
