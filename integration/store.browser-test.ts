import { cp, mkdir } from 'node:fs/promises';
import { randomBytes, createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { expect, test, viewports } from '../../chrona-module-web/browser-test.fixture';
import { createInitialInstallationInstance } from '../../chrona-module-web/integration/initial-installation.fixture';
import { moduleInstallResultSchema } from '../../Chrona/packages/contracts/src/steward/module-lifecycle';

const workspace = resolve(import.meta.dir, '../..');

test('[STORE-001] [STORE-002] installs Files from a pinned Git commit through Web approval without restarting Chrona', async ({ page }, info) => {
  test.skip(process.platform !== 'linux' || process.arch !== 'x64', 'The full release targets Linux x64');
  test.setTimeout(90_000);
  const instance = await createInitialInstallationInstance('chrona-store-', 1);
  try {
    const source = join(instance.root, 'git-source');
    await mkdir(source);
    const files = join(workspace, 'chrona-module-files');
    const material = await Bun.file(join(files, 'chrona-material.json')).json();
    for (const path of ['chrona-material.json', ...material.source, ...material.artifacts.map((artifact: { path: string }) => artifact.path)]) {
      await mkdir(join(source, path, '..'), { recursive: true });
      await cp(join(files, path), join(source, path));
    }
    function git(...args: string[]) {
      const result = Bun.spawnSync(['git', '-c', 'user.name=Store test', '-c', 'user.email=store@example.invalid', ...args], { cwd: source });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return result.stdout.toString().trim();
    }
    git('init', '--template=');
    git('add', '--force', '.');
    git('commit', '-m', 'Pinned Files fixture');
    const commit = git('rev-parse', 'HEAD');
    await instance.prepareReleases({ store: resolve(workspace, 'chrona-module-store') });
    const internal = join(instance.root, 'external/store');
    const catalog = await Bun.file(join(internal, 'catalog.json')).json();
    Object.assign(catalog.applications.files, { commit, unavailable: undefined, unavailableEn: undefined });
    catalog.applications['missing-commit'] = { ...catalog.applications.files, title: 'Missing commit', commit: '0'.repeat(40) };
    await Bun.write(join(internal, 'catalog.json'), JSON.stringify(catalog));
    const gitPath = Bun.which('git')!;
    await Bun.write(join(instance.root, 'bin/git'), `#!/bin/sh
exec "${gitPath}" -c "url.file://${source}.insteadOf=https://github.com/chrona-core/chrona-module-files" "$@"
`);
    await Bun.spawn(['chmod', '+x', join(instance.root, 'bin/git')]).exited;
    const empty = instance.start();
    await expect.poll(async () => { try { return (await instance.get('/ready')).status; } catch { return 0; } }).toBe(200);
    expect((await empty.stop()).code).toBe(0);
    const install = async (name: string) => {
      let receipt = moduleInstallResultSchema.parse(await instance.admin('install', name));
      if (receipt.status === 'pending_approval') {
        await instance.admin('approve', receipt.approvalId!);
        receipt = moduleInstallResultSchema.parse(await instance.admin('install', name, '--request-key', receipt.requestKey));
      }
      expect(receipt.status, JSON.stringify(receipt)).toBe('installed');
      return receipt.moduleId!;
    };
    const web = await install('web');
    const store = await install('store');
    const oldCatalog = join(instance.dataDir, 'platform/data', store, 'catalog.json');
    await Bun.write(oldCatalog, JSON.stringify({ schema: 1, targets: {} }));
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
    await page.goto(`${instance.origin}/apps`);
    const catalogReply = page.waitForResponse(response => response.url().endsWith('/api/web/call') && response.request().postDataJSON().target === 'store.catalog');
    await page.getByRole('link', { name: 'Explore apps' }).click();
    const reply = await catalogReply;
    expect(reply.ok(), await reply.text()).toBe(true);
    await expect(page.getByRole('heading', { name: 'App Store' })).toBeVisible();
    await page.getByRole('button', { name: /^Notifications Unavailable/ }).click();
    await expect(page.getByText('The public version needs an update for the current Chrona runtime.')).toBeVisible();
    await page.getByRole('button', { name: 'Install Missing commit' }).click();
    await expect(page.getByRole('alert')).toContainText('Git fetch failed');
    expect(await (await page.request.get(`${instance.origin}/api/web/approvals`)).json()).toEqual([]);
    await page.getByRole('button', { name: 'Install Files' }).click();
    await page.getByRole('link', { name: 'Review approval' }).click({ timeout: 25_000 });
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    await expect(page.getByText(/内核权限：/)).toBeVisible();
    const decision = page.waitForResponse(response => /\/api\/web\/approvals\/[^/]+\/resolve$/.test(response.url()));
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    expect(await (await decision).json()).toMatchObject({ status: 'approved' });
    await page.goto(`${instance.origin}/p/store/main`);
    await expect(page.getByText('Installed', { exact: true })).toBeVisible();
    await expect.poll(async () => (await page.request.get(`${instance.origin}/api/web/pages/files/main`)).status()).toBe(200);
    expect(instance.lock()).toMatchObject({ state: 'live', pid: server.pid });

    for (const language of ['en', 'zh-CN']) {
      for (const theme of ['light', 'dark']) {
        await page.evaluate(({ language, theme }) => {
          localStorage.setItem('chrona.web.language', language);
          localStorage.setItem('chrona.theme', theme);
        }, { language, theme });
        await page.reload();
        await expect(page.getByRole('heading', { name: language === 'en' ? 'App Store' : '应用商店', exact: true })).toBeVisible();
        for (const viewport of viewports) {
          await page.setViewportSize(viewport);
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
          if (viewport.width === 390 && language === 'zh-CN' && theme === 'dark') {
            await page.screenshot({ path: info.outputPath('store-390-dark-zh.png') });
          }
        }
      }
    }
  } finally {
    await instance.dispose();
  }
});
