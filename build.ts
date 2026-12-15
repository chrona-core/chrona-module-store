import { createHash } from 'node:crypto';
import { buildChronaPage } from '@chrona/web-ui/build-page';

const root = import.meta.dir;
const { javascript, css = '' } = await buildChronaPage({
  entry: `${root}/src/App.tsx`,
  module: 'store',
  css: await Bun.file(`${root}/src/store.css`).text(),
});
const jsPath = 'dist/page.js';
const cssPath = 'dist/page.css';
await Promise.all([
  Bun.write(`${root}/${jsPath}`, javascript),
  Bun.write(`${root}/${cssPath}`, css),
]);
await Bun.write(`${root}/chrona-material.json`, JSON.stringify({
  schema: 1,
  source: ['README.md', 'build.ts', 'bun.lock', 'catalog.json', 'index.ts', 'meta.json', 'module.json', 'package.json',
    'src/App.tsx', 'src/KernelUpdate.tsx', 'src/access.ts', 'src/catalog.ts', 'src/github.ts', 'src/icons.ts', 'src/repository.ts', 'src/store.css', 'src/submissions.ts', 'src/updates.ts', 'tsconfig.json'],
  artifacts: [
    { path: jsPath, sha256: createHash('sha256').update(javascript).digest('hex') },
    { path: cssPath, sha256: createHash('sha256').update(css).digest('hex') },
  ],
  build: { commands: ['bun build.ts'], toolchain: `Bun ${Bun.version}`, target: 'browser' },
}, null, 2) + '\n');
