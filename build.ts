import { createHash } from 'node:crypto';
import { buildChronaPage } from '@chrona/web-ui/build-page';

const root = import.meta.dir;
const { javascript } = await buildChronaPage({ entry: `${root}/src/App.tsx`, module: 'store' });
const path = 'dist/page.js';
await Bun.write(`${root}/${path}`, javascript);
await Bun.write(`${root}/chrona-material.json`, JSON.stringify({
  schema: 1,
  source: ['README.md', 'build.ts', 'bun.lock', 'catalog.json', 'index.ts', 'module.json', 'package.json',
    'src/App.tsx', 'src/catalog.ts', 'src/repository.ts', 'src/submissions.ts', 'src/updates.ts'],
  artifacts: [{ path, sha256: createHash('sha256').update(javascript).digest('hex') }],
  build: { commands: ['bun build.ts'], toolchain: `Bun ${Bun.version}`, target: 'browser' },
}, null, 2) + '\n');
