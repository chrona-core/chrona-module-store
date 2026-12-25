import { existsSync } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chrona, ModelError, on, readItems, type CallState } from 'chrona';
import { commitId, readCatalog, repositoryRelease, type HistoryMigration, type Offer, type Release, type Workspace } from './src/catalog';
import { ensureUpstream, fetchInstall, inspectRemote, workspaceRemote, workspaceState } from './src/repository';
import { customRelease, customReleases, githubAccess, githubVisibility, previewGitHub, previewPublication, previewPush, publish, publishedRemote, push, saveCustomRelease } from './src/github';
import { privateAccessUnavailable, privateGitToken, releaseToken } from './src/access';
import { cachedUpdate, checkUpdate, failedCheck, compareActive, exportActive, openWorkspace, updateNotes, type App } from './src/updates';
import { db, beginRequest, contentPath, workspace as storeWorkspace, observe, rememberReceipt, requestKey, preparationKey, requestMigration, requests, type Receipt, type Request } from './src/submissions';

const listApps = () => readItems<App>(chrona.call, 'modules.list');
const inFlight = new Set<string>();
const localCommit = (commit: string) => `material:${commit}`;
const materialRequest = (request: Request) => request.commitId.startsWith('material:');

async function localRelease(release: Release) {
  if (release.custom) return;
  for (const root of [process.env.CHRONA_MODULE_RESOURCES, process.env.CHRONA_BUNDLED_MODULE_RESOURCES]) {
    if (!root) continue;
    const dir = join(root, release.name);
    try {
      const stat = await lstat(dir);
      if (!stat.isDirectory()) throw new ModelError('invalid', `Invalid local release directory: ${release.name}`);
      return dir;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}
type Submission = { key: string; request?: Request; receipt?: Receipt; call?: CallState; stale?: boolean; diagnostic?: string };
const running = (call?: CallState) => call && ['queued', 'running', 'waiting'].includes(call.status);
const resumable = ({ request, receipt, call }: Submission) =>
  request?.submitterHash === chrona.self.hash && !request.callError && !receipt && !call ? request : undefined;

async function releases() {
  const { repository, blockers } = await chrona.call('modules.compatibility', { repository: true });
  if (blockers.length) throw new ModelError('unavailable', blockers.join(' '));
  if (repository !== undefined) return { catalog: repository.map(repositoryRelease), configured: true };
  const catalog = readCatalog(await Bun.file(join(chrona.paths.module, 'catalog.json')).json());
  const entries = await Promise.all(catalog.map(async release => {
    if (!release.unavailable) return release;
    try {
      if (await localRelease(release)) return { ...release, unavailable: undefined, unavailableEn: undefined };
    } catch (error) {
      console.error(JSON.stringify({ component: 'store', event: 'local_release_invalid', app: release.name, error: String(error) }));
    }
    return release;
  }));
  return { catalog: entries, configured: false };
}

async function savedSubmission(request: Request): Promise<Submission> {
  const observed = await observe(request);
  const { receipt } = observed;
  if (receipt?.state === 'rejected' && (request.baseline === null || !receipt.approvalId || receipt.activationFailed)) {
    // Only show bounded diagnostics for this exact candidate. A report may have aged out.
    const listing = await chrona.call('modules.list', { name: request.name, detail: true, limit: 1 }).catch(error => {
      console.error(JSON.stringify({ component: 'store', event: 'submission_diagnostic_failed', app: request.name, error: String(error) }));
      return undefined;
    });
    const app = listing?.items[0];
    if (app && app.id === receipt.member.moduleId && 'versions' in app) {
      const version = app.versions.find(v => v.hash === receipt.member.hash && v.status === 'rejected');
      return { key: request.key, ...observed, diagnostic: version?.errors?.[0] };
    }
  }
  return { key: request.key, ...observed };
}

async function installSubmission(release: Release, history: Request[], app?: App): Promise<Submission> {
  const action = release.package ? 'repository-install' : 'git-install';
  let saved: Request | undefined;
  for (const row of history) {
    if (row.baseline !== null) continue;
    if (row.url === release.repository && [release.commit, localCommit(release.commit)].includes(row.commitId)) {
      saved ??= row;
      continue;
    }
    // An unresolved install belongs to the app even when the catalog pin or source changes.
    const observed = await observe(row);
    if (row.callError || observed.receipt?.state === 'approved' || observed.receipt?.state === 'rejected') continue;
    return { key: row.key, ...observed, stale: observed.stale || !observed.receipt && !observed.call };
  }
  if (saved) {
    const observed = await savedSubmission(saved);
    if (observed.receipt?.state !== 'approved' || observed.receipt.member.moduleId === app?.id) return observed;
    return { key: requestKey([action, release.name, release.repository, release.commit, observed.receipt.member.moduleId]) };
  }
  return { key: requestKey([action, release.name, release.repository, release.commit]) };
}

async function updateSubmission(history: Request[], app: App, exactCommit?: string) {
  for (const row of history) {
    if (row.moduleId !== app.id || row.baseline !== app.activeHash) continue;
    const observed = await savedSubmission(row);
    if (observed.stale) return observed;
    if (!exactCommit || row.commitId === exactCommit || observed.receipt?.state === 'pending_approval' ||
      observed.receipt?.state === 'submitted' || !observed.receipt && !row.callError) return observed;
  }
  return undefined;
}

function submissionDetails({ request, receipt, call, stale, diagnostic }: Submission, app?: App): Offer['submission'] {
  if (!request) return undefined;
  const active = !!receipt && receipt.member.moduleId === app?.id && receipt.member.hash === app?.activeHash;
  return { commit: materialRequest(request) ? request.commitId.slice('material:'.length) : request.commitId, requestKey: request.key, admissionId: request.admissionId, receiptId: receipt?.receiptId, hash: receipt?.member.hash,
    ...(!stale && !active && receipt?.state==='pending_approval' && 'reviewReason' in receipt && typeof receipt.reviewReason==='string' ? {reviewReason:receipt.reviewReason} : {}),
    state: active ? 'active' : stale ? 'unconfirmed' : receipt?.state ?? (request.callError ? 'failed' : call?.status ?? 'unknown'), error: diagnostic ?? request.callError ?? call?.error };
}

function present(release: Release, apps: App[], submission: Submission = { key: '' }): Offer {
  const { name, title, titleZh, description, descriptionEn, category, categoryZh, icon, commit, requirements, requirementsEn, unavailable, unavailableEn } = release;
  const app = apps.find(row => row.name === name);
  const { receipt, call, request, stale } = submission;
  const removableModuleId = app?.activeHash && app.status !== 'migrating' ? app.id : undefined;
  const missing = release.requires.filter(dep => !apps.some(row => row.name === dep && row.status === 'active' && row.activeHash));
  let status: Offer['status'] = 'available';
  if (app?.activeHash && app.status === 'active') status = 'installed';
  else if (stale) status = 'unconfirmed';
  else if (receipt?.state === 'pending_approval') status = 'pending_approval';
  else if (receipt?.state === 'submitted' || running(call)) status = 'checking';
  else if (receipt?.state === 'rejected' || call?.status === 'failed' || request?.callError) status = 'rejected';
  else if (call || request && !receipt && !resumable(submission)) status = 'unconfirmed';
  else if (app?.activeHash) status = 'inactive';
  else if (unavailable) status = 'unavailable';
  const queue = status === 'available' ? db.query<{ state: Offer['queue'] }, [string, string]>(
    'SELECT state FROM selected_installs WHERE name=? AND revision=?').get(name, commit)?.state : undefined;
  return { scenes: release.scenes, notice: release.notice, noticeEn: release.noticeEn, queue, name, title, titleZh, description, descriptionEn, category, categoryZh, ...(icon ? { icon } : {}), commit, requirements, requirementsEn, unavailable, unavailableEn, missing, status,
    ...(release.package && { source: release.package.source, version: release.package.version,
      installedVersion: release.package.installedVersion, sha256: release.package.sha256 }),
    runtimeStatus: app?.status,
    ...(app?.activeHash && { installed: { id: app.id, hash: app.activeHash } }),
    ...(removableModuleId ? { removableModuleId, activeHash: app?.activeHash ?? undefined } : {}),
    ...(status === 'rejected' && !unavailable && app?.status === 'active' && !app.activeHash && request?.baseline === null &&
      receipt?.state === 'rejected' && receipt.member.moduleId === app.id && receipt.member.sourceCommit === commit
      ? { retryReceiptId: receipt.receiptId } : {}),
    submission: submissionDetails(submission, app),
    ...(!stale && receipt?.state === 'pending_approval' && receipt.approvalId ? { approvalId: receipt.approvalId } : {}) };
}

function presentUpdate(offer: Offer, submission: Submission, app: App): Offer {
  const { receipt, call, request } = submission;
  const result = { ...offer, submission: submissionDetails(submission, app) };
  if (submission.stale) return { ...result, update: 'unconfirmed' };
  if (receipt?.state === 'pending_approval' && receipt.approvalId) return { ...result, approvalId: receipt.approvalId };
  if (receipt?.state === 'submitted' || running(call)) return { ...result, status: 'checking' };
  if (receipt?.state === 'approved' && request?.commitId === offer.latestCommit) return { ...result, update: undefined };
  if (resumable(submission) && request?.commitId === offer.latestCommit) return result;
  if (receipt?.activationFailed && (!offer.latestCommit || offer.latestCommit === request?.commitId)) {
    if (offer.update === 'available') return { ...result, retryUpdateReceiptId: receipt.receiptId };
    return { ...result, update: 'activation_failed' };
  }
  if (offer.update === 'unavailable' && (request?.callError || receipt?.state === 'rejected')) return result;
  if (offer.latestCommit === request?.commitId || !receipt && !request?.callError) {
    if (receipt?.state === 'rejected') {
      if (!receipt.approvalId && offer.update === 'available') return result;
      return { ...result, update: receipt.approvalId ? 'not_approved' : 'validation_failed' };
    }
    if (request?.callError && offer.update === 'available') return result;
    if (request?.callError || call?.status === 'failed') return { ...result, update: 'submission_failed' };
    return { ...result, update: 'unconfirmed' };
  }
  return result;
}

const retryPrefix = 'store:retry:';
// A failed submission has no new receipt. Keep the original retry binding across attempts.
const retryBinding = (key: string) => key.startsWith(retryPrefix) ? key.slice(retryPrefix.length).split('/')[0] : undefined;
const stageName = (key: string) => key.startsWith(retryPrefix) ? requestKey([key]).replace('store:', 'git-') : key.replace('store:', 'git-');

type UpdateTarget = { moduleId: string; activeHash: string; prepare?: { web?: string } };
const installing = new Map<string, Promise<Offer>>();

async function install(pinned: Release, release: Release, update?: UpdateTarget, retryReceiptId?: string) {
  const current = installing.get(release.name);
  const pending = (current?.catch(() => undefined) ?? Promise.resolve()).then(() => submitRelease(pinned, release, update, retryReceiptId));
  installing.set(release.name, pending);
  try { return await pending; }
  finally { if (installing.get(release.name) === pending) installing.delete(release.name); }
}

async function submitRelease(pinned: Release, release: Release, update?: UpdateTarget, retryReceiptId?: string) {
  const apps = await listApps();
  const app = apps.find(row => row.name === release.name);
  const history = requests(pinned, { allInstalls: true });
  const installation = await installSubmission(pinned, history, app);
  let offer = present(pinned, apps, installation);
  const archive = release.package;
  let upstream = { url: release.repository, branch: archive ? '' : release.branch ?? 'main' };
  let key = installation.key;
  let request = resumable(installation);
  let migration: HistoryMigration | undefined;
  let migrationWorkspace: string | undefined;
  if (update) {
    if (!app || app.id !== update.moduleId || app.activeHash !== update.activeHash || app.status === 'migrating') {
      throw new ModelError('conflict', 'Installed version changed. Refresh the catalog.');
    }
    const prior = await updateSubmission(history, app, release.commit);
    const mode = preparationKey(update.prepare);
    if (prior && (prior.key.match(/\/prepare-.*$/)?.[0] ?? '') !== mode) {
      throw new ModelError('conflict', 'Resume the original update with the same target Web version.');
    }
    request = prior && resumable(prior);
    if (retryReceiptId && (prior?.request?.commitId !== release.commit || prior.receipt?.state !== 'rejected' ||
      !prior.receipt.activationFailed || prior.receipt.receiptId !== retryReceiptId)) {
      throw new ModelError('conflict', 'The failed update changed. Refresh the catalog.');
    }
    if (prior?.request?.commitId === release.commit && prior.receipt?.state === 'rejected' && !prior.receipt.approvalId) {
      retryReceiptId = prior.receipt.receiptId;
    }
    const failedKey = prior?.request?.callError && prior.request.commitId === release.commit && !prior.receipt ? prior.key : undefined;
    if (failedKey) retryReceiptId = retryBinding(failedKey);
    if (prior && !failedKey && !retryReceiptId && (!request || request.commitId !== release.commit)) {
      return presentUpdate({ ...offer, latestCommit: release.commit }, prior, app);
    }
    const checked = await checkUpdate(pinned, { ...app, activeHash: update.activeHash }, undefined, { prepare: !!update.prepare });
    if (checked.update !== 'available' || checked.latestCommit !== release.commit || !archive && !checked.workspace) {
      throw new ModelError('conflict', checked.updateError ?? 'The selected release or workspace changed. Check updates again.');
    }
    if (checked.workspace) {
      upstream = checked.workspace.upstream;
      migration = checked.historyMigration;
      migrationWorkspace = checked.workspace.repository;
    }
    offer = { ...offer, ...checked };
    const priorMigration = request && requestMigration(request.key);
    if (request && (request.url !== upstream.url || request.branch !== upstream.branch ||
      priorMigration?.from !== migration?.from || priorMigration?.to !== migration?.to)) {
      throw new ModelError('conflict', 'Official source changed. Check the original update receipt.');
    }
    const attempt = failedKey && requestKey(['retry-update', failedKey]);
    key = request?.key ?? (retryReceiptId ? retryPrefix + retryReceiptId + (attempt ? '/' + attempt.slice(-32) : '')
      : attempt || requestKey([archive ? 'repository-update' : 'git-update', release.name, upstream.url, release.commit, app.id, app.activeHash])) + mode;
    retryReceiptId = retryBinding(key);
  } else if (retryReceiptId) {
    if (retryReceiptId !== offer.retryReceiptId) throw new ModelError('conflict', 'Installation changed. Refresh the catalog.');
    key = retryPrefix + retryReceiptId;
  } else if (offer.status !== 'available') return offer;
  else if (request?.key.startsWith(retryPrefix)) retryReceiptId = request.key.slice(retryPrefix.length);
  if (!update?.prepare && offer.missing.length) throw new ModelError('invalid', `Required applications: ${offer.missing.join(', ')}`);
  if (!update && app && installation.receipt?.state === 'approved') {
    const result = await chrona.call('modules.enable', { moduleId: app.id, installHash: installation.receipt.member.hash,
      reason: 'Reinstall the retained release' }, { key: crypto.randomUUID() });
    if (result.status !== 'done') throw new ModelError('conflict', result.status === 'failed' ? result.error.message : 'Check the installation status.');
    return present(pinned, await listApps(), installation);
  }
  const stage = join(storeWorkspace, stageName(key));
  const dir = contentPath(stage);
  let settled = false;
  let submittedToChrona = false;
  try {
    if (!archive && !update && (!request || !existsSync(stage))) {
      // A saved request keeps its exact key and staging path even if a fetch must be repeated.
      if (!request) await rm(stage, { recursive: true, force: true });
      if (request && materialRequest(request)) throw new Error('The staged local release is missing. Check the original submission.');
      const local = request || retryReceiptId ? undefined : await localRelease(release);
      if (local) {
        await cp(local, stage, { recursive: true, verbatimSymlinks: true });
      } else {
        await mkdir(stage);
        try { await fetchInstall(stage, pinned, release.commit); }
        catch (error) { throw new ModelError('unavailable', error instanceof Error ? error.message : String(error)); }
      }
      if (local) release = { ...release, commit: localCommit(release.commit) };
    }
    if (!update && !request) {
      const local = archive?.manifest ?? (release.commit.startsWith('material:') ? JSON.parse(await readFile(join(stage, 'module.json'), 'utf8')) : undefined);
      const { candidate, blockers } = await chrona.call('modules.compatibility', local ? { manifest: local } : { git: { dir, commit: release.commit } });
      if ((local ?? candidate)?.name !== release.name) throw new ModelError('invalid', 'Candidate manifest name mismatch');
      if (blockers.length) throw new ModelError('conflict', blockers.join(' ').slice(0, 500));
    }
    const target = { name: release.name, moduleId: app?.id ?? null, expectedActiveHash: update?.activeHash ?? null };
    request ??= await beginRequest(release, target, upstream.url, upstream.branch, key, migration);
    if (migration && migrationWorkspace) {
      const { dirty, head } = await workspaceState(migrationWorkspace);
      if (dirty || head !== migration.from || !await ensureUpstream(migrationWorkspace, upstream, false)) {
        throw new ModelError('conflict', 'Local workspace or its upstream changed. Check updates again.');
      }
    }
    const bundled = materialRequest(request);
    const origin = archive ? `${archive.source} at ${archive.version} (SHA-256 ${archive.sha256})`
      : bundled ? 'host-provided material' : `${upstream.url} at ${release.commit}`;
    const item = { name: release.name, dir, intent: { ...(update?.prepare && { prepare: update.prepare }),
      changes: [`${update ? 'Update' : 'Install'} ${release.name} from ${origin}`],
      ...(update || retryReceiptId ? { requireApproval: true as const } : {}) } };
    submittedToChrona = true;
    const receipt = rememberReceipt(request, await chrona.call('modules.submit', {
      admissionId: request.admissionId,
      item: archive ? { ...item, repository: { source: archive.source, sha256: archive.sha256 } }
        : bundled ? item : { ...item, commit: release.commit, ...(retryReceiptId ? { retryReceiptId } : {}) },
    }, { key }));
    settled = true;
    const submitted = { key, request, receipt };
    return update && app ? presentUpdate(offer, submitted, app) : present(release, apps, submitted);
  } catch (error) {
    if (!request || !submittedToChrona) throw error;
    console.error(JSON.stringify({ component: 'store', event: 'submission_reply_failed', app: release.name, error: String(error) }));
    const submitted = await savedSubmission(request);
    return update && app ? presentUpdate(offer, submitted, app) : present(release, apps, submitted);
  } finally {
    // A timed-out submission may still be importing from Store's content.
    if (!archive && !update && (!request || settled)) {
      await rm(stage, { recursive: true, force: true }).catch(error => {
        console.error(JSON.stringify({ component: "store", event: "staging_cleanup_failed", app: release.name, error: String(error) }));
      });
    }
  }
}

async function suggestOrder(items: Offer[]) {
  const candidates = items.flatMap(item => item.candidateContracts && !item.approvalId && item.status === 'installed' &&
    (item.update === 'available' || item.update === 'unavailable') ? [item.candidateContracts] : []);
  if (candidates.length < 2) return;
  const { plan } = candidates.length <= 128 ? await chrona.call('modules.compatibility', { candidates }) : {};
  if (!plan) {
    for (const item of items) if (item.update === 'available') item.updateBlocked = true;
    return;
  }
  for (const item of items) {
    if (!item.candidateContracts) continue;
    if (item.update === 'available') {
      const order = plan.order.indexOf(item.name);
      if (order >= 0 && !plan.prerequisites[item.name]?.length) item.updateOrder = order;
      else {
        item.updateBlocked = true;
        item.updateError = plan.blocked.find(entry => entry.name === item.name)?.reasons.join(' ').slice(0, 450);
      }
      continue;
    }
    if (item.update !== 'unavailable') continue;
    const before = plan.prerequisites[item.name];
    const blocked = plan.blocked.find(entry => entry.name === item.name);
    if (before?.length) item.updateError = 'Update order / 更新顺序: ' + [...before, item.name].join(' → ');
    else if (blocked) item.updateError = 'No safe order / 没有安全顺序: ' + blocked.reasons.join(' ').slice(0, 450);
  }
}

async function catalogOffer(release: Release, apps: App[]) {
  const app = apps.find(row => row.name === release.name);
  let offer: Offer | undefined;
  try {
    const history = requests(release, { allInstalls: true });
    offer = present(release, apps, release.commit ? await installSubmission(release, history, app) : undefined);
    if (!app?.activeHash || app.status === 'migrating') return offer;
    const pending = await updateSubmission(history, app);
    const check = await cachedUpdate(release, { ...app, activeHash: app.activeHash });
    if (pending) return presentUpdate({ ...offer, ...check }, pending, app);
    const self = app.id === chrona.self.moduleId;
    const lastUpdate = history.find(row => {
      if (row.moduleId !== app.id || row.baseline === null) return false;
      const saved = row.receiptJson ? JSON.parse(row.receiptJson) as Receipt : undefined;
      return saved?.member.hash === app.activeHash || (self && row.submitterHash !== chrona.self.hash &&
        !row.callError && saved?.state !== 'rejected');
    });
    const submission = lastUpdate && submissionDetails(await savedSubmission(lastUpdate), app);
    const update = self && submission?.state === 'active' && ['unchecked', 'current'].includes(check.update) ? 'updated' : check.update;
    return { ...offer, ...check, update, ...(submission ? { submission } : {}) } satisfies Offer;
  } catch (error) {
    console.error(JSON.stringify({ component: 'store', event: 'catalog_status_failed', app: release.name, error: String(error) }));
    offer ??= present(release, apps);
    return app?.activeHash ? { ...offer, update: 'unconfirmed' } as const : { ...offer, status: 'unconfirmed' } as const;
  }
}

async function resolveCustom(app: App, known?: Release, discoverBranch = false): Promise<{
  release: Release; workspace?: Workspace; discoveredHead?: string;
}> {
  if (known || !app.activeHash) return { release: known ?? customRelease(app) };
  const workspace = await openWorkspace(customRelease(app), { ...app, activeHash: app.activeHash }, false);
  const remote = workspace.origin === 'host' ? workspace.upstream : await workspaceRemote(workspace.repository) ?? publishedRemote(app.id);
  const release = customRelease(app, remote);
  let discoveredHead: string | undefined;
  if (discoverBranch && release.repository && !release.branch) {
    const stage = await mkdtemp(join(storeWorkspace, 'store-remote-'));
    try {
      const head = await inspectRemote(stage, release.repository, await releaseToken(release));
      release.branch = head.branch;
      discoveredHead = head.commit;
    } finally { await rm(stage, { recursive: true, force: true }); }
  }
  if (release.repository && !workspace.origin) {
    workspace.upstream = { url: release.repository, branch: release.branch ?? 'main' };
    workspace.origin = 'configured';
  }
  return { release, workspace, discoveredHead };
}

const wakeQueue = (delay: number) => chrona.call('timers.set', { id: 'selected-installs',
  schedule: { kind: 'at', at: new Date(Date.now() + delay).toISOString() } });

async function queueSelected(catalog: Release[], items: { name: string; commit: string }[]) {
  const apps = await listApps();
  if (!items.length || items.length > 20) throw new ModelError('invalid', 'Invalid selection size');
  const selected = new Set(items.map(item => item.name));
  const queued: typeof items = [];
  for (const item of items) {
    const release = catalog.find(entry => entry.name === item.name && entry.commit === item.commit && entry.scenes && !entry.unavailable);
    const offer = release && await catalogOffer(release, apps);
    if (!offer || offer.missing.some(dep => !selected.has(dep))) {
      throw new ModelError('conflict', 'The selection or its dependencies changed. Refresh the catalog.');
    }
    if (offer.status === 'available') queued.push(item);
  }
  db.transaction(() => {
    for (const { name, commit } of queued) db.run(`INSERT INTO selected_installs (name, revision, state) VALUES (?, ?, 'queued')
      ON CONFLICT(name) DO UPDATE SET revision=excluded.revision, state='queued'
      WHERE selected_installs.revision<>excluded.revision`, [name, commit]);
  })();
  await wakeQueue(1500);
  return { accepted: true };
}

on('timer', async event => {
  if (event.id !== 'selected-installs') throw new Error('Unknown Store timer');
  const { catalog } = await releases(), apps = await listApps();
  const rows = db.query<{ name: string; revision: string }, []>("SELECT name, revision FROM selected_installs WHERE state IN ('queued','waiting')").all();
  let waiting = false;
  for (const { name, revision } of rows) {
    const set = (state: string) => db.run('UPDATE selected_installs SET state=? WHERE name=? AND revision=?', [state, name, revision]);
    const release = catalog.find(item => item.name === name && item.commit === revision && item.scenes && !item.unavailable);
    if (!release) { set('blocked'); continue; }
    try {
      const offer = await catalogOffer(release, apps);
      if (offer.status !== 'available') { set('submitted'); continue; }
      if (offer.missing.length) {
        const dependencies = await Promise.all(offer.missing.map(async dep => {
          const item = catalog.find(candidate => candidate.name === dep);
          return item && await catalogOffer(item, apps);
        }));
        if (dependencies.some(dep => !dep || !['checking', 'pending_approval'].includes(dep.status) && !rows.some(row => row.name === dep.name))) set('blocked');
        else { set('waiting'); waiting = true; }
        continue;
      }
      await install(release, release);
      set('submitted');
    } catch (error) {
      console.error(JSON.stringify({ component: 'store', event: 'selected_install_failed', app: name, error: String(error) }));
      set('failed');
    }
  }
  if (waiting) await wakeQueue(60_000);
  return { result: { waiting } };
});

const storeTools = ['install-selected', 'kernel-update', 'catalog', 'install', 'uninstall', 'check-update', 'update', 'update-notes', 'compare', 'export', 'workspace',
  'preview-github', 'install-github', 'preview-publish', 'publish'];

on('register', async () => {
  const web = chrona.dependencies.web;
  if (!web) throw new Error('App Store requires Web');
  const meta = await Bun.file(join(chrona.paths.module, 'meta.json')).json();
  const assets = { javascript: await Bun.file(join(chrona.paths.module, 'dist/page.js')).text(), css: await Bun.file(join(chrona.paths.module, 'dist/page.css')).text() };
  await chrona.call({ moduleId: web, tool: 'page-set' }, {
    id: 'main', title: meta.title, description: meta.descriptionEn, ...('icon' in meta ? { icon: meta.icon } : {}),
    localizations: { 'zh-CN': { title: meta.titleZh, description: meta.description } },
    layout: 'document', match: { slot: 'apps.tab' }, props: { showAppStatus: true }, tools: storeTools, ...assets,
  });
  await chrona.call({ moduleId: web, tool: 'page-set' }, {
    id: 'library', title: 'My apps', localizations: { 'zh-CN': { title: '我的应用' } },
    layout: 'document', match: { slot: 'apps.home' }, props: { library: true, showAppStatus: true }, tools: storeTools, ...assets,
  });
  return {};
});

on('tool', async event => {
  const caller = event.caller;
  // Web's authenticated owner routes use the identity of the approved Web application.
  if (caller?.kind !== 'owner' && !(caller?.kind === 'module' && caller.moduleId === chrona.dependencies.web)) {
    throw new ModelError('forbidden', 'App Store actions require the owner or the registered Web app');
  }
  if (event.id === 'kernel-update') {
    const { action, digest } = event.args;
    if (action === 'check' || action === 'status' || action === 'cancel') return { result: await chrona.call('settings.kernel-update', { action }) };
    if ((action === 'apply' || action === 'download') && typeof digest === 'string') {
      return { result: await chrona.call('settings.kernel-update', { action, digest }) };
    }
    throw new ModelError('invalid', 'Select an exact kernel release');
  }
  if (event.id === 'uninstall') {
    const { moduleId } = event.args;
    const installed = (await listApps()).find(app => app.id === moduleId);
    if (!installed?.activeHash) {
      throw new ModelError('not_found', 'Installed application not found. Refresh the catalog.');
    }
    if (!event.call?.id) throw new ModelError('invalid', 'Uninstall requires a tracked request');
    const removal = await chrona.call('modules.remove', { moduleId: installed.id, reason: 'Uninstall requested through App Store' },
      { key: `store:uninstall:${event.call.id}` });
    if (removal.status !== 'done') {
      throw new ModelError(removal.status === 'failed' ? 'conflict' : 'unknown',
        'error' in removal && removal.error ? removal.error.message : 'Refresh the catalog to check the uninstall result.');
    }
    return { result: { moduleId: installed.id } };
  }
  if (event.id === 'catalog' && event.args.library === true && event.args.baseOnly === true) {
    const apps = await listApps();
    return { result: { items: apps.filter(app => app.activeHash).map(app => present(customRelease(app), apps)) } };
  }
  const { catalog, configured } = await releases().catch(error => {
    console.error(JSON.stringify({ component: 'store', event: 'catalog_read_failed', error: String(error) }));
    throw new ModelError('unavailable', 'Cannot read the application catalog');
  });
  const custom = configured && event.id === 'catalog' ? [] : customReleases();
  if (event.id === 'settings') {
    return { result: { version: 1, values: {}, managedCredentials: ['store_github_read', githubAccess], sections: [{
      id: 'github', title: 'GitHub', fields: await Promise.all([
        ...(catalog.some(entry => entry.private) ? [{ name: 'store_github_read', label: 'Private catalog read-only token' }] : []),
        { name: githubAccess, label: 'GitHub access token' },
      ].map(async secret => ({ key: secret.name, kind: 'secret', label: secret.label, secretName: secret.name, secretField: 'pat', configured: Boolean(await privateGitToken(secret.name)) }))),
    }] } };
  }
  if (event.id === 'install-selected') return { result: await queueSelected(catalog, event.args.items as { name: string; commit: string }[]) };
  if (event.id === 'catalog') {
    const apps = await listApps();
    const privateAccess = catalog.some(release => release.private) && Boolean(await privateGitToken());
    const known = event.args.official === true ? catalog : [...catalog, ...custom.filter(release => !catalog.some(item => item.name === release.name))];
    const entries = event.args.library === true
      ? apps.filter(app => app.activeHash).map(app => known.find(item => item.name === app.name) ?? customRelease(app))
      : await Promise.all(known.map(async release => release.private && !privateAccess && !await localRelease(release)
        ? { ...release, ...privateAccessUnavailable } : release));
    const items = event.args.baseOnly === true ? entries.map(release => present(release, apps))
      : await Promise.all(entries.map(release => configured && !release.package ? present(release, apps) : catalogOffer(release, apps)));
    if (!event.args.baseOnly) await suggestOrder(items);
    return { result: { items } };
  }
  if (event.id === 'preview-github') return { result: await previewGitHub(String(event.args.url)) };
  if (event.id === 'install-github') {
    const release = await previewGitHub(String(event.args.url), String(event.args.commit));
    if (catalog.some(item => item.name === release.name)) throw new ModelError('conflict', 'Install this official module from its catalog card');
    const existing = custom.find(item => item.name === release.name);
    if (existing && existing.repository !== release.repository) throw new ModelError('conflict', 'This application name is registered to another GitHub repository');
    if (inFlight.has(release.name)) throw new ModelError('conflict', 'Another Store action for this app is in progress');
    inFlight.add(release.name);
    try {
      if ((await listApps()).some(app => app.name === release.name && app.activeHash)) throw new ModelError('conflict', 'This application is already installed');
      saveCustomRelease(release);
      return { result: { item: await install(release, release) } };
    } finally { inFlight.delete(release.name); }
  }
  const installedApp = (await listApps()).find(item => item.name === event.args.name);
  const official = catalog.find(item => item.name === event.args.name);
  if (configured && !official && ['install', 'check-update', 'update', 'update-notes', 'compare'].includes(event.id)) {
    throw new ModelError('not_found', 'Application not found in the configured source');
  }
  if (official?.package && ['compare', 'update-notes', 'workspace'].includes(event.id)) {
    throw new ModelError('invalid', 'The selected package has no Git history');
  }
  const name = official?.name ?? installedApp?.name;
  if (!name) throw new ModelError('not_found', 'Application not found');
  if (inFlight.has(name)) throw new ModelError('conflict', 'Another Store action for this app is in progress. Refresh the catalog.');
  inFlight.add(name);
  try {
    const known = custom.find(item => item.name === name);
    if (event.id === 'check-update') {
      if (!installedApp?.activeHash) throw new ModelError('not_found', 'Installed catalog application not found');
      const app = { ...installedApp, activeHash: installedApp.activeHash };
      try {
        const resolved = await resolveCustom(app, official ?? known, true);
        return { result: await checkUpdate(resolved.release, app, undefined, resolved) };
      } catch (error) {
        return { result: failedCheck(app, error) };
      }
    }
    const selection = event.id === 'install' || event.id === 'update';
    const commit = typeof event.args.commit === 'string' ? event.args.commit : '';
    if (selection && (official?.package ? commit !== official.commit : !commitId.test(commit))) {
      throw new ModelError('invalid', 'The selected release changed. Refresh the catalog.');
    }
    const pinned = official ?? (await resolveCustom(installedApp!, known, ['update', 'preview-publish', 'publish'].includes(event.id))).release;
    if (selection) {
      if (event.id === 'install' && commit !== pinned.commit) {
        throw new ModelError('invalid', 'The selected release changed. Refresh the catalog.');
      }
      const update = event.id === 'update' ? { moduleId: String(event.args.moduleId), activeHash: String(event.args.activeHash),
        prepare: event.args.prepare as UpdateTarget['prepare'] } : undefined;
      return { result: { item: await install(pinned, { ...pinned, commit }, update,
        typeof event.args.retryReceiptId === 'string' ? event.args.retryReceiptId : undefined) } };
    }
    const installed = installedApp;
    if (!installed?.activeHash) throw new ModelError('not_found', 'Installed catalog application not found');
    const app = { ...installed, activeHash: installed.activeHash };
    if (event.args.moduleId !== app.id || event.args.activeHash !== app.activeHash) throw new ModelError('conflict', 'Installed version changed. Refresh the catalog.');
    if (event.id === 'preview-publish' || event.id === 'publish') {
      if (!pinned.custom) throw new ModelError('conflict', 'Publish is available for local and custom applications');
      const workspace = await openWorkspace(pinned, app, false);
      const { repository, sourceCommit, upstream } = workspace;
      if (event.id === 'preview-publish') return { result: pinned.repository
        ? await previewPush(pinned, workspace) : await previewPublication(repository, sourceCommit) };
      if (event.args.commit !== sourceCommit) throw new ModelError('conflict', 'Approved source changed. Preview it again');
      if (pinned.repository) {
        const result = await push(pinned, workspace, { url: String(event.args.url), branch: String(event.args.branch) }, String(event.args.before));
        await checkUpdate(pinned, app, await githubVisibility(result.url));
        return { result };
      }
      if (event.args.url || typeof event.args.repositoryName !== 'string' || typeof event.args.private !== 'boolean') {
        throw new ModelError('conflict', 'Choose a repository name and visibility, then preview again');
      }
      const result = await publish(app, repository, sourceCommit, event.args.repositoryName, event.args.private);
      const released = customRelease(app, { ...upstream, url: result.url, branch: 'main' });
      await checkUpdate(released, app, event.args.private ? 'github-private' : 'github-public');
      return { result };
    }
    if (event.id === 'workspace') return { result: await openWorkspace(pinned, app) };
    if (event.id === 'export') {
      const directory = contentPath(join(storeWorkspace, 'exports', app.name + '-' + crypto.randomUUID()));
      const result = await exportActive(app, directory);
      return { result: { ...result, path: join(chrona.paths.content, directory) } };
    }
    if (event.id === 'update-notes') return { result: await updateNotes(pinned, app, String(event.args.commit)) };
    if (event.id === 'compare') return { result: { files: await compareActive(pinned, app, String(event.args.commit)) } };
    throw new ModelError('invalid', 'Unknown App Store action');
  } finally {
    inFlight.delete(name);
  }
});
