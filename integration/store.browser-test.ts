import { Database } from 'bun:sqlite';
import { chmod, cp, mkdir, readFile, rename, rm, symlink } from 'node:fs/promises';
import { randomBytes, createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { expect, test, viewports } from '../../chrona-module-web/browser-test.fixture';
import { createInitialInstallationInstance } from '../../chrona-module-web/integration/initial-installation.fixture';
import { moduleInstallResultSchema } from '../../Chrona/packages/contracts/src/steward/module-lifecycle';
import { moduleMaterialDigest, moduleMaterialRecord, snapshotModuleMaterial } from '../../Chrona/packages/kernel/src/modules/module-artifacts';
import { buildModule as buildAntigravity } from '../../chrona-module-antigravity/build';
import { buildModule as buildCodex } from '../../chrona-module-codex/build';

import storeMeta from '../meta.json';

const workspace = resolve(import.meta.dir, '../..');

type StoreInstance = Awaited<ReturnType<typeof createInitialInstallationInstance>>;
type StorePage = Parameters<Parameters<typeof test>[2]>[0]['page'];
const storeRoot = resolve(workspace, 'chrona-module-store');
const githubToken = 'synthetic-store-github';
const githubAuthorization = `Authorization: Basic ${Buffer.from(`x-access-token:${githubToken}`).toString('base64')}`;

function gitAt(directory: string, ...args: string[]) {
  const result = Bun.spawnSync(['git', '-c', 'user.name=Store test', '-c', 'user.email=store@example.invalid', ...args], { cwd: directory });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().trim();
}

async function initialize(instance: StoreInstance) {
  const empty = instance.start();
  await expect.poll(async () => { try { return (await instance.get('/ready')).status; } catch { return 0; } }).toBe(200);
  expect((await empty.stop()).code).toBe(0);
}

async function install(instance: StoreInstance, name: string, update = false) {
  const args = ['install', name, ...(update ? ['--update'] : [])];
  let receipt = moduleInstallResultSchema.parse(await instance.admin(...args));
  if (receipt.status === 'pending_approval') {
    await instance.admin('approve', receipt.approvalId!);
    receipt = moduleInstallResultSchema.parse(await instance.admin(...args, '--request-key', receipt.requestKey));
  }
  expect(receipt.status, JSON.stringify(receipt)).toBe('installed');
  return receipt.moduleId!;
}

async function startBrowser(instance: StoreInstance, web: string, page: StorePage) {
  const webData = join(instance.dataDir, 'platform/data', web);
  const token = randomBytes(32).toString('base64url');
  await Bun.write(join(webData, 'web-host.json'), JSON.stringify({ publicUrl: instance.origin, requireSetupLink: true }));
  await Bun.write(join(webData, 'web-setup.json'), JSON.stringify({ digest: createHash('sha256').update(token).digest('hex'), expiresAt: Date.now() + 60_000 }));

  const server = instance.start();
  await expect.poll(async () => { try { return (await instance.get('/api/web/auth/status')).status; } catch { return 0; } }).toBe(200);
  await page.goto(`${instance.origin}/#setup=${token}`);
  await page.getByLabel('New password', { exact: true }).fill('synthetic-store-password');
  await page.getByLabel('Confirm new password', { exact: true }).fill('synthetic-store-password');
  await page.getByRole('button', { name: 'Set password and sign in' }).click();
  await expect.poll(async () => (await page.request.get(`${instance.origin}/api/web/auth/status`)).json()).toMatchObject({ authenticated: true });
  return server;
}

test('[STORE-020] recover a failed first install after Store pauses and upgrades', async ({ page }) => {
  test.setTimeout(90_000);
  const instance = await createInitialInstallationInstance('chrona-store-retry-', 1);
  try {
    const source = join(instance.root, 'files-source');
    const files = join(workspace, 'chrona-module-files');
    const material = await Bun.file(join(files, 'chrona-material.json')).json();
    for (const path of ['chrona-material.json', ...material.source, ...material.artifacts.map((a: { path: string }) => a.path)]) {
      await mkdir(join(source, path, '..'), { recursive: true });
      await cp(join(files, path), join(source, path));
    }
    gitAt(source, 'init', '--template=', '--initial-branch=main');
    gitAt(source, 'add', '--force', '.');
    gitAt(source, 'commit', '-m', 'Pinned Files');
    const commit = gitAt(source, 'rev-parse', 'HEAD');
    await symlink(join(files, 'node_modules'), join(source, 'node_modules'), 'dir');
    await instance.prepareReleases({ store: storeRoot }, undefined, undefined, { files: source });
    const internal = join(instance.root, 'external/store');
    const catalog = await Bun.file(join(internal, 'catalog.json')).json();
    const entry = { ...catalog.applications.files, commit, unavailable: undefined, unavailableEn: undefined };
    await Bun.write(join(internal, 'catalog.json'), JSON.stringify({ schema: 1, applications: { files: entry } }));
    const git = join(instance.root, 'bin/git');
    await Bun.write(git, `#!/bin/sh
exec "${Bun.which('git')}" -c protocol.https.allow=never -c "url.file://${source}.insteadOf=${entry.repository}" "$@"
`);
    await chmod(git, 0o700);
    await initialize(instance);
    const web = await install(instance, 'web');
    const store = await install(instance, 'store');
    const server = await startBrowser(instance, web, page);
    const url = instance.origin + '/apps?tab=store/main';
    const api = instance.origin + '/api/web';
    const post = (path: string, data = {}) => page.request.post(api + path, { data });
    const approve = (id: string) => post('/approvals/' + id + '/resolve', { decision: 'approve' });
    using db = new Database(join(instance.dataDir, 'chrona.db'), { readonly: true });
    const receipts = () => db.query<{ id: string; state: string; approvalId: string }, []>(
      'SELECT id, state, approvalId FROM CandidateReceipt ORDER BY rowid').all();
    const active = (name: string) => db.query<{ activeHash: string | null }, [string]>('SELECT activeHash FROM Module WHERE name=?').get(name)?.activeHash;
    const previous = active('store');
    await page.goto(url);
    await page.getByRole('button', { name: 'Install Files', exact: true }).click();
    await expect.poll(() => receipts()[0]?.state, { timeout: 20_000 }).toBe('pending_approval');
    const first = receipts()[0]!;
    expect((await post('/modules/' + store + '/disable')).ok()).toBe(true);
    await approve(first.approvalId);
    await expect.poll(() => receipts()[0]?.state, { timeout: 15_000 }).toBe('rejected');
    expect(db.query('SELECT status FROM Approval WHERE id=?').get(first.approvalId)).toEqual({ status: 'approved' });
    expect(active('files')).toBeNull();
    await page.goto('about:blank');
    await server.stop();
    using cache = new Database(join(instance.dataDir, 'platform/data', store, 'official-material.sqlite'));
    const cached = () => cache.query<{ receiptJson: string }, []>('SELECT receiptJson FROM git_submissions ORDER BY rowid LIMIT 1').get()!.receiptJson;
    const original = cached();
    expect(JSON.parse(original).receiptId).toBe(first.id);
    // Simulate a temporarily unreadable reference. Never resolve the old key as the new Store.
    cache.query("UPDATE git_submissions SET receiptJson=json_set(receiptJson, '$.receiptId', 'missing')").run();
    const next = join(instance.root, 'next-store');
    await cp(internal, next, { recursive: true });
    await Bun.write(join(next, 'catalog.json'), JSON.stringify({ schema: 1, applications: { files: entry } }, null, 2));
    await instance.refreshRelease('store', next);
    await instance.admin('enable', 'store');
    expect(await install(instance, 'store', true)).toBe(store);
    expect(active('store')).not.toBe(previous);
    const upgraded = instance.start();
    const ready = () => expect.poll(async () => (await instance.get('/api/web/auth/status').catch(() => undefined))?.status).toBe(200);
    await ready();
    await page.goto(url);
    const retry = page.getByRole('button', { name: 'Retry installation of Files' });
    const verify = page.getByRole('button', { name: 'Verify status' });
    await expect(verify).toBeVisible();
    await expect(retry).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Review approval' })).toHaveCount(0);
    // The reply may have been lost altogether. The admission and request key still identify it.
    cache.query('UPDATE git_submissions SET receiptJson=NULL').run();
    await verify.click();
    await expect(retry).toBeVisible();
    expect(JSON.parse(cached())).toMatchObject({ receiptId: first.id, state: 'rejected' });
    await page.getByRole('region', { name: 'Files', exact: true }).getByRole('button', { name: 'Details' }).click();
    await expect(page.getByRole('dialog')).toContainText('Kernel admin authority required');
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    expect(receipts()).toEqual([{ ...first, state: 'rejected' }]);
    await retry.click();
    await expect.poll(() => receipts()[1]?.state, { timeout: 20_000 }).toBe('pending_approval');
    const second = receipts()[1]!;
    expect(second.approvalId).not.toBe(first.approvalId);
    const revision = (await (await page.request.get(api + '/pages/store/main')).json()).revision;
    const stale = await post('/call', { target: 'store.install', args: { name: 'files', commit, retryReceiptId: first.id },
      page: { module: 'store', id: 'main', revision } });
    expect(stale.ok()).toBe(false);
    expect(receipts()).toHaveLength(2);
    expect(active('files')).toBeNull();
    expect((await approve(second.approvalId)).ok()).toBe(true);
    await page.reload();
    await expect(page.getByRole('region', { name: 'Files', exact: true }).getByText('Installed', { exact: true })).toBeVisible();
    expect(active('files')).toBeTruthy();
    await page.goto('about:blank');
    await upgraded.stop();
    instance.start();
    await ready();
    const filesPage = await (await page.request.get(api + '/pages/files/main')).json();
    expect(filesPage.hash).toBe(active('files'));
    const listing = await post('/call', { target: 'files.list', args: {}, page: { module: 'files', id: 'main', revision: filesPage.revision } });
    expect(await listing.json()).toMatchObject({ dir: '', entries: [] });
    expect(receipts()).toEqual([{ ...first, state: 'rejected' }, { ...second, state: 'approved' }]);
  } finally { await instance.dispose(); }
});

async function pointStoreToGitHub(internal: string, origin: string) {
  const githubModule = join(internal, 'src/github.ts');
  await Bun.write(githubModule, (await Bun.file(githubModule).text()).replace('https://api.github.com', origin));
}

test('[STORE-006] [STORE-007] [DEVICE-005] [DEVICE-006] migrates the official Device Access release and follows the next fast-forward', async ({ page }, info) => {
  const evidence = process.env.CHRONA_TEST_DEVICE_ACCESS_RELEASE;
  test.skip(!evidence || process.platform !== 'linux' || process.arch !== 'x64', 'Requires the isolated Device Access release evidence');
  test.setTimeout(150_000);
  const fixture = resolve(evidence!);
  const old = 'e685e8fd5c6833d8f112a0c72e501b3db9f15e35';
  const rewritten = '34561a33d2aedf0d95663a8e16c494df951a58e4';
  const github = 'https://github.com/chrona-core/chrona-module-device-access';
  const device = join(fixture, 'device-release');
  const asset = join(device, 'dist/chrona-tsnet-linux-x64');
  const replacement = join(fixture, 'device-access-history/after-clone');
  const instance = await createInitialInstallationInstance('chrona-device-migrate-', 1);
  let server: ReturnType<typeof instance.start> | undefined;
  try {
    const clean = join(instance.root, 'official');
    gitAt(instance.root, 'clone', '--no-local', replacement, clean);
    expect(gitAt(clean, 'rev-parse', 'HEAD')).toBe(rewritten);
    const descriptor = await Bun.file(join(device, 'chrona-material.json')).json();
    for (const path of ['chrona-material.json', 'dist/page.js', ...descriptor.source]) {
      await mkdir(join(clean, path, '..'), { recursive: true });
      await cp(join(device, path), join(clean, path));
    }
    gitAt(clean, 'add', '.');
    gitAt(clean, 'commit', '-m', 'Device Access release', '-m', await Bun.file(join(device, 'CHANGELOG.md')).text());
    const corrupt = gitAt(clean, 'rev-parse', 'HEAD');
    gitAt(clean, 'commit', '--allow-empty', '-m', 'Device Access verified release');
    const migrated = gitAt(clean, 'rev-parse', 'HEAD');
    const git = Bun.which('git')!;
    await instance.prepareReleases({ store: join(fixture, 'store'), web: join(fixture, 'web') });
    // Start from the pre-migration catalog even when testing a newer Store build.
    const catalogPath = join(instance.root, 'external/store/catalog.json');
    const initialCatalog = await Bun.file(catalogPath).json();
    initialCatalog.applications['device-access'].commit = old;
    delete initialCatalog.applications['device-access'].historyMigration;
    await Bun.write(catalogPath, JSON.stringify(initialCatalog));
    const bin = join(instance.root, 'bin');
    const oldRepo = join(fixture, 'device-access-history/before-clone');
    const useNew = join(instance.root, 'use-new');
    await Bun.write(join(bin, 'git'), `#!/bin/sh
source=${JSON.stringify(oldRepo)}
if [ -f ${JSON.stringify(useNew)} ]; then source=${JSON.stringify(clean)}; fi
case " $* " in
  *" fetch "*|*" ls-remote "*) exec ${JSON.stringify(git)} -c protocol.https.allow=never -c "url.file://$source.insteadOf=${github}" "$@" ;;
  *) exec ${JSON.stringify(git)} -c protocol.https.allow=never "$@" ;;
esac
`);
    await chmod(join(bin, 'git'), 0o700);
    const preload = join(instance.root, 'npm-helper.ts');
    await Bun.write(preload, `
// Emit the actual error before Bun's source frame fills the host log limit.
process.on('uncaughtException', error => { console.error(error.message); process.exit(1); });
const commit = process.env.CHRONA_BUILD_SOURCE_COMMIT;
if (Bun.which('go')) throw Error('Go should be absent during Device Access installation');
await Bun.write('node_modules/@chrona-org/tsnet-linux-x64/chrona-tsnet',
  commit === ${JSON.stringify(corrupt)} ? 'wrong bytes' : Bun.file(${JSON.stringify(asset)}));
`);
    const bun = join(bin, 'bun');
    const deps = await Bun.file(bun).text();
    await Bun.write(bun, `#!/bin/sh
case "$1" in
  install-release.ts) exec ${JSON.stringify(process.execPath)} --preload ${JSON.stringify(preload)} "$@" ;;
  install)
    if [ -f install-release.ts ] || grep -q '"name"[[:space:]]*:[[:space:]]*"device-access"' module.json 2>/dev/null; then
      mkdir -p node_modules/@types
      ln -s ${JSON.stringify(join(device, 'node_modules/@types/react'))} node_modules/@types/react
      exit $?
    fi ;;
esac
${deps.split('\n').slice(1).join('\n')}`);
    await chmod(bun, 0o700);
    await initialize(instance);
    const web = await install(instance, 'web');
    const store = await install(instance, 'store');
    server = await startBrowser(instance, web, page);
    const call = async (target: string, args: object = {}, context?: { module: string; id: string; revision: string }) =>
      page.request.post(`${instance.origin}/api/web/call`, { data: { target, args, ...(context ? { page: context } : {}) } });
    const request = async (target: string, args: object = {}, context?: { module: string; id: string; revision: string }) => {
      const response = await call(target, args, context);
      expect(response.ok(), await response.text()).toBe(true);
      return response.json();
    };
    const name = 'device-access';
    const appPage = async (module: string) => (await page.request.get(`${instance.origin}/api/web/pages/${module}/main`)).json();
    const storePage = async () => ({ module: 'store', id: 'main', revision: (await appPage('store')).revision });
    const approval = async (moduleId?: string) => {
      let id: string | undefined;
      await expect.poll(async () => {
        const approvals = await (await page.request.get(`${instance.origin}/api/web/approvals`)).json();
        id = approvals.find((row: { moduleId?: string }) => !moduleId || row.moduleId === moduleId)?.id;
        return id;
      }, { timeout: 25_000 }).toBeTruthy();
      const reply = await page.request.post(`${instance.origin}/api/web/approvals/${id}/resolve`, { data: { decision: 'approve' } });
      expect(reply.ok(), await reply.text()).toBe(true);
    };
    await request('store.install', { name, commit: old }, await storePage());
    await approval();
    await expect.poll(async () => (await appPage(name)).moduleId, { timeout: 25_000 }).toBeTruthy();
    const original = await appPage(name);
    const moduleId = original.moduleId as string;
    const repository = join(instance.dataDir, 'platform/repos', moduleId);
    const nodeState = join(instance.dataDir, 'platform/data', moduleId, 'tsnet');
    await mkdir(nodeState, { recursive: true });
    await Bun.write(join(nodeState, 'dns-name'), 'fixture-device.fixture-tailnet.ts.net');
    await Bun.write(join(nodeState, 'tailscaled.state'), 'synthetic persistent device identity');
    const check = async () => request('store.check-update', { name }, await storePage());
    const update = async (commit: string, activeHash: string) => call('store.update', { name, commit, moduleId, activeHash }, await storePage());
    await Bun.write(useNew, 'new');
    expect((await check()).update).toBe('modified');
    expect((await update(migrated, original.hash)).ok()).toBe(false);

    const changePin = async (commit: string) => {
      const previous = await server!.stop();
      expect(previous.code).toBe(0);
      server = undefined;
      const local = join(instance.root, 'external/store/catalog.json');
      const catalog = await Bun.file(local).json();
      Object.assign(catalog.applications[name], { commit, historyMigration: { from: old, to: rewritten } });
      await Bun.write(local, JSON.stringify(catalog));
      expect(await install(instance, 'store', true)).toBe(store);
      server = instance.start();
      await expect.poll(async () => { try { return (await instance.get('/ready')).status; } catch { return 0; } }).toBe(200);
      await expect.poll(async () => (await appPage('store')).revision).toBeTruthy();
      const active = await appPage('store');
      const material = await Bun.file(join(instance.dataDir, 'platform/store', active.hash, 'catalog.json')).json();
      expect(material.applications[name]).toMatchObject({ commit, historyMigration: { from: old, to: rewritten } });
      return previous;
    };
    await changePin(corrupt);
    await Bun.write(join(repository, 'local-note.txt'), 'local change');
    expect((await check()).update).toBe('modified');
    expect((await update(corrupt, original.hash)).ok()).toBe(false);
    await rm(join(repository, 'local-note.txt'));
    gitAt(repository, 'switch', '--quiet', '-c', 'owner-work');
    gitAt(repository, 'commit', '--allow-empty', '-m', 'Local work');
    expect((await check()).update).toBe('modified');
    gitAt(repository, 'switch', '--quiet', 'main');
    gitAt(repository, 'remote', 'set-url', 'upstream', 'https://github.com/fixture/other-device-access');
    expect((await check()).update).toBe('modified');
    gitAt(repository, 'remote', 'set-url', 'upstream', github);
    expect(gitAt(repository, 'status', '--porcelain')).toBe('');
    expect(await check()).toMatchObject({ update: 'available', latestCommit: corrupt, workspace: { upstreamConfigured: true, sourceCommit: old } });
    const declined = await update(corrupt, original.hash);
    expect(declined.ok(), await declined.text()).toBe(true);
    const catalogState = async () => (await request('store.catalog', {}, await storePage())).items.find((row: { name: string }) => row.name === name);
    await expect.poll(async () => (await catalogState()).submission?.state, { timeout: 25_000 }).toBe('rejected');
    expect((await appPage(name)).hash).toBe(original.hash);
    expect(gitAt(repository, 'rev-parse', 'HEAD')).toBe(old);
    expect(await Bun.file(join(nodeState, 'tailscaled.state')).text()).toBe('synthetic persistent device identity');

    const rejected = await changePin(migrated);
    expect(rejected.stderr).toContain('Device Access npm helper SHA-256 mismatch');
    expect(await check()).toMatchObject({ update: 'available', latestCommit: migrated });
    await page.goto(`${instance.origin}/p/store/main`);
    await page.getByRole('button', { name: 'Update Device Access', exact: true }).click();
    const review = page.getByRole('alertdialog', { name: 'Update Device Access?' });
    await expect(review.getByText(/in-memory mode selection/)).toBeVisible();
    await review.getByRole('button', { name: 'Request update' }).click();
    await approval(moduleId);
    await expect.poll(async () => {
      const { hash } = await appPage(name);
      return Boolean(hash && hash !== original.hash);
    }).toBe(true);
    const first = await appPage(name);
    expect(first.moduleId).toBe(moduleId);
    expect(gitAt(repository, 'rev-parse', 'HEAD')).toBe(old);
    expect(await Bun.file(join(nodeState, 'dns-name')).text()).toBe('fixture-device.fixture-tailnet.ts.net');
    expect(await Bun.file(join(nodeState, 'tailscaled.state')).text()).toBe('synthetic persistent device identity');
    expect(await check()).toMatchObject({ update: 'current', latestCommit: migrated, workspace: { sourceCommit: migrated } });
    gitAt(clean, 'commit', '--allow-empty', '-m', 'Next ordinary Device Access release');
    const next = gitAt(clean, 'rev-parse', 'HEAD');
    expect(await check()).toMatchObject({ update: 'available', latestCommit: next });
    const submitted = await update(next, first.hash);
    expect(submitted.ok(), await submitted.text()).toBe(true);
    await approval(moduleId);
    await expect.poll(async () => {
      const { hash } = await appPage(name);
      return Boolean(hash && hash !== first.hash);
    }).toBe(true);
    expect(await check()).toMatchObject({ update: 'current', latestCommit: next, workspace: { sourceCommit: next } });
    expect(gitAt(repository, 'rev-parse', 'HEAD')).toBe(old);

    const status = async () => request('device-access.status', {}, { module: name, id: 'main', revision: (await appPage(name)).revision });
    expect(await status()).toMatchObject({ mode: 'funnel', cloudflareConfigured: false });
    await page.goto(`${instance.origin}/p/device-access/main`);
    await page.getByRole('button', { name: /Cloudflare Tunnel/ }).click();
    await expect.poll(async () => (await status()).mode).toBe('cloudflare');
    for (const language of ['zh-CN', 'en']) {
      for (const theme of ['dark', 'light']) {
        await page.evaluate(({ language, theme }) => {
          localStorage.setItem('chrona.web.language', language);
          localStorage.setItem('chrona.theme', theme);
        }, { language, theme });
        for (const viewport of viewports) {
          await page.setViewportSize(viewport);
          await page.reload();
          await expect(page.locator('html')).toHaveAttribute('lang', language);
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          await expect(page.getByRole('button', { name: language === 'zh-CN' ? '开启 Cloudflare Access' : 'Enable Cloudflare Access' })).toBeVisible();
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
        }
      }
    }
    await page.setViewportSize(viewports[0]);
    const port = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const accessPort = String(port.port);
    port.stop(true);
    const input = { hostname: 'fixture-cloudflare.localhost', team: 'fixture-team.cloudflareaccess.com', audience: 'a'.repeat(64), port: accessPort };
    await page.getByLabel('Public hostname').fill(input.hostname);
    await page.getByLabel('Access team domain').fill(input.team);
    await page.getByLabel('Access application AUD').fill(input.audience);
    await page.getByLabel('Loopback port').fill(input.port);
    const credential = join(instance.dataDir, 'secrets/device_access.json');
    const held = `${credential}.fixture`;
    await rename(credential, held);
    await mkdir(credential);
    await page.getByRole('button', { name: 'Enable Cloudflare Access' }).click();
    await expect(page.getByText('Could not save Device Access settings. Try again.', { exact: false })).toBeVisible();
    expect(await Bun.file(held).json()).toEqual({ mode: 'cloudflare' });
    await rm(credential, { recursive: true });
    await rename(held, credential);
    await page.getByRole('button', { name: 'Enable Cloudflare Access' }).click();
    const listener = `http://127.0.0.1:${accessPort}`;
    await expect.poll(async () => { try { return (await fetch(listener)).status; } catch { return 0; } }).toBe(403);
    const { hostname, ...fields } = input;
    expect(await Bun.file(credential).json()).toEqual({ ...fields, origin: `https://${hostname}`, mode: 'cloudflare' });
    const stop = await server!.stop();
    expect(stop.code).toBe(0);
    server = instance.start();
    await expect.poll(async () => { try { return (await instance.get('/ready')).status; } catch { return 0; } }).toBe(200);
    await page.goto(`${instance.origin}/p/device-access/main`);
    expect(await status()).toMatchObject({ mode: 'cloudflare', cloudflareConfigured: true });
    await page.getByRole('button', { name: 'Enable Cloudflare Access' }).click();
    await expect.poll(async () => { try { return (await fetch(listener)).status; } catch { return 0; } }).toBe(403);
    const view = await status();
    const devicePage = { module: name, id: 'main', revision: (await appPage(name)).revision };
    await request('device-access.configure', { action: 'disable' }, devicePage);
    await expect.poll(async () => (await status()).active ?? false).toBe(false);
    await chmod(credential, 0o644);
    await page.reload();
    await expect(page.getByText(/Could not read the saved Device Access configuration/)).toBeVisible();
    await chmod(credential, 0o600);
    await page.getByRole('button', { name: 'Check again' }).click();
    await page.getByRole('button', { name: /Tailscale Funnel/ }).click();
    await expect.poll(async () => (await status()).mode).toBe('funnel');
    await page.getByRole('button', { name: /Cloudflare Tunnel/ }).click();
    await expect.poll(async () => (await status()).mode).toBe('cloudflare');
    expect((await status()).cloudflareConfigured).toBe(true);
    const exported = await request('store.export', { name, moduleId, activeHash: (await appPage(name)).hash }, await storePage());
    const database = join(instance.dataDir, 'chrona.db');
    const material = await Bun.file(join(exported.path, 'chrona-material.json')).json() as {
      source: string[]; artifacts: { path: string }[];
    };
    const checkedFiles = [database, `${database}-wal`, ...['chrona-material.json', ...material.source,
      ...material.artifacts.map(({ path }) => path)].map(path => join(exported.path, path))];
    const values = [input.hostname, input.team, input.audience];
    for (const path of checkedFiles) {
      if (path === `${database}-wal` && !await Bun.file(path).exists()) continue;
      const bytes = await readFile(path);
      for (const value of values) expect(bytes.includes(value), path).toBe(false);
    }
    const afterRestart = await server!.stop();
    server = undefined;
    expect(afterRestart.code).toBe(0);
    for (const value of values) {
      expect(JSON.stringify(view)).not.toContain(value);
      expect(stop.stdout + stop.stderr + afterRestart.stdout + afterRestart.stderr).not.toContain(value);
    }
  } catch (error) {
    if (server) {
      const stopped = await server.stop();
      await info.attach('migration-server.log', { body: stopped.stderr, contentType: 'text/plain' });
    }
    throw error;
  } finally { await instance.dispose(); }
});

test('[STORE-026] [JOURNEY-018] [JOURNEY-019] [WEB-041] [WEB-062] [WEB-063] [STORE-001] [STORE-002] [STORE-004] [STORE-005] [STORE-006] [STORE-007] [STORE-008] [STORE-009] [STORE-010] [STORE-011] [STORE-012] [STORE-013] [STORE-014] [STORE-015] [STORE-016] [STORE-018] [STORE-019] [WEB-065] [CODEX-006] [AGY-006] installs, removes, checks and updates official apps through Web approval', async ({ page }, info) => {
  test.skip(process.platform !== 'linux' || process.arch !== 'x64', 'The full release targets Linux x64');
  test.setTimeout(360_000);
  const instance = await createInitialInstallationInstance('chrona-store-', 1);
  let github: ReturnType<typeof Bun.serve> | undefined;
  try {
    const source = join(instance.root, 'git-source');
    await mkdir(source);
    const files = join(workspace, 'chrona-module-files');
    const material = await Bun.file(join(files, 'chrona-material.json')).json();
    for (const path of ['chrona-material.json', ...material.source, ...material.artifacts.map((artifact: { path: string }) => artifact.path)]) {
      await mkdir(join(source, path, '..'), { recursive: true });
      await cp(join(files, path), join(source, path));
    }
    function gitAt(directory: string, ...args: string[]) {
      const result = Bun.spawnSync(['git', '-c', 'user.name=Store test', '-c', 'user.email=store@example.invalid', ...args], { cwd: directory });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return result.stdout.toString().trim();
    }
    const git = (...args: string[]) => gitAt(source, ...args);
    git('init', '--template=', '--initial-branch=main');
    git('add', '--force', '.');
    git('commit', '-m', 'Pinned Files fixture');
    const commit = git('rev-parse', 'HEAD');
    await symlink(join(files, 'node_modules'), join(source, 'node_modules'), 'dir');
    const local = join(instance.root, 'local-app');
    await mkdir(local);
    await Bun.write(join(local, 'module.json'), JSON.stringify({ manifestVersion: 1, version: "0.1.0", name: 'local-app', entry: 'index.ts', keepAlive: true }));
    await Bun.write(join(local, 'index.ts'), 'import { on } from "chrona";\non("tool", async () => ({ result: {} }));\n');
    await Bun.write(join(local, 'chrona-material.json'), JSON.stringify({ schema: 1, source: ['module.json', 'index.ts'], artifacts: [],
      build: { commands: [], toolchain: 'Bun', target: 'bun' } }));
    const providers = await Promise.all(Object.entries({ codex: buildCodex, antigravity: buildAntigravity }).map(async ([name, build]) => {
      const directory = join(instance.root, `${name}-git-source`);
      const material = await build(directory);
      expect(material.build.commands).toEqual(['bun run build --release']);
      gitAt(directory, 'init', '--template=', '--initial-branch=main');
      gitAt(directory, 'add', '.');
      gitAt(directory, 'commit', '-m', `Release ${name} fixture`);
      const commit = gitAt(directory, 'rev-parse', 'HEAD');
      const repository = `https://github.com/chrona-core/chrona-module-${name}`;
      const { schema, ...display } = await Bun.file(join(directory, 'meta.json')).json();
      await symlink(join(workspace, `chrona-module-${name}`, 'node_modules'), join(directory, 'node_modules'), 'dir');
      return { name, repository, directory, commit, display, artifacts: material.artifacts };
    }));
    await instance.prepareReleases({ store: storeRoot, author: resolve(workspace, 'chrona-module-author'), 'local-app': local }, undefined, undefined,
      { files: source, ...Object.fromEntries(providers.map(({ name, directory }) => [name, directory])) });
    const internal = join(instance.root, 'external/store');
    const catalog = await Bun.file(join(internal, 'catalog.json')).json();
    Object.assign(catalog.applications.files, { commit, unavailable: undefined, unavailableEn: undefined });
    for (const { name, display, repository, commit } of providers) {
      catalog.applications[name] = { ...display, repository, requires: [], commit, ...(name === 'codex' ? { private: true } : {}) };
    }
    catalog.applications['missing-commit'] = { ...catalog.applications.files, title: 'Missing commit', commit: '0'.repeat(40) };
    catalog.applications['unavailable-fixture'] = { ...catalog.applications.files, title: 'Unavailable fixture',
      unavailable: 'Fixture release is unavailable.', unavailableEn: 'Fixture release is unavailable.' };
    await Bun.write(join(internal, 'catalog.json'), JSON.stringify(catalog));
    const storeSource = join(instance.root, 'store-git-source');
    const webSource = join(instance.root, 'web-git-source');
    await cp(join(instance.root, 'external/web'), webSource, { recursive: true });
    // An installed Web version with no matching official commit must remain unverified.
    const webManifest = join(webSource, 'module.json');
    await Bun.write(webManifest, JSON.stringify({ ...await Bun.file(webManifest).json(), description: 'Different official Web fixture' }));
    const customSource = join(instance.root, 'custom-git-source');
    const customUrl = 'https://github.com/fixture/chrona-module-custom-app';
    await mkdir(customSource);
    await Bun.write(join(customSource, 'module.json'), JSON.stringify({ manifestVersion: 1, version: "0.1.0", name: 'custom-app', entry: 'index.ts', keepAlive: true, admin: true }));
    await Bun.write(join(customSource, 'index.ts'), 'import { on } from "chrona";\non("tool", async () => ({ result: {} }));\n');
    await Bun.write(join(customSource, 'chrona-material.json'), JSON.stringify({ schema: 1, source: ['module.json', 'index.ts'], artifacts: [],
      build: { commands: [], toolchain: 'Bun', target: 'bun' } }));
    gitAt(customSource, 'init', '--template=', '--initial-branch=fixture');
    gitAt(customSource, 'add', '.');
    gitAt(customSource, 'commit', '-m', 'Custom app approved fixture');
    const customCommit = gitAt(customSource, 'rev-parse', 'HEAD');
    const published = join(instance.root, 'published-git-source');
    const publishedName = 'chrona-module-local-app';
    const publishedUrl = `https://github.com/fixture/${publishedName}`;
    const githubToken = 'synthetic-store-github';
    const githubAuthorization = `Authorization: Basic ${Buffer.from(`x-access-token:${githubToken}`).toString('base64')}`;
    let publicationRequests = 0;
    github = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === '/repos/fixture/chrona-module-custom-app') return Response.json({ private: false });
      if (request.headers.get('authorization') !== `Bearer ${githubToken}`) return new Response(null, { status: 401 });
      if (pathname === `/repos/fixture/${publishedName}`) return Response.json({ private: true });
      if (pathname !== '/user/repos' || request.method !== 'POST') return new Response(null, { status: 404 });
      publicationRequests++;
      const body = await request.json();
      if (body.name !== publishedName || body.private !== true) return new Response(null, { status: 422 });
      gitAt(instance.root, 'init', '--bare', '--template=', '--initial-branch=main', published);
      return Response.json({ html_url: publishedUrl }, { status: 201 });
    } });
    const githubModule = join(internal, 'src/github.ts');
    await Bun.write(githubModule, (await Bun.file(githubModule).text()).replace('https://api.github.com', github.url.origin));
    await cp(internal, storeSource, { recursive: true });
    for (const directory of [storeSource, webSource]) {
      gitAt(directory, 'init', '--template=', '--initial-branch=main');
      gitAt(directory, 'add', '--force', '.');
      gitAt(directory, 'commit', '-m', 'Official initial fixture');
    }
    const gitPath = Bun.which('git')!;
    const privateRepository = providers.find(provider => provider.name === 'codex')!.repository;
    const fixtureToken = 'synthetic-store-github-read';
    const fixtureAuthorization = `Authorization: Basic ${Buffer.from(`x-access-token:${fixtureToken}`).toString('base64')}`;
    const providerRemotes = providers.map(({ directory, repository }) => `-c "url.file://${directory}.insteadOf=${repository}"`).join(' ');
    await Bun.write(join(instance.root, 'bin/git'), `#!/bin/sh
case " $* " in
  *" fetch "*" ${privateRepository} "*|*" ls-remote "*" ${privateRepository} "*)
    [ "$CHRONA_STORE_AUTHORIZATION" = '${fixtureAuthorization}' ] || exit 71
    case " $* " in
      *" --config-env=http.${privateRepository}.extraHeader=CHRONA_STORE_AUTHORIZATION "*) ;;
      *) exit 72 ;;
    esac ;;
  *" remote add -t main origin ${publishedUrl} "*) [ -z "$CHRONA_STORE_AUTHORIZATION" ] || exit 73 ;;
  *" ${publishedUrl} "*) [ "$CHRONA_STORE_AUTHORIZATION" = '${githubAuthorization}' ] || exit 73 ;;
  *" ${customUrl} "*) [ -z "$CHRONA_STORE_AUTHORIZATION" ] || [ "$CHRONA_STORE_AUTHORIZATION" = '${githubAuthorization}' ] || exit 74 ;;
  *) [ -z "$CHRONA_STORE_AUTHORIZATION" ] || exit 75 ;;
esac
exec "${gitPath}" ${providerRemotes} -c "url.file://${published}.insteadOf=${publishedUrl}" -c "url.file://${customSource}.insteadOf=${customUrl}" -c "url.file://${source}.insteadOf=https://github.com/chrona-core/chrona-module-files" -c "url.file://${storeSource}.insteadOf=https://github.com/chrona-core/chrona-module-store" -c "url.file://${webSource}.insteadOf=https://github.com/chrona-core/chrona-module-web" "$@"
`);
    await Bun.spawn(['chmod', '+x', join(instance.root, 'bin/git')]).exited;
    const empty = instance.start();
    await expect.poll(async () => { try { return (await instance.get('/ready')).status; } catch { return 0; } }).toBe(200);
    expect((await empty.stop()).code).toBe(0);
    const install = async (name: string, target = instance) => {
      let receipt = moduleInstallResultSchema.parse(await target.admin('install', name));
      if (receipt.status === 'pending_approval') {
        await target.admin('approve', receipt.approvalId!);
        receipt = moduleInstallResultSchema.parse(await target.admin('install', name, '--request-key', receipt.requestKey));
      }
      expect(receipt.status, JSON.stringify(receipt)).toBe('installed');
      return receipt.moduleId!;
    };
    const web = await install('web');
    const store = await install('store');
    await install('author');
    await install('local-app');
    const oldCatalog = join(instance.dataDir, 'platform/data', store, 'catalog.json');
    await Bun.write(oldCatalog, JSON.stringify({ schema: 1, targets: {} }));
    const webData = join(instance.dataDir, 'platform/data', web);
    const token = randomBytes(32).toString('base64url');
    await Bun.write(join(webData, 'web-host.json'), JSON.stringify({ publicUrl: instance.origin, requireSetupLink: true }));
    await Bun.write(join(webData, 'web-setup.json'), JSON.stringify({ digest: createHash('sha256').update(token).digest('hex'), expiresAt: Date.now() + 60_000 }));

    let server = instance.start();
    await expect.poll(async () => { try { return (await instance.get('/api/web/auth/status')).status; } catch { return 0; } }).toBe(200);
    await page.goto(`${instance.origin}/#setup=${token}`);
    await page.getByLabel('New password', { exact: true }).fill('synthetic-store-password');
    await page.getByLabel('Confirm new password', { exact: true }).fill('synthetic-store-password');
    await page.getByRole('button', { name: 'Set password and sign in' }).click();
    await expect.poll(async () => (await page.request.get(`${instance.origin}/api/web/auth/status`)).json()).toMatchObject({ authenticated: true });
    const appsUrl = `${instance.origin}/apps`;
    const storeTabUrl = `${appsUrl}?tab=store/main`;
    const standaloneUrl = `${instance.origin}/p/store/main`;
    const storeCard = page.locator('main a[href="/p/store/main"]');
    const storeTab = page.getByRole('tab', { name: storeMeta.title, exact: true });
    const myAppsTab = page.getByRole('tab', { name: 'My apps', exact: true });
    const goToStore = () => page.goto(storeTabUrl);
    await page.goto(appsUrl);
    await expect(myAppsTab).toHaveAttribute('aria-selected', 'true');
    await expect(storeCard).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Explore apps', exact: true })).toHaveCount(0);
    const pages = await (await page.request.get(`${instance.origin}/api/web/pages`)).json();
    expect(pages.find((entry: { module: string; id: string }) => entry.module === 'store' && entry.id === 'main')).toMatchObject({
      title: storeMeta.title, icon: storeMeta.icon, match: { slot: 'apps.tab' }, revision: expect.any(String),
      localizations: { 'zh-CN': { title: storeMeta.titleZh, description: storeMeta.description } },
    });
    const catalogReply = page.waitForResponse(response => response.url().endsWith('/api/web/call') && response.request().postDataJSON().target === 'store.catalog');
    await storeTab.click();
    await expect(page).toHaveURL(storeTabUrl);
    const reply = await catalogReply;
    expect(reply.ok(), await reply.text()).toBe(true);
    await expect(storeTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('tabpanel', { name: storeMeta.title })).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Apps');
    const card = (title: string) => page.getByRole('region', { name: title, exact: true });
    await expect(page.getByRole('tabpanel', { name: storeMeta.title }).locator('.chrona-page-grid > section')).toHaveCount(Object.keys(catalog.applications).length);
    await page.goBack();
    await expect(page).toHaveURL(appsUrl);
    await expect(myAppsTab).toHaveAttribute('aria-selected', 'true');
    await page.goForward();
    await expect(page).toHaveURL(storeTabUrl);
    await page.reload();
    await expect(storeTab).toHaveAttribute('aria-selected', 'true');
    await expect(card('Direct').getByRole('button', { name: 'Install Direct' })).toBeVisible();
    await expect(card('Antigravity').getByRole('button', { name: 'Install Antigravity' })).toBeEnabled();
    await expect(card('Codex').getByText('Unavailable for installation')).toBeVisible();
    await card('Codex').getByRole('button', { name: 'Details' }).click();
    const privateDetails = page.getByRole('dialog', { name: 'Codex' });
    await expect(privateDetails.getByText(/Configure a read-only credential/)).toBeVisible();
    await privateDetails.getByRole('button', { name: 'Close', exact: true }).click();
    await page.locator('.shell-page-settings').click();
    const credential = page.getByRole('dialog');
    await page.getByRole('dialog').getByLabel('Private catalog read-only token').fill(fixtureToken);
    const provision = page.waitForResponse(response => response.url().endsWith('/api/web/secrets/store_github_read') && response.request().method() === 'POST');
    await credential.getByRole('button', { name: 'Save', exact: true }).click();
    expect((await provision).ok()).toBe(true);
    await page.reload();
    for (const title of ['Codex', 'Antigravity']) {
      const row = card(title);
      await row.getByRole('button', { name: `Install ${title}` }).click();
      await row.getByRole('link', { name: 'Review approval' }).click({ timeout: 25_000 });
      await page.getByRole('button', { name: 'Approve', exact: true }).click();
      await goToStore();
      await expect(row.getByText('Installed', { exact: true })).toBeVisible({ timeout: 15_000 });
      const provider = providers.find(item => item.name === title.toLowerCase())!;
      const db = new Database(join(instance.dataDir, 'chrona.db'), { readonly: true });
      try {
        const version = db.query<{ activeHash: string; report: string }, [string]>(`SELECT m.activeHash, v.report
          FROM Module m JOIN ModuleVersion v ON v.moduleId = m.id AND v.hash = m.activeHash WHERE m.name = ?`).get(provider.name)!;
        const { git } = JSON.parse(version.report);
        expect(git).toMatchObject({ commit: provider.commit, runtimeDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
        const material = await snapshotModuleMaterial(join(instance.dataDir, 'platform'), `store/${version.activeHash}`, { verifyTree: true });
        const record = moduleMaterialRecord(material)!;
        expect(record.build.commands).toEqual(['bun run build --release']);
        expect(record.artifacts).toEqual(provider.artifacts);
        expect(moduleMaterialDigest(material)).toBe(git.runtimeDigest);
      } finally { db.close(); }
    }
    await page.getByRole('button', { name: 'Install from Git URL', exact: true }).click();
    const gitDialog = page.getByRole('dialog', { name: 'Install from Git URL' });
    await gitDialog.getByRole('textbox', { name: 'GitHub repository URL' }).fill(customUrl);
    await gitDialog.getByRole('button', { name: 'Preview commit' }).click();
    await expect(gitDialog.getByText(customCommit, { exact: false })).toBeVisible();
    const customInstall = page.waitForResponse(response => response.url().endsWith('/api/web/call') && response.request().postDataJSON().target === 'store.install-github');
    await gitDialog.getByRole('button', { name: 'Request installation' }).click();
    expect(['checking', 'pending_approval']).toContain((await (await customInstall).json()).item?.status);
    await gitDialog.getByRole('link', { name: 'Review approval' }).click({ timeout: 25_000 });
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await page.goto(appsUrl);
    const library = page.getByRole('tabpanel', { name: 'My apps' });
    const localCard = library.getByRole('region', { name: 'local-app' });
    await expect(library.getByRole('region', { name: 'custom-app' })).toBeVisible();
    await library.getByRole('button', { name: 'Check updates', exact: true }).click();
    await expect(localCard.getByText('Local only')).toBeVisible({ timeout: 30_000 });
    const customCard = library.getByRole('region', { name: 'custom-app' });
    await expect(customCard.getByText('GitHub · Public')).toBeVisible();
    await Bun.write(join(customSource, 'index.ts'), 'import { on } from "chrona";\non("tool", async () => ({ result: { updated: true } }));\n');
    gitAt(customSource, 'add', 'index.ts');
    gitAt(customSource, 'commit', '-m', 'Update custom application');
    await library.getByRole('button', { name: 'Check updates', exact: true }).click();
    await customCard.getByRole('button', { name: 'Update custom-app', exact: true }).click({ timeout: 30_000 });
    const customReview = page.getByRole('alertdialog', { name: 'Update custom-app?' });
    await expect(customReview.getByText('Update custom application')).toBeVisible();
    await customReview.getByRole('button', { name: 'Request update' }).click();
    await customCard.getByRole('link', { name: 'Review approval' }).click({ timeout: 25_000 });
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await page.goto(appsUrl);
    await expect(customCard.getByText('Up to date')).toBeVisible();
    const auth = await page.request.post(`${instance.origin}/api/web/secrets/store_github`, { data: { value: { pat: githubToken } } });
    expect(auth.ok()).toBe(true);
    const updatedCustomCommit = gitAt(customSource, 'rev-parse', 'HEAD');
    await customCard.getByRole('button', { name: 'More actions for custom-app' }).click();
    const customWorkspace = page.waitForResponse(response => response.url().endsWith('/api/web/call') && response.request().postDataJSON().target === 'store.workspace');
    await page.getByRole('menuitem', { name: 'Open Git workspace' }).click();
    gitAt((await (await customWorkspace).json()).repository, 'checkout', '--detach', updatedCustomCommit);
    await page.getByRole('dialog', { name: 'custom-app' }).getByRole('button', { name: 'Close', exact: true }).click();
    gitAt(customSource, 'config', 'receive.denyCurrentBranch', 'ignore');
    gitAt(customSource, 'update-ref', 'refs/heads/fixture', customCommit);
    await library.getByRole('button', { name: 'Check updates', exact: true }).click();
    await customCard.getByRole('button', { name: 'Push to GitHub' }).click({ timeout: 30_000 });
    const pushDialog = page.getByRole('dialog', { name: 'Push to GitHub' });
    await expect(pushDialog.getByText(`${customCommit} → ${updatedCustomCommit}`, { exact: false })).toBeVisible();
    await pushDialog.getByRole('button', { name: 'Push to GitHub' }).click();
    await expect(pushDialog.getByRole('link', { name: 'Open GitHub repository' })).toHaveAttribute('href', customUrl);
    expect(gitAt(customSource, 'rev-parse', 'refs/heads/fixture')).toBe(updatedCustomCommit);
    await pushDialog.getByRole('button', { name: 'Cancel' }).click();
    await localCard.getByRole('button', { name: 'Publish to GitHub' }).click();
    const publishDialog = page.getByRole('dialog', { name: 'Publish to GitHub' });
    await expect(publishDialog.getByText('index.ts', { exact: false })).toBeVisible();
    await publishDialog.getByRole('button', { name: 'Create private repository and publish' }).click();
    await expect(publishDialog.getByRole('link', { name: 'Open GitHub repository' })).toHaveAttribute('href', publishedUrl, { timeout: 20_000 });
    expect(publicationRequests).toBe(1);
    expect(gitAt(published, 'show', 'refs/heads/main:module.json')).toContain('local-app');
    await goToStore();
    await expect(card(catalog.applications.files.title).locator('svg.lucide-folder-open')).toBeVisible();
    const unavailable = card('Unavailable fixture');
    await expect(unavailable.getByText('Unavailable for installation')).toBeVisible();
    await unavailable.getByRole('button', { name: 'Details', exact: true }).click();
    const unavailableDetails = page.getByRole('dialog', { name: 'Unavailable fixture' });
    await expect(unavailableDetails.getByText('Fixture release is unavailable.')).toBeVisible();
    await unavailableDetails.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('button', { name: 'Install Missing commit' }).click();
    await expect(page.getByRole('alert')).toContainText('Git fetch failed');
    expect(await (await page.request.get(`${instance.origin}/api/web/approvals`)).json()).toEqual([]);
    await page.getByRole('button', { name: 'Install Files' }).click();
    try {
      await expect(page.getByRole('link', { name: 'Review approval' }).or(card('Files').getByText('Installation declined or failed'))).toBeVisible({ timeout: 25_000 });
      if (await card('Files').getByText('Installation declined or failed').isVisible()) {
        await card('Files').getByRole('button', { name: 'Details' }).click();
        throw new Error(await page.getByRole('dialog').innerText());
      }
      await page.getByRole('link', { name: 'Review approval' }).click();
    } catch (error) {
      const { stderr } = await server.stop();
      throw new Error(stderr.split('\n').filter(line => line.includes('module-build') || line.includes('module-git-build')).join('\n'), { cause: error });
    }
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    await expect(page.getByText(/内核权限：/)).toBeVisible();
    const decision = page.waitForResponse(response => /\/api\/web\/approvals\/[^/]+\/resolve$/.test(response.url()));
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    expect(await (await decision).json()).toMatchObject({ status: 'approved' });
    await goToStore();
    await expect(card('Files').getByText('Installed', { exact: true })).toBeVisible();
    await expect.poll(async () => (await page.request.get(`${instance.origin}/api/web/pages/files/main`)).status()).toBe(200);
    const filesRegistration = await (await page.request.get(`${instance.origin}/api/web/pages/files/main`)).json();
    expect(['folder', 'folder-open']).toContain(filesRegistration.icon);
    expect(instance.lock()).toMatchObject({ state: 'live', pid: server.pid });

    await page.evaluate(({ moduleId, title }) => localStorage.setItem('chrona.web.pinned-apps', JSON.stringify([{ moduleId, pageId: 'main', title }])), {
      moduleId: store, title: storeMeta.title,
    });
    await page.goto(appsUrl);
    const pinnedStore = page.locator('.shell-pinned').getByRole('link', { name: storeMeta.title });
    await expect(pinnedStore.locator('svg.lucide-store')).toBeVisible();
    await expect(pinnedStore).toHaveAttribute('href', '/p/store/main');
    await pinnedStore.click();
    await expect(page).toHaveURL(standaloneUrl);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(storeMeta.title);
    await expect(page.getByRole('button', { name: 'Check updates', exact: true })).toBeVisible();

    for (const language of ['en', 'zh-CN']) {
      for (const theme of ['light', 'dark']) {
        await page.evaluate(({ language, theme }) => {
          localStorage.setItem('chrona.web.language', language);
          localStorage.setItem('chrona.theme', theme);
        }, { language, theme });
        for (const viewport of viewports) {
          await page.setViewportSize(viewport);
          await page.goto(appsUrl);
          await expect(page.locator('html')).toHaveAttribute('lang', language);
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          const zh = language === 'zh-CN';
          const tab = page.getByRole('tab', { name: zh ? storeMeta.titleZh : storeMeta.title, exact: true });
          const filesCard = page.locator('section.store-card a[href="/p/files/main"]');
          const filesTitle = filesRegistration.localizations?.[language]?.title ?? filesRegistration.title;
          await expect(filesCard).toBeVisible();
          await expect(card(filesTitle).locator(`svg.lucide-${filesRegistration.icon}`)).toBeVisible();
          await expect(storeCard).toHaveCount(0);
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
          if (viewport.width === 390 && zh && theme === 'dark') {
            await page.screenshot({ path: info.outputPath('apps-390-dark-zh.png') });
          }
          await tab.click();
          await expect(tab).toHaveAttribute('aria-selected', 'true');
          await expect(page.getByRole('heading', { level: 1 })).toHaveText(zh ? '应用' : 'Apps');
          await expect(page.getByRole('button', { name: zh ? '检查更新' : 'Check updates', exact: true })).toBeVisible();
          const panel = page.getByRole('tabpanel', { name: zh ? storeMeta.titleZh : storeMeta.title });
          await expect(panel.getByRole('searchbox', { name: zh ? '搜索应用' : 'Search apps' })).toBeVisible();
          const cards = panel.locator('.chrona-page-grid > section');
          await expect(cards).toHaveCount(Object.keys(catalog.applications).length + 1);
          const [first, second] = await cards.evaluateAll(elements => elements.slice(0, 2).map(element => element.getBoundingClientRect().toJSON()));
          if (viewport.width === 390) {
            expect(second.x).toBe(first.x);
            expect(second.y).toBeGreaterThan(first.y);
          } else {
            expect(second.y).toBe(first.y);
            expect(second.x).toBeGreaterThan(first.x);
          }
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
          if ((theme === 'dark' && language === 'zh-CN') || (theme === 'light' && language === 'en')) {
            await page.screenshot({ path: info.outputPath(`store-${viewport.width}-${theme}-${language}.png`) });
          }
        }
      }
    }
    await page.evaluate(() => localStorage.setItem('chrona.web.language', 'en'));
    await goToStore();
    const uninstall = async () => {
      await card('Files').getByRole('button', { name: 'More actions for Files' }).click();
      await page.getByRole('menuitem', { name: 'Uninstall', exact: true }).click();
    };
    await uninstall();
    const confirmation = page.getByRole('alertdialog', { name: 'Uninstall Files?' });
    const cancel = confirmation.getByRole('button', { name: 'Cancel', exact: true });
    await expect(cancel).toBeFocused();
    await cancel.click();
    await expect(confirmation).toBeHidden();
    expect(await (await page.request.get(`${instance.origin}/api/web/approvals`)).json()).toEqual([]);
    await uninstall();
    const uninstallReply = page.waitForResponse(response => response.url().endsWith('/api/web/call') && response.request().postDataJSON().target === 'store.uninstall');
    await confirmation.getByRole('button', { name: 'Request uninstall' }).click();
    const { approvalId: removalId } = await (await uninstallReply).json();
    expect(typeof removalId).toBe('string');
    const review = page.getByRole('link', { name: 'Review approval' });
    const reviewRemoval = review.and(page.locator(`a[href="/?approval=${encodeURIComponent(removalId)}"]`));
    await expect(reviewRemoval).toBeVisible();
    expect((await page.request.get(`${instance.origin}/api/web/pages/files/main`)).status()).toBe(200);
    await reviewRemoval.click();
    await page.getByRole('button', { name: 'Confirm deletion', exact: true }).click();
    await expect.poll(async () => (await page.request.get(`${instance.origin}/api/web/pages/files/main`)).status(), { timeout: 20_000 }).toBe(404);
    await goToStore();
    await page.getByRole('button', { name: 'Install Files', exact: true }).click();
    await review.click();
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect.poll(async () => (await page.request.get(`${instance.origin}/api/web/pages/files/main`)).status()).toBe(200);
    await goToStore();
    const check = page.getByRole('button', { name: 'Check updates' });
    const filesRow = card('Files');
    const storeRow = card('App Store');
    const webRow = card('Web');
    const filesDetails = page.getByRole('dialog', { name: 'Files' });
    // Preinstalled Store has only release material. The official branch has already advanced.
    const storeReadme = join(storeSource, 'README.md');
    await Bun.write(storeReadme, `${await Bun.file(storeReadme).text()}\nOfficial update fixture.\n`);
    gitAt(storeSource, 'add', 'README.md');
    gitAt(storeSource, 'commit', '-m', 'Official Store update', '-m', 'Refresh the Store catalog documentation.');
    await check.click();
    await expect(filesRow.getByText('Up to date', { exact: true })).toBeVisible({ timeout: 45_000 });
    await expect(card('Antigravity').getByText('Up to date', { exact: true })).toBeVisible({ timeout: 45_000 });
    await expect(storeRow.getByRole('button', { name: 'Update App Store', exact: true })).toBeVisible();
    await expect(webRow.getByText('No matching official release', { exact: true })).toBeVisible();
    await expect(webRow.getByRole('button', { name: 'Update Web' })).toHaveCount(0);
    // Publishing the matching material lets a preinstalled app acquire provenance after a failed check.
    await cp(join(instance.root, 'external/web/module.json'), webManifest);
    gitAt(webSource, 'add', 'module.json');
    gitAt(webSource, 'commit', '-m', 'Publish the exact installed Web material');
    const webCommit = gitAt(webSource, 'rev-parse', 'HEAD');
    const webCheck = page.waitForResponse(response => response.url().endsWith('/api/web/call') &&
      response.request().postDataJSON().target === 'store.check-update' && response.request().postDataJSON().args.name === 'web');
    await check.click();
    expect(await (await webCheck).json()).toMatchObject({ latestCommit: webCommit, workspace: { origin: 'store', sourceCommit: webCommit } });
    // The Web result can arrive before the other installed apps finish checking.
    await expect(check).toBeEnabled({ timeout: 45_000 });
    // New commits are resolved independently of the catalog pins, including Store's own pin.
    const updatedManifest = join(source, 'module.json');
    await Bun.write(updatedManifest, JSON.stringify({ ...await Bun.file(updatedManifest).json(), admin: true }));
    const updatedSource = join(source, 'index.ts');
    await Bun.write(updatedSource, `${await Bun.file(updatedSource).text()}\n// Official update fixture.\n`);
    git('add', 'module.json', 'index.ts');
    git('commit', '-m', 'Update Files capabilities', '-m', 'Enable the new application configuration.');
    git('commit', '--allow-empty', '-m', 'Document what changed');
    await check.click();
    await expect(filesRow.getByRole('button', { name: 'Update Files', exact: true })).toBeVisible({ timeout: 45_000 });
    await expect(storeRow.getByRole('button', { name: 'Update App Store', exact: true })).toBeVisible();
    await filesRow.getByRole('button', { name: 'Details', exact: true }).click();
    await filesDetails.getByRole('button', { name: 'Compare changes' }).click();
    await expect(filesDetails.getByText('module.json · Changed')).toBeVisible();
    await expect(filesDetails.getByRole('figure', { name: /^index\.ts / })).toContainText('// Official update fixture.');
    const exportedResponse = page.waitForResponse(response => response.url().endsWith('/api/web/call') && response.request().postDataJSON().target === 'store.export');
    await filesDetails.getByRole('button', { name: 'Export installed version' }).click();
    const exportResult = await (await exportedResponse).json();
    expect(await Bun.file(join(exportResult.path, 'module.json')).json()).toEqual(await Bun.file(join(files, 'module.json')).json());
    await expect(filesDetails.getByText('Exported to the Chrona host')).toBeVisible();
    await filesDetails.getByRole('button', { name: 'Close', exact: true }).click();
    const updateFiles = filesRow.getByRole('button', { name: 'Update Files', exact: true });
    const filesReview = page.getByRole('alertdialog', { name: 'Update Files?' });
    let failedNotes = false;
    await page.route('**/api/web/call', route => {
      if (!failedNotes && route.request().postDataJSON()?.target === 'store.update-notes') {
        failedNotes = true;
        return route.fulfill({ status: 500, json: { code: 'unavailable', message: 'Fixture could not load update notes' } });
      }
      return route.continue();
    });
    await updateFiles.click();
    await expect(filesReview.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
    const notes = filesReview.getByRole('region', { name: 'Update notes' });
    await expect(notes.getByText('Could not load commit messages.', { exact: true })).toBeVisible();
    await notes.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(notes.getByText('Document what changed', { exact: true })).toBeVisible();
    await page.unroute('**/api/web/call');
    await expect(notes.getByText('Update Files capabilities', { exact: true })).toBeVisible();
    await expect(notes.getByText('Enable the new application configuration.', { exact: true })).toBeVisible();
    await expect(notes.getByText('Pinned Files fixture', { exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: info.outputPath('store-update-notes-390.png') });
    await page.keyboard.press('Escape');
    await expect(filesReview).toBeHidden();
    await expect(updateFiles).toBeFocused();
    expect(await (await page.request.get(`${instance.origin}/api/web/approvals`)).json()).toEqual([]);
    await updateFiles.click();
    await filesReview.getByRole('button', { name: 'Request update' }).click();
    await filesRow.getByRole('link', { name: 'Review approval' }).click({ timeout: 25_000 });
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await goToStore();
    await expect(filesRow.getByText('Up to date', { exact: true })).toBeVisible();
    const filesPageUrl = `${instance.origin}/api/web/pages/files/main`;
    let verifiedFiles: { hash: string; moduleId: string } | undefined;
    await expect.poll(async () => {
      const response = await page.request.get(filesPageUrl);
      verifiedFiles = response.ok() ? await response.json() : undefined;
      return verifiedFiles?.hash;
    }).toMatch(/^[a-f0-9]{64}$/);
    const oldStoreHash = (await (await page.request.get(`${instance.origin}/api/web/pages/store/main`)).json()).hash;
    // Recreate the durable state after saving an update request, before the SDK dispatch.
    expect((await server.stop()).code).toBe(0);
    const kernel = new Database(join(instance.dataDir, 'chrona.db'), { readonly: true });
    const { id: admissionId } = kernel.query<{ id: string }, [string, string, string]>(`SELECT id FROM CandidateAdmission
      WHERE submitterModuleId = ? AND submitterHash = ? AND json_extract(targets, '$[0].moduleId') = ?
      AND NOT EXISTS (SELECT 1 FROM CandidateReceipt WHERE admissionId = CandidateAdmission.id) ORDER BY createdAt DESC LIMIT 1`)
      .get(store, oldStoreHash, store)!;
    kernel.close();
    const storeCommit = gitAt(storeSource, 'rev-parse', 'HEAD');
    const storeUrl = catalog.applications.store.repository;
    const updateKey = `store:${createHash('sha256').update(JSON.stringify([oldStoreHash, 'git-update', 'store', storeUrl, storeCommit, store, oldStoreHash])).digest('hex')}`;
    const storeDbPath = join(instance.dataDir, 'platform', 'data', store, 'official-material.sqlite');
    const beforeDispatch = new Database(storeDbPath);
    beforeDispatch.query(`INSERT INTO git_submissions (key, submitterHash, name, url, branch, commitId, moduleId, baseline, admissionId)
      VALUES (?, ?, 'store', ?, 'main', ?, ?, ?, ?)`).run(updateKey, oldStoreHash, storeUrl, storeCommit, store, oldStoreHash, admissionId);
    beforeDispatch.close();
    server = instance.start();
    await expect.poll(async () => { try { return (await instance.get('/ready')).status; } catch { return 0; } }).toBe(200);
    await goToStore();
    await storeRow.getByRole('button', { name: 'Update App Store', exact: true }).click();
    const storeReview = page.getByRole('alertdialog', { name: 'Update App Store?' });
    await expect(storeReview.getByText('Refresh the Store catalog documentation.')).toBeVisible();
    await storeReview.getByRole('button', { name: 'Request update' }).click();
    await storeRow.getByRole('link', { name: 'Review approval' }).click({ timeout: 25_000 });
    const readStoreReceipt = () => {
      const db = new Database(storeDbPath, { readonly: true });
      try { return db.query<{ receiptJson: string }, [string]>('SELECT receiptJson FROM git_submissions WHERE key = ?').get(updateKey)!.receiptJson; }
      finally { db.close(); }
    };
    const pendingJson = readStoreReceipt();
    const pendingReceipt = JSON.parse(pendingJson);
    expect(pendingReceipt).toMatchObject({ state: 'pending_approval', requestKey: updateKey, admissionId,
      submitter: { hash: oldStoreHash }, member: { sourceCommit: storeCommit } });
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    try {
      await expect.poll(async () => {
        const response = await page.request.get(`${instance.origin}/api/web/pages/store/main`);
        return response.ok() && (await response.json()).hash === pendingReceipt.member.hash;
      }, { timeout: 25_000 }).toBe(true);
    } catch (error) {
      const { stderr } = await server.stop();
      throw new Error(stderr.split('\n').filter(line => line.includes('module-build') || line.includes('module-git-build')).join('\n'), { cause: error });
    }
    // A real admission with a different request key makes the kernel reject this lookup.
    const statusDb = new Database(storeDbPath);
    statusDb.query(`INSERT INTO git_submissions (key, submitterHash, name, url, branch, commitId, moduleId, baseline, admissionId)
      VALUES ('receipt-lookup-failure', ?, 'files', ?, 'main', ?, ?, ?, ?)`)
      .run(pendingReceipt.member.hash, catalog.applications.files.repository, commit, verifiedFiles!.moduleId, verifiedFiles!.hash, admissionId);
    try {
      for (const url of [appsUrl, storeTabUrl]) {
        const { promise, resolve: releaseStatus } = Promise.withResolvers<void>();
        const isStatusCall = (request: { postDataJSON(): { target?: string; args?: { baseOnly?: boolean } } }) => {
          const { target, args } = request.postDataJSON();
          return target === 'store.catalog' && !args?.baseOnly;
        };
        const callUrl = `${instance.origin}/api/web/call`;
        await page.route(callUrl, async route => {
          if (isStatusCall(route.request())) await promise;
          await route.continue();
        });
        try {
          await page.goto(url);
          await expect(filesRow).toBeVisible();
          const openFiles = filesRow.getByRole('button', { name: 'Open', exact: true });
          if (url === appsUrl) await expect(openFiles).toBeEnabled();
          await expect(storeRow.getByText('Updated', { exact: true })).toHaveCount(0);
          const statusReply = page.waitForResponse(response => response.url() === callUrl && isStatusCall(response.request()));
          releaseStatus();
          const statusResponse = await statusReply;
          expect(statusResponse.ok(), await statusResponse.text()).toBe(true);
          await expect(storeRow.getByText('Updated', { exact: true })).toBeVisible({ timeout: 15_000 });
          await expect(filesRow.getByText('Status needs verification', { exact: true })).toBeVisible();
          if (url === appsUrl) await expect(openFiles).toBeEnabled();
          await expect(storeRow.getByRole('link', { name: 'Review approval' })).toHaveCount(0);
        } finally {
          releaseStatus();
          await page.unrouteAll({ behavior: 'wait' });
        }
      }
      expect(JSON.parse(readStoreReceipt())).toMatchObject({ receiptId: pendingReceipt.receiptId, state: 'approved' });
    } finally {
      statusDb.query("DELETE FROM git_submissions WHERE key = 'receipt-lookup-failure'").run();
      statusDb.close();
    }
    await goToStore();
    // Local Git work must survive checking and attempting an official update.
    await filesRow.getByRole('button', { name: 'Details', exact: true }).click();
    const workspaceReply = page.waitForResponse(response => response.url().endsWith('/api/web/call') && response.request().postDataJSON().target === 'store.workspace');
    await filesDetails.getByRole('button', { name: 'Open Git workspace' }).click();
    const { repository } = await (await workspaceReply).json();
    expect(typeof repository).toBe('string');
    const manifestPath = join(repository, 'module.json');
    const manifest = await Bun.file(manifestPath).json();
    const localManifest = { ...manifest, description: 'Locally modified Files' };
    await Bun.write(manifestPath, JSON.stringify(localManifest));
    await Bun.write(updatedManifest, JSON.stringify({ ...await Bun.file(updatedManifest).json(), description: 'Another official version' }));
    git('add', 'module.json');
    git('commit', '-m', 'Newer official update');
    await goToStore();
    await check.click();
    const modified = filesRow.getByText('Official update · Local changes', { exact: true });
    await expect(modified).toBeVisible({ timeout: 45_000 });
    await expect(updateFiles).toHaveCount(0);
    gitAt(repository, 'add', 'module.json');
    gitAt(repository, 'commit', '-m', 'Preserve local customization');
    const checkedDivergence = page.waitForResponse(response => {
      if (!response.url().endsWith('/api/web/call')) return false;
      const { target, args } = response.request().postDataJSON();
      return target === 'store.check-update' && args.name === 'files';
    });
    await check.click();
    expect((await checkedDivergence).ok()).toBe(true);
    await expect(check).toBeEnabled({ timeout: 45_000 });
    await expect(modified).toBeVisible();
    await expect(updateFiles).toHaveCount(0);
    await filesRow.getByRole('button', { name: 'Details', exact: true }).click();
    await filesDetails.getByRole('button', { name: 'Compare changes' }).click();
    await expect(filesDetails.getByText('module.json · Changed')).toBeVisible();
    await filesDetails.getByRole('button', { name: 'Export installed version' }).click();
    await expect(filesDetails.getByText('Exported to the Chrona host')).toBeVisible();
    const currentPage = await (await page.request.get(`${instance.origin}/api/web/pages/store/main`)).json();
    const kernelAfterUpdate = new Database(join(instance.dataDir, 'chrona.db'), { readonly: true });
    const filesId = kernelAfterUpdate.query<{ id: string }, []>("SELECT id FROM Module WHERE name = 'files'").get()!.id;
    kernelAfterUpdate.close();
    const response = await page.request.post(`${instance.origin}/api/web/call`, { data: {
      target: 'store.update', page: { module: 'store', id: 'main', revision: currentPage.revision },
      args: { name: 'files', moduleId: filesId, activeHash: verifiedFiles!.hash, commit: git('rev-parse', 'HEAD') },
    } });
    expect(response.ok(), await response.text()).toBe(false);
    expect((await (await page.request.get(filesPageUrl)).json()).hash).toBe(verifiedFiles!.hash);
    expect(await Bun.file(manifestPath).json()).toEqual(localManifest);
    expect(await (await page.request.get(`${instance.origin}/api/web/approvals`)).json()).toEqual([]);

    // Deploy a later version through Author and retain the old self-update receipt.
    await Bun.write(storeReadme, `${await Bun.file(storeReadme).text()}\nAuthor update fixture.\n`);
    gitAt(storeSource, 'add', 'README.md');
    gitAt(storeSource, 'commit', '-m', 'Store update through Author');
    const authorCommit = gitAt(storeSource, 'rev-parse', 'HEAD');
    const authorReply = await page.request.post(`${instance.origin}/api/web/call`, { data: {
      target: 'author.submit', args: { item: { name: 'store', dir: storeSource, commit: authorCommit, intent: { changes: ['Update Store through Author'] } } },
    } });
    expect(authorReply.ok(), await authorReply.text()).toBe(true);
    const authorReceipt = await authorReply.json();
    expect(authorReceipt.member).toMatchObject({ sourceCommit: authorCommit, expectedActiveHash: pendingReceipt.member.hash });
    await expect.poll(async () => {
      const response = await page.request.get(`${instance.origin}/api/web/pages/store/main`);
      return response.ok() && (await response.json()).hash;
    }, { timeout: 25_000 }).toBe(authorReceipt.member.hash);
    for (const url of [appsUrl, storeTabUrl]) {
      await page.goto(url);
      await expect(storeRow.getByText('Installed', { exact: true })).toBeVisible();
      await storeRow.getByRole('button', { name: 'Details', exact: true }).click();
      const details = page.getByRole('dialog', { name: 'App Store' });
      await expect(details.getByText(authorReceipt.member.hash.slice(0, 12), { exact: true })).toBeVisible();
      const receipt = details.getByRole('region', { name: 'Submission receipt' });
      await expect(receipt.getByText('Approved', { exact: true })).toBeVisible();
      await expect(storeRow.getByText('Status needs verification', { exact: true })).toHaveCount(0);
    }
    expect(JSON.parse(readStoreReceipt())).toMatchObject({ receiptId: pendingReceipt.receiptId, state: 'approved' });

    const second = await createInitialInstallationInstance('chrona-store-second-', 1);
    try {
      await second.prepareReleases({ store: resolve(workspace, 'chrona-module-store') });
      await second.refreshRelease('store', internal);
      await cp(join(instance.root, 'bin/git'), join(second.root, 'bin/git'));
      const secondEmpty = second.start();
      await expect.poll(async () => { try { return (await second.get('/ready')).status; } catch { return 0; } }).toBe(200);
      expect((await secondEmpty.stop()).code).toBe(0);
      const secondWeb = await install('web', second);
      await install('store', second);
      const secondWebData = join(second.dataDir, 'platform/data', secondWeb);
      const secondToken = randomBytes(32).toString('base64url');
      await Bun.write(join(secondWebData, 'web-host.json'), JSON.stringify({ publicUrl: second.origin, requireSetupLink: true }));
      await Bun.write(join(secondWebData, 'web-setup.json'), JSON.stringify({ digest: createHash('sha256').update(secondToken).digest('hex'), expiresAt: Date.now() + 60_000 }));
      second.start();
      await expect.poll(async () => { try { return (await second.get('/api/web/auth/status')).status; } catch { return 0; } }).toBe(200);
      await page.goto(`${second.origin}/#setup=${secondToken}`);
      await page.getByLabel('New password', { exact: true }).fill('synthetic-store-password');
      await page.getByLabel('Confirm new password', { exact: true }).fill('synthetic-store-password');
      await page.getByRole('button', { name: 'Set password and sign in' }).click();
      await expect.poll(async () => (await page.request.get(`${second.origin}/api/web/auth/status`)).json()).toMatchObject({ authenticated: true });
      expect((await page.request.post(`${second.origin}/api/web/secrets/store_github`, { data: { value: { pat: githubToken } } })).ok()).toBe(true);
      await page.goto(`${second.origin}/apps?tab=store/main`);
      await page.getByRole('button', { name: 'Install from Git URL', exact: true }).click();
      await gitDialog.getByRole('textbox', { name: 'GitHub repository URL' }).fill(publishedUrl);
      await gitDialog.getByRole('button', { name: 'Preview commit' }).click();
      const publishedCommit = gitAt(published, 'rev-parse', 'refs/heads/main');
      await expect(gitDialog.getByText(publishedCommit, { exact: false })).toBeVisible();
      await gitDialog.getByRole('button', { name: 'Request installation' }).click();
      await gitDialog.getByRole('link', { name: 'Review approval' }).click({ timeout: 25_000 });
      await page.getByRole('button', { name: 'Approve', exact: true }).click();
      await page.goto(`${second.origin}/apps`);
      const secondLibrary = page.getByRole('tabpanel', { name: 'My apps' });
      const secondLocal = secondLibrary.getByRole('region', { name: 'local-app' });
      await expect(secondLocal).toBeVisible();
      await secondLibrary.getByRole('button', { name: 'Check updates', exact: true }).click();
      await expect(secondLocal.getByText('GitHub · Private')).toBeVisible({ timeout: 30_000 });
    } finally { await second.dispose(); }
  } finally {
    github?.stop(true);
    await instance.dispose();
  }
});

test('[WEB-071] [WEB-064] [STORE-010] [STORE-012] [STORE-022] [STORE-015] renders the installed launcher and Store catalog across locales, themes and viewports', async ({ page }, info) => {
  test.skip(process.platform !== 'linux' || process.arch !== 'x64', 'The full release targets Linux x64');
  const instance = await createInitialInstallationInstance('chrona-store-layout-', 1);
  try {
    await instance.prepareReleases({ store: storeRoot, files: resolve(workspace, 'chrona-module-files') });
    await initialize(instance);
    const web = await install(instance, 'web');
    const storeId = await install(instance, 'store');
    const filesId = await install(instance, 'files');
    await startBrowser(instance, web, page);
    const appsUrl = `${instance.origin}/apps`;
    const catalog = await Bun.file(join(instance.root, 'external/store/catalog.json')).json();
    const registrationUrl = `${instance.origin}/api/web/pages/files/main`;
    await expect.poll(async () => (await page.request.get(registrationUrl)).status()).toBe(200);
    const filesRegistration = await (await page.request.get(registrationUrl)).json();
    const db = new Database(join(instance.dataDir, 'platform/data', storeId, 'official-material.sqlite'));
    const target = 'a'.repeat(40);
    db.query('INSERT INTO git_checks VALUES (?, ?, ?)').run(filesId, filesRegistration.hash, JSON.stringify({ latestCommit: target, update: 'available' }));
    db.query(`INSERT INTO git_submissions VALUES ('failed-update', 'previous', 'files', ?, 'main', ?, ?, ?, 'fixture', ?, NULL)`)
      .run(catalog.applications.files.repository, target, filesId, filesRegistration.hash,
        JSON.stringify({ state: 'rejected', approvalId: null, receiptId: 'failed', requestKey: 'failed-update', admissionId: 'fixture',
          submitter: { moduleId: storeId, hash: 'previous' }, member: { name: 'files', moduleId: filesId, hash: 'b'.repeat(64),
            sourceCommit: target, expectedActiveHash: filesRegistration.hash } }));
    db.close();
    page.on('response', async response => {
      if (!response.ok() && response.url().endsWith('/api/web/call') && response.request().postDataJSON().target === 'store.catalog') {
        console.error('Catalog request failed', response.status(), await response.text().catch(() => 'No response body'));
      }
    });
    const card = (title: string) => page.getByRole('region', { name: title, exact: true });
    const storeCard = page.locator('main a[href="/p/store/main"]');
    for (const language of ['en', 'zh-CN']) {
      for (const theme of ['light', 'dark']) {
        await page.evaluate(({ language, theme }) => {
          localStorage.setItem('chrona.web.language', language);
          localStorage.setItem('chrona.theme', theme);
        }, { language, theme });
        for (const viewport of viewports) {
          await page.setViewportSize(viewport);
          await page.goto(appsUrl);
          await expect(page.locator('html')).toHaveAttribute('lang', language);
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          const zh = language === 'zh-CN';
          const tab = page.getByRole('tab', { name: zh ? storeMeta.titleZh : storeMeta.title, exact: true });
          const filesCard = page.locator('section.store-card a[href="/p/files/main"]');
          const filesTitle = filesRegistration.localizations?.[language]?.title ?? filesRegistration.title;
          await expect(filesCard).toBeVisible();
          await expect(card(filesTitle).locator(`svg.lucide-${filesRegistration.icon}`)).toBeVisible();
          await expect(storeCard).toHaveCount(0);
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
          const diagnostics = `a[href="/modules/${filesId}?tab=tools"]`;
          await expect(card(filesTitle).locator(diagnostics)).toBeVisible();
          await expect(card(filesTitle).locator('.store-card-category')).toContainText('files');
          if (viewport.width === 1440 && zh && theme === 'light') {
            expect((await card(filesTitle).boundingBox())!.height).toBeLessThan(100);
            await page.screenshot({ path: info.outputPath('library-1440.png') });
            const search = page.getByRole('searchbox', { name: '搜索应用' });
            await search.fill(storeId);
            await expect(filesCard).toHaveCount(0);
            await search.fill(filesId);
            await expect(filesCard).toBeVisible();
            await search.clear();
          }
          if (viewport.width === 390 && zh && theme === 'dark') {
            await page.screenshot({ path: info.outputPath('apps-390-dark-zh.png') });
          }
          await tab.click();
          await expect(tab).toHaveAttribute('aria-selected', 'true');
          await expect(page.getByRole('heading', { level: 1 })).toHaveText(zh ? '应用' : 'Apps');
          await expect(page.getByRole('button', { name: zh ? '检查更新' : 'Check updates', exact: true })).toBeVisible();
          const panel = page.getByRole('tabpanel', { name: zh ? storeMeta.titleZh : storeMeta.title });
          await expect(panel.getByRole('searchbox', { name: zh ? '搜索应用' : 'Search apps' })).toBeVisible();
          const cards = panel.locator('.chrona-page-grid > section');
          await expect(cards).toHaveCount(Object.keys(catalog.applications).length);
          await expect(card('Antigravity').getByRole('button', { name: zh ? '安装 Antigravity' : 'Install Antigravity' })).toBeEnabled();
          if (viewport.width === 1440 && language === 'en' && theme === 'light') {
            await card(storeMeta.title).getByRole('button', { name: 'Details' }).click();
            const dialog = page.getByRole('dialog');
            await expect(dialog.getByText('Store approval required')).toBeVisible();
            await expect(dialog.getByRole('button', { name: 'Open Git workspace' })).toHaveCount(0);
            await dialog.getByRole('button', { name: 'Advanced: Store source' }).click();
            await expect(page.getByText('Open Store source?')).toBeVisible();
            await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
            await dialog.getByRole('button', { name: 'Close', exact: true }).click();
          }
          const failed = card(zh ? catalog.applications.files.titleZh : catalog.applications.files.title);
          await expect(failed.getByText(zh ? '构建或检查失败' : 'Build or validation failed')).toBeVisible();
          await expect(failed.locator(diagnostics)).toBeVisible();
          await expect(failed.locator('a[href*="approval="]')).toHaveCount(0);
          if (viewport.width === 390) {
            await failed.getByRole('button', { name: zh ? '详情' : 'Details' }).click();
            const dialog = page.getByRole('dialog');
            await expect(dialog.getByText(zh ? /未生成审批/ : /No approval was created/)).toBeVisible();
            await dialog.getByRole('button', { name: zh ? '关闭' : 'Close', exact: true }).click();
          }
          const [first, second] = await cards.evaluateAll(elements => elements.slice(0, 2).map(element => element.getBoundingClientRect().toJSON()));
          if (viewport.width === 390) {
            expect(second.x).toBe(first.x);
            expect(second.y).toBeGreaterThan(first.y);
          } else {
            expect(second.y).toBe(first.y);
            expect(second.x).toBeGreaterThan(first.x);
          }
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
          if ((theme === 'dark' && language === 'zh-CN') || (theme === 'light' && language === 'en')) {
            await page.screenshot({ path: info.outputPath(`store-${viewport.width}-${theme}-${language}.png`) });
          }
        }
      }
    }
  } finally {
    await instance.dispose();
  }
});
