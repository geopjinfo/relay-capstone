/**
 * A browser link to a file at a commit (REQ-504), for the hosts whose layout is known. Other
 * hosts get null rather than a guessed link that might 404.
 */
export function gitFileUrl(repository: string, commit: string, path: string): string | null {
  let url: URL;
  try {
    url = new URL(repository.replace(/\/+$/, '').replace(/\.git$/, ''));
  } catch {
    return null;
  }
  const base = `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  const file = path.split('/').map(encodeURIComponent).join('/');
  if (url.hostname === 'github.com') return `${base}/blob/${commit}/${file}`;
  if (url.hostname === 'gitlab.com') return `${base}/-/blob/${commit}/${file}`;
  return null;
}
