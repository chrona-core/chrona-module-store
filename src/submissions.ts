import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { chrona, ModelError, type ChronaCalls } from 'chrona';
import type { Release } from './catalog';

export type Receipt = ChronaCalls['modules.receipt']['output'];
export type Target = ChronaCalls['modules.admit']['args']['target'];
export type Request = { key: string; submitterHash: string; name: string; url: string; branch: string; commitId: string;
  moduleId: string | null; baseline: string | null; admissionId: string; receiptJson: string | null; callError: string | null };

export const db = new Database(join(chrona.paths.data, 'official-material.sqlite'));
db.exec(`CREATE TABLE IF NOT EXISTS git_submissions (
  key TEXT PRIMARY KEY, submitterHash TEXT NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL, branch TEXT NOT NULL,
  commitId TEXT NOT NULL, moduleId TEXT, baseline TEXT, admissionId TEXT NOT NULL, receiptJson TEXT, callError TEXT
);
CREATE INDEX IF NOT EXISTS git_submissions_name ON git_submissions(name);`);

export const requestKey = (parts: unknown[]) => `store:${createHash('sha256').update(JSON.stringify([chrona.self.hash, ...parts])).digest('hex')}`;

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

export function requests(release: Release) {
  return db.query<Request, [string]>('SELECT * FROM git_submissions WHERE name=? ORDER BY rowid DESC').all(release.name);
}

export async function beginRequest(release: Release, target: Target, url: string, branch: string, key: string) {
  const admissionId = await admit(target, `admit:${key}`);
  const request: Request = { key, submitterHash: chrona.self.hash, name: release.name, url, branch, commitId: release.commit,
    moduleId: target.moduleId, baseline: target.expectedActiveHash, admissionId, receiptJson: null, callError: null };
  db.query(`INSERT INTO git_submissions (key, submitterHash, name, url, branch, commitId, moduleId, baseline, admissionId)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(key, request.submitterHash, request.name, url, branch, request.commitId,
      request.moduleId, request.baseline, admissionId);
  return request;
}

export function rememberReceipt(request: Request, receipt: Receipt) {
  const member = receipt.member;
  if (receipt.requestKey !== request.key || receipt.admissionId !== request.admissionId ||
    receipt.submitter.moduleId !== chrona.self.moduleId || receipt.submitter.hash !== request.submitterHash ||
    member.name !== request.name || (request.moduleId !== null && member.moduleId !== request.moduleId) ||
    member.expectedActiveHash !== request.baseline ||
    member.sourceCommit !== (request.commitId.startsWith('material:') ? undefined : request.commitId)) {
    throw new ModelError('conflict', 'Submission receipt does not match the selected Git commit and baseline');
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
  if (saved?.state === 'approved' || saved?.state === 'rejected' || request.callError) {
    return { request, receipt: saved };
  }
  // Routed lookups require the exact Store version that submitted the candidate.
  if (request.submitterHash !== chrona.self.hash) return { request, receipt: saved, stale: true };
  const receipt = await existingReceipt(request.key, request.admissionId, saved?.receiptId);
  if (receipt) return { request, receipt: rememberReceipt(request, receipt) };
  const call = await callStatus(request.key);
  if (call?.status === 'failed') {
    const error = call.error ?? 'The Chrona submission failed before a candidate receipt was created.';
    db.query('UPDATE git_submissions SET callError=? WHERE key=?').run(error, request.key);
    request.callError = error;
  }
  return { request, receipt: saved, call };
}
