import { mkdtemp, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { build } from 'esbuild';

await build({
  entryPoints: ['server/index.ts'],
  outfile: 'dist/node/server/index.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);'
  },
  // ws has JavaScript fallbacks for both optional native extensions.
  define: {
    'process.env.WS_NO_BUFFER_UTIL': '"1"',
    'process.env.WS_NO_UTF_8_VALIDATE': '"1"'
  },
  minifySyntax: true
});

// This metadata travels with the artifact even if the repository root is absent.
await writeFile('dist/package.json', '{"type":"module"}\n');

// Keep build dependencies outside the artifact's module resolution paths.
const stagingDirectory = await mkdtemp('.onreza-build-');
await rename('node_modules', join(stagingDirectory, 'node_modules'));
