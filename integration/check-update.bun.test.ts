import { expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

test('[STORE-015] failed default branch discovery is cached only for the affected app', async () => {
  const root = await mkdtemp(join(import.meta.dir, '.check-'));
  const apps = ['broken', 'local'].map(name => ({ name, id: name, activeHash: 'active', status: 'active' }));
  const path = process.env.PATH;
  let tool!: (event: unknown) => Promise<{ result: unknown }>;
  try {
    for (const app of apps) await mkdir(join(root, app.name));
    await writeFile(join(root, 'git'), `#!/bin/sh
case "$*" in
  *'remote get-url '*) [ "\${PWD##*/}" = broken ] || exit 2; echo https://example.invalid/app.git ;;
  *init*|*for-each-ref*) exit 0 ;;
  *ls-remote*) exit 128 ;;
  *) exit 1 ;;
esac\n`, { mode: 0o755 });
    process.env.PATH = `${root}:${path}`;
    mock.module('chrona', () => ({
      ModelError: Error, readItems: async () => apps,
      on: (name: string, handler: typeof tool) => { if (name === 'tool') tool = handler; },
      chrona: { paths: { data: root, content: root, module: join(import.meta.dir, '..') }, self: {},
        call: async (target: string, args: { moduleId: string; hash: string }) => {
          if (target === 'modules.admit') return { admissionId: 'admission' };
          if (target === 'modules.source') return { ...args, repository: join(root, args.moduleId), sourceCommit: 'abc' };
          throw new Error(target);
        } },
    }));
    await import('../index');
    const check = (name: string) => tool({ caller: { kind: 'owner' }, id: 'check-update', args: { name } });
    const [broken, local] = await Promise.all([check('broken'), check('local')]);
    expect(broken.result).toMatchObject({ update: 'check_failed', updateError: 'Git ls-remote failed' });
    expect(local.result).toMatchObject({ update: 'unchecked' });
    const { cachedUpdate } = await import('../src/updates');
    const { customRelease } = await import('../src/github');
    expect(await cachedUpdate(customRelease(apps[0]!), apps[0]!)).toEqual(broken.result);
  } finally {
    process.env.PATH = path;
    mock.restore();
    await rm(root, { recursive: true, force: true });
  }
});
