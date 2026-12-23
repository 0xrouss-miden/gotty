import type { Plugin } from 'vite';

// These apps only ship browser bundles. Rollup ignores React Server Component
// directives and misplaced purity hints. Count the known vendor warnings without
// hiding new packages, first-party warnings or other diagnostics from the same file.
export function reportClientWarnings(): Plugin {
  const counts = new Map<string, number>();
  return {
    name: 'report-client-warnings',
    apply: 'build',
    config() {
      return { build: { rollupOptions: {
        onwarn(warning, report) {
          const path = warning.id?.replaceAll('\\', '/').split('/node_modules/').at(-1);
          const vendor = path?.match(/^(@[^/]+\/[^/]+|[^/]+)\//)?.[1];
          const directive = warning.code === 'MODULE_LEVEL_DIRECTIVE' && warning.message.includes('"use client"') &&
            ['@tanstack/react-query', '@base-ui/react', '@base-ui/utils', '@headlessui/react', '@marsidev/react-turnstile'].includes(vendor ?? '');
          const annotation = warning.code === 'INVALID_ANNOTATION' && warning.message.includes('__PURE__') &&
            ['@privy-io/react-auth', 'zod', 'ox'].includes(vendor ?? '');
          if (!directive && !annotation) return report(warning);
          const key = vendor + ' ' + warning.code;
          counts.set(key, (counts.get(key) ?? 0) + 1);
        },
      } } };
    },
    buildEnd() {
      for (const [source, count] of [...counts].sort()) this.warn(`${source} × ${count}. See CONTRIBUTING.md for details.`);
      counts.clear();
    },
  };
}
