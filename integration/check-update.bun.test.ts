import { expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

test('[STORE-015] isolate discovery failures and fetch only changed, uncached branch tips', async () => {
  const root = await mkdtemp(join(import.meta.dir, '.check-'));
  const git = Bun.which('git')!;
  const apps = ['broken', 'local', 'tracked'].map(name => ({ name, id: name, activeHash: 'active', status: 'active' }));
  const path = process.env.PATH;
  let tool!: (event: unknown) => Promise<{ result: unknown }>;
  try {
    for (const app of apps) await mkdir(join(root, app.name));
    const run = (...args: string[]) => {
      const result = Bun.spawnSync([git, '-c', 'user.name=Store', '-c', 'user.email=test@example.invalid', ...args], { cwd: root });
      if (result.exitCode) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    run('init', '-b', 'stable', 'remote');
    run('-C', 'remote', 'commit', '--allow-empty', '-m', 'installed');
    run('clone', '--no-local', 'remote', 'tracked');
    run('-C', 'tracked', 'remote', 'set-url', 'origin', 'https://example.invalid/tracked');
    run('init', 'local');
    run('init', 'broken');
    run('-C', 'broken', 'remote', 'add', 'origin', 'https://example.invalid/broken');
    const installed = run('-C', 'tracked', 'rev-parse', 'HEAD');
    await writeFile(join(root, 'git'), `#!/bin/sh
case "$*" in
  *' ls-remote '*|*' fetch '*) echo "$*" >> '${root}/calls'
    exec '${git}' -c protocol.https.allow=never -c 'url.file://${root}/remote.insteadOf=https://example.invalid/tracked' "$@" ;;
esac
exec '${git}' "$@"\n`, { mode: 0o755 });
    process.env.PATH = `${root}:${path}`;
    mock.module('chrona', () => ({
      ModelError: Error, readItems: async () => apps,
      on: (name: string, handler: typeof tool) => { if (name === 'tool') tool = handler; },
      chrona: { paths: { data: root, content: root, module: join(import.meta.dir, '..') }, self: {},
        call: async (target: string, args: { moduleId: string; hash: string }) => {
          if (target === 'modules.admit') return { admissionId: 'admission' };
          if (target === 'modules.source') return { ...args, repository: join(root, args.moduleId), sourceCommit: installed };
          throw new Error(target);
        } },
    }));
    await import('../index');
    const check = (name: string) => tool({ caller: { kind: 'owner' }, id: 'check-update', args: { name } });
    const [broken, local] = await Promise.all([check('broken'), check('local')]);
    expect(broken.result).toMatchObject({ update: 'check_failed', updateError: 'Git ls-remote failed' });
    expect(local.result).toMatchObject({ update: 'unchecked' });
    const calls = async () => (await Bun.file(join(root, 'calls')).text()).match(/ (ls-remote|fetch) /g);
    expect(await calls()).toEqual([' ls-remote ']);
    expect((await check('tracked')).result).toMatchObject({ update: 'current' });
    expect(await calls()).toEqual([' ls-remote ', ' ls-remote ']);
    run('-C', 'remote', 'commit', '--allow-empty', '-m', 'incoming');
    expect((await check('tracked')).result).toMatchObject({ update: 'available' });
    await writeFile(join(root, 'tracked', 'local.txt'), 'preserve');
    expect((await check('tracked')).result).toMatchObject({ update: 'modified' });
    expect(await calls()).toEqual([' ls-remote ', ' ls-remote ', ' ls-remote ', ' fetch ', ' ls-remote ']);
    const { cachedUpdate } = await import('../src/updates');
    const { customRelease } = await import('../src/github');
    expect(await cachedUpdate(customRelease(apps[0]!), apps[0]!)).toEqual(broken.result);
  } finally {
    process.env.PATH = path;
    mock.restore();
    await rm(root, { recursive: true, force: true });
  }
});
