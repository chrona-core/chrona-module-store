import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chrona, ModelError, on, readItems, type CallState } from 'chrona';
import meta from './meta.json';
import { commitId, readCatalog, type Offer, type Release } from './src/catalog';
import { fetchInstall } from './src/repository';
import { privateAccessUnavailable, privateGitToken } from './src/access';
import { cachedUpdate, checkUpdate, compareActive, exportActive, openWorkspace, updateNotes, type App } from './src/updates';
import { beginRequest, callStatus, existingReceipt, observe, rememberReceipt, requestKey, requests, type Receipt, type Request } from './src/submissions';

const listApps = () => readItems<App>(chrona.call, 'modules.list');
const inFlight = new Set<string>();
type Submission = { key: string; request?: Request; receipt?: Receipt; call?: CallState };
const running = (call?: CallState) => call && ['queued', 'running', 'waiting'].includes(call.status);
const resumable = ({ request, receipt, call }: Submission) =>
  request?.submitterHash === chrona.self.hash && !request.callError && !receipt && !call ? request : undefined;

async function releases() {
  return readCatalog(await Bun.file(join(chrona.paths.module, 'catalog.json')).json());
}

async function savedSubmission(request: Request): Promise<Submission> {
  const observed = await observe(request);
  if (request.baseline === null && (observed.receipt || request.callError)) {
    await rm(join(chrona.paths.content, stageName(request.key)), { recursive: true, force: true });
  }
  return { key: request.key, ...observed };
}

async function installSubmission(release: Release, app?: App): Promise<Submission> {
  const saved = requests(release).find(row => row.baseline === null && row.url === release.repository && row.commitId === release.commit);
  if (saved) {
    const observed = await savedSubmission(saved);
    if (observed.receipt?.state !== 'approved' || observed.receipt.member.moduleId === app?.id) return observed;
    return { key: requestKey(['git-install', release.name, release.repository, release.commit, observed.receipt.member.moduleId]) };
  }
  let removedId: string | undefined;
  // Preserve the material install receipts made by the previous Store workflow when readable.
  while (true) {
    const key = requestKey(['install', release.name, release.commit, removedId]);
    const receipt = await existingReceipt(key);
    if (receipt?.state === 'approved' && receipt.member.moduleId !== app?.id) {
      removedId = receipt.member.moduleId;
      continue;
    }
    if (receipt) return { key, receipt };
    const call = await callStatus(key);
    if (call) return { key, call };
    return { key: requestKey(['git-install', release.name, release.repository, release.commit, removedId]) };
  }
}

async function updateSubmission(release: Release, app: App, exactCommit?: string) {
  for (const row of requests(release)) {
    if (row.moduleId !== app.id || row.baseline !== app.activeHash) continue;
    const observed = await savedSubmission(row);
    if (!exactCommit || row.commitId === exactCommit || observed.receipt?.state === 'pending_approval' ||
      observed.receipt?.state === 'submitted' || !observed.receipt && !row.callError) return observed;
  }
  return undefined;
}

function submissionDetails({ request, receipt, call }: Submission, app?: App): Offer['submission'] {
  if (!request) return undefined;
  const active = !!receipt && receipt.member.moduleId === app?.id && receipt.member.hash === app?.activeHash;
  return { commit: request.commitId, requestKey: request.key, admissionId: request.admissionId, receiptId: receipt?.receiptId,
    state: active ? 'active' : receipt?.state ?? (request.callError ? 'failed' : call?.status ?? 'unknown'), error: request.callError ?? call?.error };
}

function present(release: Release, apps: App[], submission: Submission): Offer {
  const { name, title, titleZh, description, descriptionEn, category, categoryZh, icon, commit, requirements, requirementsEn, unavailable, unavailableEn } = release;
  const app = apps.find(row => row.name === name);
  const { receipt, call, request } = submission;
  const removableModuleId = app?.activeHash && app.status !== 'migrating' ? app.id : undefined;
  const missing = release.requires.filter(dep => !apps.some(row => row.name === dep && row.status === 'active' && row.activeHash));
  let status: Offer['status'] = 'available';
  if (app?.activeHash && app.status === 'active') status = 'installed';
  else if (receipt?.state === 'pending_approval') status = 'pending_approval';
  else if (receipt?.state === 'submitted' || running(call)) status = 'checking';
  else if (receipt?.state === 'rejected' || call?.status === 'failed' || request?.callError) status = 'rejected';
  else if (call || request && !receipt && !resumable(submission)) status = 'unconfirmed';
  else if (app?.activeHash || receipt?.state === 'approved') status = 'inactive';
  else if (unavailable) status = 'unavailable';
  return { name, title, titleZh, description, descriptionEn, category, categoryZh, ...(icon ? { icon } : {}), commit, requirements, requirementsEn, unavailable, unavailableEn, missing, status,
    ...(removableModuleId ? { removableModuleId, activeHash: app?.activeHash ?? undefined } : {}),
    submission: submissionDetails(submission, app),
    ...(receipt?.state === 'pending_approval' && receipt.approvalId ? { approvalId: receipt.approvalId } : {}) };
}

