import { chrona, ModelError } from 'chrona';
import type { Release } from './catalog';

export const privateAccessUnavailable = {
  unavailable: '请先在商店设置中配置此 GitHub 私有仓库的只读凭据。',
  unavailableEn: 'Configure a read-only credential for this private GitHub repository in Store settings.',
};

export async function privateGitToken() {
  try { return (await chrona.secret({ name: 'store_github_read' })).value.pat?.trim() || undefined; }
  catch (error) {
    if (!(error instanceof ModelError) || error.code !== 'unavailable' || error.message !== 'Secret not configured') throw error;
    console.error(JSON.stringify({ component: 'store', event: 'private_repository_credential_missing' }));
    return undefined;
  }
}

export async function releaseToken(release: Release, url = release.repository) {
  if (!release.private || url !== release.repository) return undefined;
  const token = await privateGitToken();
  if (!token) throw new ModelError('unavailable', privateAccessUnavailable.unavailableEn);
  return token;
}
