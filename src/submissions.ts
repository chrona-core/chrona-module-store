import { storage } from 'chrona/storage';
import { createHash } from 'node:crypto';
import { relative, sep } from 'node:path';
import { chrona, ModelError, type ChronaCalls } from 'chrona';
import { commitId, type HistoryMigration, type Release } from './catalog';

export type Receipt = ChronaCalls['modules.receipt']['output'];
export type Target = ChronaCalls['modules.admit']['args']['target'];
export type Request = { key: string; submitterHash: string; name: string; url: string; branch: string; commitId: string;
  moduleId: string | null; baseline: string | null; admissionId: string; receiptJson: string | null; callError: string | null };

export const db = storage.resource('submissions', 'sqlite')();
export const workspace = storage.resource('workspace', 'tree');
export const contentPath = (path: string) => relative(chrona.paths.content, path).split(sep).join('/');
db.exec(`CREATE TABLE IF NOT EXISTS selected_installs (name TEXT PRIMARY KEY, revision TEXT NOT NULL, state TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS git_submissions (
  key TEXT PRIMARY KEY, submitterHash TEXT NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL, branch TEXT NOT NULL,
  commitId TEXT NOT NULL, moduleId TEXT, baseline TEXT, admissionId TEXT NOT NULL, receiptJson TEXT, callError TEXT
);
CREATE INDEX IF NOT EXISTS git_submissions_name ON git_submissions(name);
CREATE TABLE IF NOT EXISTS git_history_migrations (
  requestKey TEXT PRIMARY KEY, oldCommit TEXT NOT NULL, newBase TEXT NOT NULL, activated INTEGER NOT NULL DEFAULT 0
);`);

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const requestKey = (parts: unknown[]) => `store:${digest([chrona.self.hash, ...parts])}`;
export const preparationKey = (prepare?: { web?: string }) => prepare ? '/prepare-' + digest(prepare).slice(-32) : '';

export async function admit(target: Target, key: string) {
  return (await chrona.call('modules.admit', {
    submitter: { moduleId: chrona.self.moduleId, hash: chrona.self.hash }, target,
  }, { key })).admissionId;
}

export async function existingReceipt(key: string, admissionId?: string, receiptId?: string) {
  try {
    return await chrona.call('modules.receipt', receiptId ? { receiptId } : { requestKey: key, ...(admissionId ? { admissionId } : {}) });
  } catch (error) {
    if (error instanceof ModelError && error.code === 'not_found') return undefined;
    throw error;
  }
}

export async function callStatus(key: string) {
  try {
    return await chrona.callStatus({ target: 'modules.submit', key });
  } catch (error) {
    if (error instanceof ModelError && error.code === 'not_found') return undefined;
    throw error;
  }
}

export function requests(release: Release, { allInstalls = false } = {}) {
  return db.query<Request, [string]>('SELECT * FROM git_submissions WHERE name=? ORDER BY rowid DESC').all(release.name)
    .filter(row => allInstalls && row.baseline === null || row.commitId.startsWith('repository:') === !!release.package);
}

export function requestMigration(key: string) {
  return db.query<HistoryMigration, [string]>('SELECT oldCommit AS "from", newBase AS "to" FROM git_history_migrations WHERE requestKey=?').get(key);
}

export function migrationsFromWorkspaceHead(name: string, moduleId: string, url: string, branch: string, head: string) {
  return db.query<Request & { activated: number }, [string, string, string, string, string]>(`SELECT s.*, m.activated FROM git_history_migrations m
    JOIN git_submissions s ON s.key=m.requestKey
    WHERE s.name=? AND s.moduleId=? AND s.url=? AND s.branch=? AND m.oldCommit=?
      AND s.receiptJson IS NOT NULL AND s.callError IS NULL ORDER BY s.rowid DESC`).all(name, moduleId, url, branch, head);
}

export function confirmActivatedMigration(key: string) {
  db.query('UPDATE git_history_migrations SET activated=1 WHERE requestKey=?').run(key);
}

export async function beginRequest(release: Release, target: Target, url: string, branch: string, key: string, migration?: HistoryMigration) {
  const admissionId = await admit(target, `admit:${key}`);
  const request: Request = { key, submitterHash: chrona.self.hash, name: release.name, url, branch, commitId: release.commit,
    moduleId: target.moduleId, baseline: target.expectedActiveHash, admissionId, receiptJson: null, callError: null };
  db.transaction(() => {
    db.query(`INSERT INTO git_submissions (key, submitterHash, name, url, branch, commitId, moduleId, baseline, admissionId)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(key, request.submitterHash, request.name, url, branch, request.commitId,
        request.moduleId, request.baseline, admissionId);
    if (migration) db.query('INSERT INTO git_history_migrations (requestKey, oldCommit, newBase) VALUES (?, ?, ?)').run(key, migration.from, migration.to);
  })();
  return request;
}

export function rememberReceipt(request: Request, receipt: Receipt) {
  const member = receipt.member;
  if (receipt.requestKey !== request.key || receipt.admissionId !== request.admissionId ||
    receipt.submitter.moduleId !== chrona.self.moduleId || receipt.submitter.hash !== request.submitterHash ||
    member.name !== request.name || (request.moduleId !== null && member.moduleId !== request.moduleId) ||
    member.expectedActiveHash !== request.baseline ||
    member.sourceCommit !== (commitId.test(request.commitId) ? request.commitId : undefined)) {
    throw new ModelError('conflict', 'Submission receipt does not match the selected release and baseline');
  }
  const json = JSON.stringify(receipt);
  if (request.receiptJson !== json) {
    db.query('UPDATE git_submissions SET receiptJson=? WHERE key=?').run(json, request.key);
    request.receiptJson = json;
  }
  return receipt;
}

export async function observe(request: Request) {
  const saved = request.receiptJson ? JSON.parse(request.receiptJson) as Receipt : undefined;
  if (saved?.state === 'approved' || request.callError) return { request, receipt: saved };
  if (saved?.state === 'rejected' && (!request.baseline || !saved.approvalId || saved.activationFailed)) {
    return { request, receipt: rememberReceipt(request, saved) };
  }
  const historical = request.submitterHash !== chrona.self.hash;
  if (historical && !saved?.receiptId && !request.admissionId) {
    return { request, receipt: saved, stale: true };
  }
  const receipt = await existingReceipt(request.key, request.admissionId, saved?.receiptId);
  if (receipt) return { request, receipt: rememberReceipt(request, receipt) };
  // Invocation status is scoped to the current caller, unlike a fixed receipt.
  if (historical || saved) return { request, receipt: saved, stale: true };
  const call = await callStatus(request.key);
  if (call?.status === 'failed') {
    const error = call.error ?? 'The Chrona submission failed before a candidate receipt was created.';
    db.query('UPDATE git_submissions SET callError=? WHERE key=?').run(error, request.key);
    request.callError = error;
  }
  return { request, receipt: saved, call };
}
