import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/migrate.ts'],
  format: ['esm'],
  target: 'node24',
  platform: 'node',
  clean: true,
  sourcemap: true,
  // Bundle workspace packages (TypeScript source); every npm package stays external
  // and is resolved from node_modules at runtime (native modules such as argon2 included).
  noExternal: [/^@kotoba\//],
  external: [/^(?!@kotoba\/)[^./]/],
});
