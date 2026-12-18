import { expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

test('[STORE-015] [STORE-024] [STORE-026] isolate discovery failures and fetch only changed, uncached branch tips', async () => {
  const root = await mkdtemp(join(import.meta.dir, '.check-'));
  const git = Bun.which('git')!;
  const apps = ['broken', 'local', 'tracked'].map(name => ({ name, id: name, activeHash: 'active', status: 'active' }));
  const path = process.env.PATH;
  let blockers: string[] = [];
  const submitted: string[] = [];
  let outcome = 'failed';
  let fixed: Record<string, unknown> | undefined;
  let retryId: string | undefined;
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
      chrona: { paths: { data: root, content: root, module: join(import.meta.dir, '..') }, self: { moduleId: 'store', hash: 'self' },
        callStatus: async ({ key }: { key: string }) => submitted.includes(key) ? { status: outcome } : undefined,
        call: async (target: string, args: { moduleId: string; hash: string }, options?: { key: string }) => {
          if (target === 'modules.receipt') return fixed;
          if (target === 'modules.list') return { items: [] };
          if (target === 'modules.submit') {
            retryId = (args as unknown as { item: { retryReceiptId?: string } }).item.retryReceiptId;
            submitted.push(options!.key);
            throw new Error('lost response');
          }
          if (target === 'modules.compatibility') return { blockers, warnings: [], dependencyConflict: !!blockers.length };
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
    await writeFile(join(root, 'remote/module.json'), JSON.stringify({ manifestVersion: 1, name: 'tracked', version: '1.0.0', entry: 'index.ts', keepAlive: true }));
    run('-C', 'remote', 'add', 'module.json');
    run('-C', 'remote', 'commit', '-m', 'incoming');
    blockers = ['tracked requires web.pages ^2; actual: 1.0.0'];
    expect((await check('tracked')).result).toMatchObject({ update: 'unavailable', updateError: blockers[0] });
    blockers = [];
    const { cachedUpdate } = await import('../src/updates');
    const { customRelease } = await import('../src/github');
    expect(await cachedUpdate(customRelease(apps[2]!), apps[2]!)).toMatchObject({ update: 'available' });
    expect((await check('tracked')).result).toMatchObject({ update: 'available' });
    const update = (retryReceiptId?: string) => tool({ caller: { kind: 'owner' }, id: 'update', args: { retryReceiptId, name: 'tracked', moduleId: 'tracked',
      activeHash: 'active', commit: run('-C', 'remote', 'rev-parse', 'HEAD') } });
    await update();
    outcome = 'unknown';
    await update();
    await update();
    expect(submitted).toHaveLength(2);
    expect(new Set(submitted).size).toBe(2);
    const { db } = await import('../src/submissions');
    const commit = run('-C', 'remote', 'rev-parse', 'HEAD');
    const pending = { receiptId: 'old', requestKey: submitted[1], admissionId: 'admission', state: 'pending_approval', approvalId: 'approval',
      submitter: { moduleId: 'store', hash: 'previous' }, member: { name: 'tracked', moduleId: 'tracked', sourceCommit: commit, expectedActiveHash: 'active' } };
    db.query('UPDATE git_submissions SET submitterHash=?, receiptJson=? WHERE key=?').run('previous', JSON.stringify(pending), submitted[1]!);
    expect((await update()).result).toMatchObject({ item: { update: 'unconfirmed' } });
    fixed = { ...pending, state: 'rejected' };
    expect((await update()).result).toMatchObject({ item: { update: 'not_approved' } });
    await expect(update('old')).rejects.toThrow();
    fixed = { ...fixed, activationFailed: true };
    await expect(update('wrong')).rejects.toThrow();
    expect(submitted).toHaveLength(2);
    fixed = undefined;
    outcome = 'failed';
    await update('old');
    expect(retryId).toBe('old');
    await expect(update('old')).rejects.toThrow();
    expect(submitted).toHaveLength(3);
    outcome = 'unknown';
    await update();
    expect(retryId).toBe('old');
    await update();
    expect(submitted).toHaveLength(4);
    expect(new Set(submitted).size).toBe(4);
    await writeFile(join(root, 'tracked', 'local.txt'), 'preserve');
    expect((await check('tracked')).result).toMatchObject({ update: 'modified' });
    expect((await calls())?.filter(call => call === ' fetch ')).toHaveLength(1);
    expect(await cachedUpdate(customRelease(apps[0]!), apps[0]!)).toEqual(broken.result);
  } finally {
    process.env.PATH = path;
    mock.restore();
    await rm(root, { recursive: true, force: true });
  }
});