function presentUpdate(offer: Offer, submission: Submission, app: App): Offer {
  const { receipt, call, request } = submission;
  const result = { ...offer, submission: submissionDetails(submission, app) };
  if (receipt?.state === 'pending_approval' && receipt.approvalId) return { ...result, approvalId: receipt.approvalId };
  if (receipt?.state === 'submitted' || running(call)) return { ...result, status: 'checking' };
  if (resumable(submission) && request?.commitId === offer.latestCommit) return result;
  if (offer.latestCommit === request?.commitId || !receipt && !request?.callError) {
    return { ...result, update: 'unavailable', updateError: request?.callError ?? call?.error ?? 'An update request already exists for this baseline. Check its receipt.' };
  }
  return result;
}

const stageName = (key: string) => `git-${key.slice('store:'.length)}`;

async function install(pinned: Release, release: Release, update?: { moduleId: string; activeHash: string }) {
  const apps = await listApps();
  const app = apps.find(row => row.name === release.name);
  const installation = await installSubmission(pinned, app);
  let offer = present(pinned, apps, installation);
  let upstream = { url: release.repository, branch: 'main' };
  let key = installation.key;
  let request = resumable(installation);
  if (update) {
    if (!app || app.id !== update.moduleId || app.activeHash !== update.activeHash || app.status === 'migrating') {
      throw new ModelError('conflict', 'Installed version changed. Refresh the catalog.');
    }
    const prior = await updateSubmission(release, app, release.commit);
    request = prior && resumable(prior);
    if (prior && (!request || request.commitId !== release.commit)) {
      return presentUpdate({ ...offer, latestCommit: release.commit }, prior, app);
    }
    const checked = await checkUpdate(pinned, { ...app, activeHash: update.activeHash });
    if (checked.update !== 'available' || checked.latestCommit !== release.commit || !checked.workspace) {
      throw new ModelError('conflict', checked.updateError ?? 'Official head or local workspace changed. Check updates again.');
    }
    upstream = checked.workspace.upstream;
    offer = { ...offer, ...checked };
    if (request && (request.url !== upstream.url || request.branch !== upstream.branch)) {
      throw new ModelError('conflict', 'Official source changed. Check the original update receipt.');
    }
    key = request?.key ?? requestKey(['git-update', release.name, upstream.url, release.commit, app.id, app.activeHash]);
  } else if (offer.status !== 'available') return offer;
  if (offer.missing.length) throw new ModelError('invalid', `Required applications: ${offer.missing.join(', ')}`);
  const dir = stageName(key);
  const stage = join(chrona.paths.content, dir);
  let settled = false;
  try {
    if (!update && (!request || !existsSync(stage))) {
      // A saved request keeps its exact key and staging path even if a fetch must be repeated.
      if (!request) await rm(stage, { recursive: true, force: true });
      await mkdir(stage);
      try { await fetchInstall(stage, pinned, release.commit); }
      catch (error) { throw new ModelError('unavailable', error instanceof Error ? error.message : String(error)); }
    }
    const target = { name: release.name, moduleId: app?.id ?? null, expectedActiveHash: update?.activeHash ?? null };
    request ??= await beginRequest(release, target, upstream.url, upstream.branch, key);
    // Updates already have the complete commit in Chrona's canonical repository.
    const receipt = rememberReceipt(request, await chrona.call('modules.submit', {
      admissionId: request.admissionId,
      item: { name: release.name, dir, commit: release.commit,
        intent: { changes: [`${update ? 'Update' : 'Install'} ${release.name} from ${upstream.url} at ${release.commit}`] } },
    }, { key }));
    settled = true;
    const submitted = { key, request, receipt };
    return update && app ? presentUpdate(offer, submitted, app) : present(release, apps, submitted);
  } catch (error) {
    if (!request) throw error;
    console.error(JSON.stringify({ component: 'store', event: 'submission_reply_failed', app: release.name, error: String(error) }));
    const submitted = await savedSubmission(request);
    return update && app ? presentUpdate(offer, submitted, app) : present(release, apps, submitted);
  } finally {
    // A timed-out submission may still be importing from Store's content.
    if (!update && (!request || settled)) await rm(stage, { recursive: true, force: true });
  }
}

