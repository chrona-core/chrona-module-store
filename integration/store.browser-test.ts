import { Database } from 'bun:sqlite';
import { cp, mkdir } from 'node:fs/promises';
import { randomBytes, createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { expect, test, viewports } from '../../chrona-module-web/browser-test.fixture';
import { createInitialInstallationInstance } from '../../chrona-module-web/integration/initial-installation.fixture';
import { moduleInstallResultSchema } from '../../Chrona/packages/contracts/src/steward/module-lifecycle';

const workspace = resolve(import.meta.dir, '../..');

test('[JOURNEY-018] [WEB-041] [WEB-062] [STORE-001] [STORE-002] [STORE-004] [STORE-005] [STORE-006] [STORE-007] [STORE-008] [STORE-009] installs, removes, checks and updates official apps through Web approval', async ({ page }, info) => {
  test.skip(process.platform !== 'linux' || process.arch !== 'x64', 'The full release targets Linux x64');
  test.setTimeout(150_000);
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
    await instance.prepareReleases({ store: resolve(workspace, 'chrona-module-store') });
    const internal = join(instance.root, 'external/store');
    const catalog = await Bun.file(join(internal, 'catalog.json')).json();
    Object.assign(catalog.applications.files, { commit, unavailable: undefined, unavailableEn: undefined });
    catalog.applications['missing-commit'] = { ...catalog.applications.files, title: 'Missing commit', commit: '0'.repeat(40) };
    catalog.applications['unavailable-fixture'] = { ...catalog.applications.files, title: 'Unavailable fixture',
      unavailable: 'Fixture release is unavailable.', unavailableEn: 'Fixture release is unavailable.' };
    await Bun.write(join(internal, 'catalog.json'), JSON.stringify(catalog));
    const storeSource = join(instance.root, 'store-git-source');
    const webSource = join(instance.root, 'web-git-source');
    await cp(internal, storeSource, { recursive: true });
    await cp(join(instance.root, 'external/web'), webSource, { recursive: true });
    // An installed Web version with no matching official commit must remain unverified.
    const webManifest = join(webSource, 'module.json');
    await Bun.write(webManifest, JSON.stringify({ ...await Bun.file(webManifest).json(), description: 'Different official Web fixture' }));
    for (const directory of [storeSource, webSource]) {
      gitAt(directory, 'init', '--template=', '--initial-branch=main');
      gitAt(directory, 'add', '--force', '.');
      gitAt(directory, 'commit', '-m', 'Official initial fixture');
    }
    const gitPath = Bun.which('git')!;
    await Bun.write(join(instance.root, 'bin/git'), `#!/bin/sh
exec "${gitPath}" -c "url.file://${source}.insteadOf=https://github.com/chrona-core/chrona-module-files" -c "url.file://${storeSource}.insteadOf=https://github.com/chrona-core/chrona-module-store" -c "url.file://${webSource}.insteadOf=https://github.com/chrona-core/chrona-module-web" "$@"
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

    let server = instance.start();
    await expect.poll(async () => { try { return (await instance.get('/api/web/auth/status')).status; } catch { return 0; } }).toBe(200);
    await page.goto(`${instance.origin}/#setup=${token}`);
    await page.getByLabel('New password', { exact: true }).fill('synthetic-store-password');
    await page.getByLabel('Confirm new password', { exact: true }).fill('synthetic-store-password');
    await page.getByRole('button', { name: 'Set password and sign in' }).click();
    await expect.poll(async () => (await page.request.get(`${instance.origin}/api/web/auth/status`)).json()).toMatchObject({ authenticated: true });
    await page.goto(`${instance.origin}/apps`);
    const catalogReply = page.waitForResponse(response => response.url().endsWith('/api/web/call') && response.request().postDataJSON().target === 'store.catalog');
    const storeCard = page.locator('.app-launch[href="/p/store/main"]');
    await expect(storeCard).toHaveText(/App Store.*Browse official apps/);
    const explore = page.getByRole('link', { name: 'Explore apps', exact: true });
    await expect(explore).toHaveAttribute('href', '/p/store/main');
    await expect(storeCard).toHaveAttribute('href', '/p/store/main');
    await storeCard.click();
    const reply = await catalogReply;
    expect(reply.ok(), await reply.text()).toBe(true);
    await expect(page.getByRole('heading', { name: 'App Store' })).toBeVisible();
    await expect(page.locator('.ui-item-list > li')).toHaveCount(Object.keys(catalog.applications).length);
    await expect(page.getByRole('button', { name: 'Install Direct' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Unavailable fixture Unavailable/ })).toBeVisible();
    await page.goto(`${instance.origin}/apps`);
    await explore.click();
    await page.getByRole('button', { name: /^Unavailable fixture Unavailable/ }).click();
    await expect(page.getByText('Fixture release is unavailable.')).toBeVisible();
    await page.getByRole('button', { name: 'Install Missing commit' }).click();
    await expect(page.getByRole('alert')).toContainText('Git fetch failed');
    expect(await (await page.request.get(`${instance.origin}/api/web/approvals`)).json()).toEqual([]);
    await page.getByRole('button', { name: 'Install Files' }).click();
    try {
      await page.getByRole('link', { name: 'Review approval' }).click({ timeout: 25_000 });
    } catch (error) {
      const { stderr } = await server.stop();
      throw new Error(stderr.split('\n').filter(line => line.includes('module-build') || line.includes('module-git-build')).join('\n'), { cause: error });
    }
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    await expect(page.getByText(/内核权限：/)).toBeVisible();
    const decision = page.waitForResponse(response => /\/api\/web\/approvals\/[^/]+\/resolve$/.test(response.url()));
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    expect(await (await decision).json()).toMatchObject({ status: 'approved' });
    await page.goto(`${instance.origin}/p/store/main`);
    await expect(page.getByRole('button', { name: /^Files Installed/ })).toBeVisible();
    await expect.poll(async () => (await page.request.get(`${instance.origin}/api/web/pages/files/main`)).status()).toBe(200);
    expect(instance.lock()).toMatchObject({ state: 'live', pid: server.pid });

    await page.goto(`${instance.origin}/apps`);
    await storeCard.locator('..').getByRole('button', { name: 'Pin to navigation' }).click();
    await expect(page.locator('.shell-pinned').getByRole('link', { name: 'App Store' })).toBeVisible();
    const search = page.getByRole('searchbox');
    await search.fill('check for updates');
    await expect(storeCard).toBeVisible();
    await page.getByRole('combobox', { name: 'Language' }).click();
    await page.getByRole('option', { name: '简体中文' }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
    await expect(storeCard).toHaveCount(0);
    await expect(page.locator('.shell-pinned').getByRole('link', { name: '应用商店' })).toBeVisible();
    await search.fill('检查更新');
    await expect(storeCard).toContainText('浏览官方应用，安装应用并检查更新。');
    await storeCard.locator('..').getByRole('button', { name: '取消固定' }).click();

    for (const language of ['en', 'zh-CN']) {
      for (const theme of ['light', 'dark']) {
        await page.evaluate(({ language, theme }) => {
          localStorage.setItem('chrona.web.language', language);
          localStorage.setItem('chrona.theme', theme);
        }, { language, theme });
        for (const viewport of viewports) {
          await page.setViewportSize(viewport);
          await page.goto(`${instance.origin}/apps`);
          await expect(storeCard.locator('strong')).toHaveText(language === 'en' ? 'App Store' : '应用商店');
          await expect(storeCard.locator('p')).toHaveText(language === 'en' ? 'Browse official apps, install them, and check for updates.' : '浏览官方应用，安装应用并检查更新。');
          const filesCard = page.locator('.app-launch[href="/p/files/main"]');
          await expect(filesCard.locator('strong')).toHaveText(language === 'en' ? 'Documents' : '文档');
          const exploreLocalized = page.getByRole('link', { name: language === 'en' ? 'Explore apps' : '探索应用', exact: true });
          await expect(exploreLocalized).toBeVisible();
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
          if (viewport.width === 390 && language === 'zh-CN' && theme === 'dark') {
            await page.screenshot({ path: info.outputPath('apps-390-dark-zh.png') });
          }
          await exploreLocalized.click();
          await expect(page.getByRole('heading', { name: language === 'en' ? 'App Store' : '应用商店', exact: true })).toBeVisible();
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
          if (viewport.width === 390 && language === 'zh-CN' && theme === 'dark') {
            await page.screenshot({ path: info.outputPath('store-390-dark-zh.png') });
          }
        }
      }
    }
    await page.evaluate(() => localStorage.setItem('chrona.web.language', 'en'));
    await page.goto(`${instance.origin}/p/store/main`);
    const uninstall = page.getByRole('button', { name: 'Uninstall Files', exact: true });
    await uninstall.click();
    const confirmation = page.getByRole('alertdialog', { name: 'Uninstall Files?' });
    const cancel = confirmation.getByRole('button', { name: 'Cancel', exact: true });
    await expect(cancel).toBeFocused();
    await cancel.click();
    await expect(confirmation).toBeHidden();
    expect(await (await page.request.get(`${instance.origin}/api/web/approvals`)).json()).toEqual([]);
    await uninstall.click();
    const uninstallReply = page.waitForResponse(response => response.url().endsWith('/api/web/call') && response.request().postDataJSON().target === 'store.uninstall');
    await confirmation.getByRole('button', { name: 'Request uninstall' }).click();
    const { approvalId: removalId } = await (await uninstallReply).json();
    expect(typeof removalId).toBe('string');
    const review = page.getByRole('link', { name: 'Review approval' });
    const reviewRemoval = review.and(page.locator(`a[href="/?approval=${encodeURIComponent(removalId)}"]`));
    await expect(reviewRemoval).toBeVisible();
    expect((await page.request.get(`${instance.origin}/api/web/pages/files/main`)).status()).toBe(200);
    await reviewRemoval.click();
    const removed = page.waitForResponse(response => /\/api\/web\/approvals\/[^/]+\/resolve$/.test(response.url()));
    await page.getByRole('button', { name: 'Confirm deletion', exact: true }).click();
    expect(await (await removed).json()).toMatchObject({ status: 'approved' });
    await expect.poll(async () => (await page.request.get(`${instance.origin}/api/web/pages/files/main`)).status()).toBe(404);
    await page.goto(`${instance.origin}/p/store/main`);
    await page.getByRole('button', { name: 'Install Files', exact: true }).click();
    await review.click();
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect.poll(async () => (await page.request.get(`${instance.origin}/api/web/pages/files/main`)).status()).toBe(200);
    await page.goto(`${instance.origin}/p/store/main`);
    const check = page.getByRole('button', { name: 'Check updates' });
    const rows = page.locator('.ui-item-list > li');
    const row = (title: string) => rows.filter({ has: page.getByRole('button', { name: new RegExp(`^${title} `) }) });
    const filesRow = row('Files');
    const storeRow = row('App Store');
    const webRow = row('Web');
    // Preinstalled Store has only release material. The official branch has already advanced.
    const storeReadme = join(storeSource, 'README.md');
    await Bun.write(storeReadme, `${await Bun.file(storeReadme).text()}\nOfficial update fixture.\n`);
    gitAt(storeSource, 'add', 'README.md');
    gitAt(storeSource, 'commit', '-m', 'Official update');
    await check.click();
    await expect(filesRow.getByText('Up to date', { exact: true })).toBeVisible({ timeout: 45_000 });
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
    // New commits are resolved independently of the catalog pins, including Store's own pin.
    const updatedManifest = join(source, 'module.json');
    await Bun.write(updatedManifest, JSON.stringify({ ...await Bun.file(updatedManifest).json(), admin: true }));
    const updatedSource = join(source, 'index.ts');
    await Bun.write(updatedSource, `${await Bun.file(updatedSource).text()}\n// Official update fixture.\n`);
    git('add', 'module.json', 'index.ts');
    git('commit', '-m', 'Official update');
    await check.click();
    await expect(filesRow.getByRole('button', { name: 'Update Files', exact: true })).toBeVisible({ timeout: 45_000 });
    await expect(storeRow.getByRole('button', { name: 'Update App Store', exact: true })).toBeVisible();
    await filesRow.getByRole('button', { name: /^Files Update available/ }).click();
    await filesRow.getByRole('button', { name: 'Compare changes' }).click();
    await expect(filesRow.getByText('module.json · Changed')).toBeVisible();
    await expect(filesRow.getByRole('figure', { name: /^index\.ts / })).toContainText('// Official update fixture.');
    const exportedResponse = page.waitForResponse(response => response.url().endsWith('/api/web/call') && response.request().postDataJSON().target === 'store.export');
    await filesRow.getByRole('button', { name: 'Export installed version' }).click();
    const exportResult = await (await exportedResponse).json();
    expect(await Bun.file(join(exportResult.path, 'module.json')).json()).toEqual(await Bun.file(join(files, 'module.json')).json());
    await expect(filesRow.getByText('Exported to the Chrona host')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await filesRow.getByRole('button', { name: 'Update Files', exact: true }).click();
    await page.getByRole('alertdialog', { name: 'Update Files?' }).getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(filesRow.getByRole('button', { name: 'Update Files', exact: true })).toBeVisible();
    await filesRow.getByRole('button', { name: 'Update Files', exact: true }).click();
    await page.getByRole('alertdialog', { name: 'Update Files?' }).getByRole('button', { name: 'Request update' }).click();
    await filesRow.getByRole('link', { name: 'Review approval' }).click({ timeout: 25_000 });
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await page.goto(`${instance.origin}/p/store/main`);
    await expect(filesRow.getByText('Up to date', { exact: true })).toBeVisible();
    const verifiedFilesHash = (await (await page.request.get(`${instance.origin}/api/web/pages/files/main`)).json()).hash;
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
    await page.goto(`${instance.origin}/p/store/main`);
    await storeRow.getByRole('button', { name: 'Update App Store', exact: true }).click();
    await page.getByRole('alertdialog', { name: 'Update App Store?' }).getByRole('button', { name: 'Request update' }).click();
    try {
      await expect.poll(async () => {
        const response = await page.request.get(`${instance.origin}/api/web/pages/store/main`);
        return response.ok() && (await response.json()).hash !== oldStoreHash;
      }, { timeout: 25_000 }).toBe(true);
    } catch (error) {
      const { stderr } = await server.stop();
      throw new Error(stderr.split('\n').filter(line => line.includes('module-build') || line.includes('module-git-build')).join('\n'), { cause: error });
    }
    await page.goto(`${instance.origin}/p/store/main`);
    await expect(storeRow.getByText('Up to date', { exact: true })).toBeVisible();
    const savedUpdate = new Database(storeDbPath, { readonly: true });
    const { receiptJson } = savedUpdate.query<{ receiptJson: string }, [string]>('SELECT receiptJson FROM git_submissions WHERE key = ?').get(updateKey)!;
    savedUpdate.close();
    expect(JSON.parse(receiptJson)).toMatchObject({ requestKey: updateKey, admissionId, member: { sourceCommit: storeCommit } });
    // Local Git work must survive checking and attempting an official update.
    await filesRow.getByRole('button', { name: /^Files Up to date/ }).click();
    const workspaceReply = page.waitForResponse(response => response.url().endsWith('/api/web/call') && response.request().postDataJSON().target === 'store.workspace');
    await filesRow.getByRole('button', { name: 'Open Git workspace' }).click();
    const { repository } = await (await workspaceReply).json();
    expect(typeof repository).toBe('string');
    const manifestPath = join(repository, 'module.json');
    const manifest = await Bun.file(manifestPath).json();
    const localManifest = { ...manifest, description: 'Locally modified Files' };
    await Bun.write(manifestPath, JSON.stringify(localManifest));
    await Bun.write(updatedManifest, JSON.stringify({ ...await Bun.file(updatedManifest).json(), description: 'Another official version' }));
    git('add', 'module.json');
    git('commit', '-m', 'Newer official update');
    await page.goto(`${instance.origin}/p/store/main`);
    await check.click();
    const modified = filesRow.getByText('Official update · Local changes', { exact: true });
    const updateFiles = filesRow.getByRole('button', { name: 'Update Files', exact: true });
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
    await expect(modified).toBeVisible();
    await expect(updateFiles).toHaveCount(0);
    await filesRow.getByRole('button', { name: /^Files Official update/ }).click();
    await filesRow.getByRole('button', { name: 'Compare changes' }).click();
    await expect(filesRow.getByText('module.json · Changed')).toBeVisible();
    await filesRow.getByRole('button', { name: 'Export installed version' }).click();
    await expect(filesRow.getByText('Exported to the Chrona host')).toBeVisible();
    const currentPage = await (await page.request.get(`${instance.origin}/api/web/pages/store/main`)).json();
    const kernelAfterUpdate = new Database(join(instance.dataDir, 'chrona.db'), { readonly: true });
    const filesId = kernelAfterUpdate.query<{ id: string }, []>("SELECT id FROM Module WHERE name = 'files'").get()!.id;
    kernelAfterUpdate.close();
    const response = await page.request.post(`${instance.origin}/api/web/call`, { data: {
      target: 'store.update', page: { module: 'store', id: 'main', revision: currentPage.revision },
      args: { name: 'files', moduleId: filesId, activeHash: verifiedFilesHash, commit: git('rev-parse', 'HEAD') },
    } });
    expect(response.ok(), await response.text()).toBe(false);
    expect((await (await page.request.get(`${instance.origin}/api/web/pages/files/main`)).json()).hash).toBe(verifiedFilesHash);
    expect(await Bun.file(manifestPath).json()).toEqual(localManifest);
    expect(await (await page.request.get(`${instance.origin}/api/web/approvals`)).json()).toEqual([]);
  } finally {
    await instance.dispose();
  }
});
