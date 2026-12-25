import { Database } from 'bun:sqlite';
import { expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

test('[STORE-005] [STORE-027] [STORE-020] [STORE-029] [STORE-017] [STORE-028] [STORE-015] [STORE-024] [STORE-026] queue confirmed revisions, use configured packages exclusively and fetch only changed, uncached Git tips otherwise', async () => {
  const root = await mkdtemp(join(import.meta.dir, '.check-'));
  const git = Bun.which('git')!;
  const self = { moduleId: 'store', hash: 'self' };
  const apps = ['broken', 'local', 'tracked'].map(name => ({ name, id: name, activeHash: 'active', status: 'active' }));
  const path = process.env.PATH;
  const resources = process.env.CHRONA_MODULE_RESOURCES;
  let blockers: string[] = [];
  let catalogReads = 0;
  const removals: unknown[] = [];
  let candidateGit: unknown;
  const entry = { name: 'sample', version: '1.2.0', source: 'lab', sha256: 'a'.repeat(64),
    manifest: { name: 'sample', description: 'Sample archive', requires: { 'kernel.lifecycle': '^1', 'local.api': '^1' } } };
  let repository: (typeof entry & { installedVersion?: string })[] | undefined;
  let admission: { name: string; moduleId: string | null; expectedActiveHash: string | null };
  const archives: { name: string; dir: string; intent: { requireApproval?: true }; repository: unknown }[] = [];
  const submitted: string[] = [];
  let outcome = 'failed';
  let fixed: Record<string, unknown> | undefined;
  let retryId: string | undefined;
  let tool!: (event: unknown) => Promise<{ result: unknown }>;
  let timer!: typeof tool;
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
    mock.module('chrona/storage', () => ({ storage: { resource: (_name: string, kind: string) => kind === 'sqlite' ? () => new Database(':memory:') : root } }));
    mock.module('chrona', () => ({
      ModelError: Error, readItems: async () => apps,
      applicationCall: async (target: string, args: { repository: string; commit: string }) => {
        expect(target).toBe('author.build');
        expect(args.repository).toBe(join(root, 'tracked'));
        expect(args.commit).toBe(run('-C', 'remote', 'rev-parse', 'HEAD'));
        return { digest: 'b'.repeat(64), manifest: { name: 'tracked' } };
      },
      on: (name: string, handler: typeof tool) => { if (name === 'tool') tool = handler; if (name === 'timer') timer = handler; },
      chrona: { paths: { data: root, content: root, module: root }, self,
        callStatus: async ({ key }: { key: string }) => submitted.includes(key) ? { status: outcome } : undefined,
        call: async (target: string, args: { moduleId: string; hash: string }, options?: { key: string }) => {
          if (target === 'timers.set') return {};
          if (target === 'modules.receipt') return fixed;
          if (target === 'modules.remove') { removals.push({ args, options }); return { status: 'done' }; }
          if (target === 'modules.list') return { items: [] };
          if (target === 'modules.submit' && repository) {
            const { item } = args as unknown as { item: typeof archives[number] };
            archives.push(item);
            fixed = { receiptId: 'receipt', requestKey: options!.key, admissionId: 'admission', state: 'pending_approval', approvalId: 'review',
              submitter: { moduleId: 'store', hash: 'self' }, member: { ...admission, moduleId: 'sample-id', hash: admission.expectedActiveHash ? 'new' : 'baseline' } };
            return fixed;
          }
          if (target === 'modules.submit') {
            if (admission.name === 'tracked') expect(args).toMatchObject({ item: { runtime: { digest: 'b'.repeat(64) } } });
            retryId = (args as unknown as { item: { retryReceiptId?: string } }).item.retryReceiptId;
            submitted.push(options!.key);
            throw new Error('lost response');
          }
          if (target === 'modules.compatibility') {
            if ('repository' in args) {
              catalogReads++;
              return { blockers: [], warnings: [], ...(repository && { repository }) };
            }
            if (repository) {
              expect(args).toEqual({ manifest: entry.manifest });
              return { blockers, warnings: [] };
            }
            candidateGit = (args as { git?: unknown }).git;
            return { candidate: { name: 'tracked' }, blockers, warnings: [], dependencyConflict: !!blockers.length };
          }
          if (target === 'modules.admit') {
            admission = (args as unknown as { target: typeof admission }).target;
            return { admissionId: 'admission' };
          }
          if (target === 'modules.source') return { ...args, repository: join(root, args.moduleId), sourceCommit: installed };
          throw new Error(target);
        } },
    }));
    const catalog = await Bun.file(join(import.meta.dir, '../catalog.json')).json();
    await Bun.write(join(root, 'catalog.json'), JSON.stringify(catalog));
    await import('../index');
    process.env.CHRONA_MODULE_RESOURCES = root;
    await mkdir(join(root, 'files'));
    await writeFile(join(root, 'files', 'module.json'), JSON.stringify({ name: 'files' }));
    await writeFile(join(root, 'notify'), 'invalid package directory');
    const { result } = await tool({ caller: { kind: 'owner' }, id: 'catalog', args: { baseOnly: true } });
    expect(result).toMatchObject({ items: expect.arrayContaining([
      expect.objectContaining({ name: 'files', status: 'available' }),
      expect.objectContaining({ name: 'notify', status: 'unavailable' }),
      expect.objectContaining({ name: 'mind', status: 'unavailable' }),
    ]) });
    await rm(join(root, 'notify'));
    // A previously blocked selection must not swallow a new, explicitly confirmed revision.
    apps.push({ name: 'web', id: 'web', activeHash: 'active', status: 'active' });
    const selectFiles = () => tool({ caller: { kind: 'owner' }, id: 'install-selected',
      args: { items: [{ name: 'files', commit: catalog.applications.files.commit }] } });
    const filesOffer = async (baseOnly = true) => {
      const reply = await tool({ caller: { kind: 'owner' }, id: 'catalog', args: { baseOnly } });
      return (reply.result as { items: { name: string; queue?: string }[] }).items.find(item => item.name === 'files');
    };
    await selectFiles();
    apps.pop();
    await timer({ id: 'selected-installs' });
    apps.push({ name: 'web', id: 'web', activeHash: 'active', status: 'active' });
    await selectFiles();
    expect(await filesOffer()).toMatchObject({ queue: 'blocked' });
    catalog.applications.files.commit = 'f'.repeat(40);
    await Bun.write(join(root, 'catalog.json'), JSON.stringify(catalog));
    await selectFiles();
    expect(await filesOffer()).toMatchObject({ queue: 'queued' });
    outcome = 'unknown';
    await timer({ id: 'selected-installs' });
    expect(submitted).toHaveLength(1);
    const original = { requestKey: submitted[0], admissionId: 'admission', commit: catalog.applications.files.commit };
    catalog.applications.files.commit = 'e'.repeat(40);
    await Bun.write(join(root, 'catalog.json'), JSON.stringify(catalog));
    await selectFiles();
    expect((await filesOffer())?.queue).toBeUndefined();
    await timer({ id: 'selected-installs' });
    expect(submitted).toHaveLength(1);
    self.hash = 'upgraded';
    const manual = await tool({ caller: { kind: 'owner' }, id: 'install', args: { name: 'files', commit: catalog.applications.files.commit } });
    expect(manual.result).toMatchObject({ item: { status: 'unconfirmed', submission: original } });
    expect(submitted).toHaveLength(1);
    repository = [{ ...entry, name: 'files', manifest: { ...entry.manifest, name: 'files' } }];
    expect(await filesOffer(false)).toMatchObject({ status: 'unconfirmed', submission: original });
    repository = undefined;
    self.hash = 'self';
    submitted.length = 0;
    outcome = 'failed';
    apps.pop();
    delete process.env.CHRONA_MODULE_RESOURCES;
    const check = (name: string) => tool({ caller: { kind: 'owner' }, id: 'check-update', args: { name } });
    const [broken, local] = await Promise.all([check('broken'), check('local')]);
    expect(broken.result).toMatchObject({ update: 'check_failed', updateError: 'Git ls-remote failed' });
    expect(local.result).toMatchObject({ update: 'unchecked' });
    const calls = async () => (await Bun.file(join(root, 'calls')).text()).match(/ (ls-remote|fetch) /g);
    expect(await calls()).toEqual([' ls-remote ']);
    expect((await check('tracked')).result).toMatchObject({ update: 'current' });
    expect(await calls()).toEqual([' ls-remote ', ' ls-remote ']);
    await writeFile(join(root, 'remote/module.config.ts'), 'export const moduleConfig = { name: "tracked" };');
    run('-C', 'remote', 'add', 'module.config.ts');
    run('-C', 'remote', 'commit', '-m', 'incoming');
    blockers = ['tracked requires web.pages ^2; actual: 1.0.0'];
    expect((await check('tracked')).result).toMatchObject({ update: 'unavailable', updateError: blockers[0] });
    expect(candidateGit).toEqual({ moduleId: 'tracked', commit: run('-C', 'remote', 'rev-parse', 'HEAD') });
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

    const invoke = async (id: string, args = {}) => (await tool({ caller: { kind: 'owner' }, id, args })).result;
    const reads = catalogReads;
    const args = { moduleId: 'local' };
    expect(await invoke('catalog', { library: true, baseOnly: true })).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ name: 'local', removableModuleId: 'local' })]),
    });
    await expect(invoke('uninstall', args)).rejects.toThrow();
    const uninstall = { caller: { kind: 'owner' }, id: 'uninstall', args, call: { id: 'remove-local' } };
    expect(await tool(uninstall)).toEqual({ result: args });
    expect(removals).toEqual([{ args: { ...args, reason: expect.any(String) }, options: { key: 'store:uninstall:remove-local' } }]);
    expect(catalogReads).toBe(reads);
    const { saveCustomRelease } = await import('../src/github');
    saveCustomRelease(customRelease(apps[2]!));
    const gitCalls = await calls();
    repository = [];
    expect(await invoke('catalog')).toEqual({ items: [] });
    await expect(check('tracked')).rejects.toThrow();
    repository = [entry];
    const { items } = await invoke('catalog') as { items: { commit: string }[] };
    expect(items).toMatchObject([{ name: 'sample', status: 'available', source: 'lab', version: '1.2.0', sha256: entry.sha256, missing: [] }]);
    const selected = { name: entry.name, commit: items[0]!.commit };
    repository = [{ ...entry, source: 'another' }];
    await expect(invoke('install', selected)).rejects.toThrow();
    repository = [{ ...entry, sha256: 'b'.repeat(64) }];
    await expect(invoke('install', selected)).rejects.toThrow();
    repository = [entry];
    expect(await invoke('install', selected)).toMatchObject({ item: { status: 'pending_approval', approvalId: 'review' } });
    expect(admission!).toEqual({ name: entry.name, moduleId: null, expectedActiveHash: null });
    expect(await invoke('catalog')).toMatchObject({ items: [{ approvalId: 'review' }] });
    expect(archives[0]!.intent.requireApproval).toBeUndefined();
    fixed = { ...fixed, state: 'approved', approvalId: null };
    apps.push({ name: entry.name, id: 'sample-id', activeHash: 'baseline', status: 'active' });
    repository = [{ ...entry, installedVersion: entry.version }];
    expect(await invoke('check-update', { name: entry.name })).toMatchObject({ update: 'current' });
    const target = { ...selected, moduleId: 'sample-id', activeHash: 'baseline' };
    await expect(invoke('update', target)).rejects.toThrow();
    repository = [{ ...entry, installedVersion: '1.10.0' }];
    expect(await invoke('check-update', { name: entry.name })).toMatchObject({ update: 'ahead' });
    repository = [{ ...entry, installedVersion: '1.1.0' }];
    blockers = ['Incompatible package'];
    expect(await invoke('check-update', { name: entry.name })).toMatchObject({ update: 'unavailable', updateError: blockers[0] });
    blockers = [];
    expect(await invoke('check-update', { name: entry.name })).toMatchObject({ update: 'available', latestCommit: selected.commit });
    await expect(invoke('update', { ...target, activeHash: 'stale' })).rejects.toThrow();
    await expect(invoke('update', { ...target, commit: 'b'.repeat(64) })).rejects.toThrow();
    expect(await invoke('update', target)).toMatchObject({ item: { approvalId: 'review', submission: { state: 'pending_approval' } } });
    expect(admission!).toEqual({ name: entry.name, moduleId: 'sample-id', expectedActiveHash: 'baseline' });
    await invoke('update', target);
    expect(archives).toHaveLength(2);
    expect(archives[1]!.intent.requireApproval).toBe(true);
    for (const item of archives) {
      expect(item.repository).toEqual({ source: 'lab', sha256: entry.sha256 });
      expect(item).not.toHaveProperty('commit');
      expect(item.dir).toMatch(/^git-[a-f0-9]{64}$/);
    }
    expect(await calls()).toEqual(gitCalls);
  } finally {
    process.env.PATH = path;
    if (resources === undefined) delete process.env.CHRONA_MODULE_RESOURCES;
    else process.env.CHRONA_MODULE_RESOURCES = resources;
    mock.restore();
    await rm(root, { recursive: true, force: true });
  }
});