async function catalogOffer(release: Release, apps: App[]) {
  const app = apps.find(row => row.name === release.name);
  const offer = present(release, apps, await installSubmission(release, app));
  if (!app?.activeHash || app.status === 'migrating') return offer;
  const pending = await updateSubmission(release, app);
  const check = await cachedUpdate(release, { ...app, activeHash: app.activeHash });
  if (pending) return presentUpdate({ ...offer, ...check }, pending, app);
  const lastUpdate = requests(release).find(row => row.moduleId === app.id && row.baseline !== null && (
    row.receiptJson && (JSON.parse(row.receiptJson) as Receipt).member.hash === app.activeHash ||
    !row.receiptJson && !row.callError && row.moduleId === chrona.self.moduleId && row.submitterHash !== chrona.self.hash
  ));
  return { ...offer, ...check, ...(lastUpdate ? { submission: submissionDetails(await savedSubmission(lastUpdate), app) } : {}) };
}

on('activated', async () => {
  const web = chrona.dependencies.web;
  if (!web) throw new Error('App Store requires Web');
  await chrona.call({ moduleId: web, tool: 'page-set' }, {
    id: 'main', title: meta.title, description: meta.descriptionEn, ...('icon' in meta ? { icon: meta.icon } : {}),
    localizations: { 'zh-CN': { title: meta.titleZh, description: meta.description } },
    layout: 'document', match: { slot: 'apps.tab' }, tools: ['catalog', 'install', 'uninstall', 'check-update', 'update', 'update-notes', 'compare', 'export', 'workspace'],
    javascript: await Bun.file(join(chrona.paths.module, 'dist/page.js')).text(),
    css: await Bun.file(join(chrona.paths.module, 'dist/page.css')).text(),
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
    console.error(JSON.stringify({ component: 'store', event: 'catalog_read_failed', error: String(error) }));
    throw new ModelError('unavailable', 'Cannot read the official catalog');
  });
  if (event.id === 'catalog') {
    const apps = await listApps();
    const privateAccess = catalog.some(release => release.private) && Boolean(await privateGitToken());
    return { result: { items: await Promise.all(catalog.map(release => catalogOffer(
      release.private && !privateAccess ? { ...release, ...privateAccessUnavailable } : release, apps,
    ))) } };
  }
  if (event.id === 'uninstall') {
    const { moduleId } = event.args;
    const installed = (await listApps()).find(app => app.id === moduleId);
    if (!installed?.activeHash || !catalog.some(release => release.name === installed.name)) {
      throw new ModelError('not_found', 'Installed catalog application not found. Refresh the catalog.');
    }
    if (!event.call?.id) throw new ModelError('invalid', 'Uninstall requires a tracked request');
    const removal = await chrona.call('modules.remove', { moduleId: installed.id, reason: 'Uninstall requested through App Store' },
      { key: `store:uninstall:${event.call.id}` });
    if (removal.status === 'failed' || removal.status === 'unknown') {
      throw new ModelError(removal.status === 'unknown' ? 'unknown' : 'conflict',
        removal.error?.message ?? 'Check existing approvals for the uninstall request.');
    }
    if (removal.status !== 'pending_approval') throw new ModelError('unknown', 'Check existing approvals for the uninstall request.');
    return { result: { approvalId: removal.approvalId } };
  }
  const pinned = catalog.find(item => item.name === event.args.name);
  if (!pinned) throw new ModelError('not_found', 'Catalog application not found');
  if (inFlight.has(pinned.name)) throw new ModelError('conflict', 'Another Store action for this app is in progress. Refresh the catalog.');
  inFlight.add(pinned.name);
  try {
    if (event.id === 'install' || event.id === 'update') {
      const { commit } = event.args;
      if (typeof commit !== 'string' || !commitId.test(commit) || event.id === 'install' && commit !== pinned.commit) {
        throw new ModelError('invalid', 'The selected release changed. Refresh the catalog.');
      }
      const update = event.id === 'update' ? { moduleId: String(event.args.moduleId), activeHash: String(event.args.activeHash) } : undefined;
      return { result: { item: await install(pinned, { ...pinned, commit }, update) } };
    }
    const installed = (await listApps()).find(item => item.name === pinned.name);
    if (!installed?.activeHash) throw new ModelError('not_found', 'Installed catalog application not found');
    const app = { ...installed, activeHash: installed.activeHash };
    if (event.id === 'check-update') return { result: await checkUpdate(pinned, app) };
    if (event.args.moduleId !== app.id || event.args.activeHash !== app.activeHash) throw new ModelError('conflict', 'Installed version changed. Refresh the catalog.');
    if (event.id === 'workspace') return { result: await openWorkspace(pinned, app) };
    if (event.id === 'export') {
      const directory = `exports/${app.name}-${crypto.randomUUID()}`;
      const result = await exportActive(app, directory);
      return { result: { ...result, path: join(chrona.paths.content, directory) } };
    }
    if (event.id === 'update-notes') return { result: await updateNotes(pinned, app, String(event.args.commit)) };
    if (event.id === 'compare') return { result: { files: await compareActive(pinned, app, String(event.args.commit)) } };
    throw new ModelError('invalid', 'Unknown App Store action');
  } finally {
    inFlight.delete(pinned.name);
  }
});
