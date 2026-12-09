import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chrona, ModelError, on, readItems } from 'chrona';
import { readCatalog, type Offer, type Release } from './src/catalog';
import { stageRepository } from './src/repository';

type App = { name: string; id: string; activeHash: string | null; status: string };
const receiptKey = (release: Release) => `store:${release.name}:${release.commit}`;
const listApps = () => readItems<App>(chrona.call, 'modules.list');
const inFlight = new Set<string>();

async function releases() {
  return readCatalog(await Bun.file(join(chrona.paths.module, 'catalog.json')).json());
}

async function existingReceipt(release: Release) {
  try {
    return await chrona.call('modules.receipt', { requestKey: receiptKey(release) });
  } catch (error) {
    if (error instanceof ModelError && error.code === 'not_found') return undefined;
    throw error;
  }
}

async function submission(release: Release) {
  const receipt = await existingReceipt(release);
  if (receipt) return { receipt };
  try {
    return { call: await chrona.callStatus({ target: 'modules.submit', key: receiptKey(release) }) };
  } catch (error) {
    if (error instanceof ModelError && error.code === 'not_found') return {};
    throw error;
  }
}

function present(release: Release, apps: App[], { receipt, call }: Awaited<ReturnType<typeof submission>>): Offer {
  const { name, title, titleZh, description, descriptionEn, category, categoryZh, commit, requirements, requirementsEn, unavailable, unavailableEn } = release;
  const app = apps.find(row => row.name === name);
  const active = app?.activeHash && app.status === 'active';
  const missing = release.requires.filter(dep => !apps.some(row => row.name === dep && row.status === 'active' && row.activeHash));
  let status: Offer['status'] = 'available';
  if (active) status = 'installed';
  else if (receipt?.state === 'pending_approval') status = 'pending_approval';
  else if (receipt?.state === 'submitted' || (call && ['queued', 'running', 'waiting'].includes(call.status))) status = 'checking';
  else if (receipt?.state === 'rejected' || call?.status === 'failed') status = 'rejected';
  else if (call) status = 'unconfirmed';
  else if (app?.activeHash || receipt?.state === 'approved') status = 'inactive';
  else if (unavailable) status = 'unavailable';
  return { name, title, titleZh, description, descriptionEn, category, categoryZh, commit, requirements, requirementsEn, unavailable, unavailableEn, missing, status,
    ...(status === 'pending_approval' && receipt?.approvalId ? { approvalId: receipt.approvalId } : {}) };
}

async function install(release: Release) {
  const apps = await listApps();
  const offer = present(release, apps, await submission(release));
  if (offer.status !== 'available') return offer;
  if (offer.missing.length) throw new ModelError('invalid', `Required applications: ${offer.missing.join(', ')}`);
  const app = apps.find(row => row.name === release.name);
  const dir = `${release.name}-${release.commit}`;
  const stage = join(chrona.paths.content, dir);
  await rm(stage, { recursive: true, force: true });
  await mkdir(stage);
  try {
    const materialDigest = await stageRepository(release, stage).catch(error => {
      throw new ModelError('unavailable', error instanceof Error ? error.message : String(error));
    });
    const receipt = await chrona.call('modules.submit', {
      target: { name: release.name, moduleId: app?.id ?? null, expectedActiveHash: null },
      item: { name: release.name, dir, materialDigest,
        intent: { changes: [`Install ${release.name} from ${release.repository}/tree/${release.commit}`] } },
    }, { key: receiptKey(release) });
    return present(release, apps, { receipt });
  } catch (error) {
    const current = await submission(release);
    if (current.receipt || current.call) return present(release, apps, current);
    throw error;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

on('activated', async () => {
  const web = chrona.dependencies.web;
  if (!web) throw new Error('App Store requires Web');
  await chrona.call({ moduleId: web, tool: 'page-set' }, {
    id: 'main', title: 'App Store', description: 'Browse official apps, install them, and check for updates.',
    localizations: { 'zh-CN': { title: '应用商店', description: '浏览官方应用，安装应用并检查更新。' } },
    layout: 'document', tools: ['catalog', 'install'],
    javascript: await Bun.file(join(chrona.paths.module, 'dist/page.js')).text(),
  });
  return {};
});

on('tool', async event => {
  const caller = event.caller;
  // Web's authenticated owner routes use the identity of the approved Web application.
  if (caller?.kind !== 'owner' && !(caller?.kind === 'module' && caller.moduleId === chrona.dependencies.web)) {
    throw new ModelError('forbidden', 'App Store actions require the owner or the registered Web app');
  }
  const catalog = await releases().catch(error => {
    throw new ModelError('unavailable', `Cannot read the official catalog: ${String(error)}`);
  });
  if (event.id === 'catalog') {
    const apps = await listApps();
    const items = await Promise.all(catalog.map(async release => present(release, apps, await submission(release))));
    return { result: { items } };
  }
  if (event.id !== 'install') throw new ModelError('invalid', 'Unknown App Store action');
  const release = catalog.find(item => item.name === event.args.name && item.commit === event.args.commit);
  if (!release) throw new ModelError('invalid', 'The selected release changed. Refresh the catalog.');
  if (inFlight.has(release.name)) throw new ModelError('invalid', 'Another installation for this app is in progress. Refresh the catalog.');
  inFlight.add(release.name);
  try {
    return { result: { item: await install(release) } };
  } finally {
    inFlight.delete(release.name);
  }
});
