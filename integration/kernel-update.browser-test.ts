import { resolve } from 'node:path';
import { test, expect, viewports } from '../../chrona-module-web/browser-test.fixture';

test('[STORE-023] [STORE-021] [WEB-069] check exact build confirmation, cancellation and source settings', async ({ context }) => {
  const web = resolve(import.meta.dir, '../../chrona-module-web');
  const bundle = await Bun.build({ entrypoints: [resolve(import.meta.dir, 'kernel-update.fixture.tsx')], target: 'browser',
    minify: true, define: { 'process.env.NODE_ENV': '"production"' }, plugins: [{ name: 'shared-react', setup(builder) {
      builder.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, ({ path }) => ({ path: Bun.resolveSync(path, web) }));
      builder.onResolve({ filter: /^@chrona\/web-ui$/ }, () => ({ path: resolve(web, 'sdk/index.ts') }));
    } }] });
  const script = await bundle.outputs[0]!.text();
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/test.js') return new Response(script, { headers: { 'content-type': 'text/javascript' } });
    if (path === '/style.css') return new Response(Bun.file(resolve(web, 'style.css')));
    return new Response('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><main id="store"></main><div id="settings"></div><script type="module" src="/test.js"></script>', { headers: { 'content-type': 'text/html' } });
  } });
  try {
    for (const viewport of viewports) for (const theme of ['dark', 'light']) for (const lang of ['zh-CN', 'en']) {
      const page = await context.newPage(), zh = lang === 'zh-CN';
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(String(error)));
      await page.setViewportSize(viewport);
      await page.addInitScript(({ lang, theme }) => {
        localStorage.setItem('chrona.web.language', lang);
        document.addEventListener('DOMContentLoaded', () => { document.documentElement.dataset.theme = theme; });
      }, { lang, theme });
      await page.goto(server.url.href);
      const install = zh ? '空闲时安装' : 'Install when idle';
      await page.locator('#store').getByRole('button', { name: install }).click();
      const dialog = page.getByRole('alertdialog');
      await expect(dialog).toContainText('98765432');
      await dialog.getByRole('button', { name: zh ? '取消' : 'Cancel' }).click();
      await page.locator('#store').getByRole('button', { name: install }).click();
      await dialog.getByRole('button', { name: install }).click();
      await expect(page.locator('#store')).toContainText(zh ? '等待请求和文件传输结束' : 'Waiting for requests and transfers');
      await page.locator('#store').getByRole('button', { name: zh ? '取消更新' : 'Cancel' }).click();
      await expect(page.locator('#store')).toContainText(zh ? '等待安装' : 'Ready to install');
      await page.getByLabel(zh ? '更新源地址' : 'Source URL').fill('http://nikki:9000/');
      await page.getByRole('button', { name: zh ? '保存更新设置' : 'Save update preferences' }).click();
      await expect(page.locator('body')).toHaveAttribute('data-saved', /nikki:9000/);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(errors).toEqual([]);
      await page.close();
    }
  } finally { await server.stop(true); }
});
