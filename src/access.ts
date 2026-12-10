import { chrona, ModelError } from 'chrona';
import type { Release } from './catalog';

export const privateAccessUnavailable = {
  unavailable: '请先在商店设置中配置此 GitHub 私有仓库的只读凭据。',
  unavailableEn: 'Configure a read-only credential for this private GitHub repository in Store settings.',
};

export async function privateGitToken(name = 'store_github_read') {
  try { return (await chrona.secret({ name })).value.pat?.trim() || undefined; }
  catch (error) {
    if (!(error instanceof ModelError) || error.code !== 'unavailable' || error.message !== 'Secret not configured') throw error;
    console.error(JSON.stringify({ component: 'store', event: 'private_repository_credential_missing' }));
    return undefined;
  }
}

export async function releaseToken(release: Release, url = release.repository) {
  if (url !== release.repository) return undefined;
  if (release.custom) return githubUrl(url) ? privateGitToken('store_github') : undefined;
  if (!release.private) return undefined;
  const token = await privateGitToken();
  if (!token) throw new ModelError('unavailable', privateAccessUnavailable.unavailableEn);
  return token;
}

export function githubUrl(value: string) {
  const match = /^https:\/\/github\.com\/([a-z\d][a-z\d-]{0,38})\/([a-z\d_.-]{1,100})$/i.exec(value.replace(/\.git$/, ''));
  if (!match || match[2] === '.' || match[2] === '..') return undefined;
  return { owner: match[1]!, name: match[2]!, url: `https://github.com/${match[1]}/${match[2]}` };
}
