/**
 * Why a database URL's login looks like a default, or null when it doesn't (REQ-276, ASVS 5.0
 * 13.2.3). The compose file ships `relay:relay` for the local stack; a production deploy that keeps
 * it, or any login whose password is its user name or empty, is one guess away. The services warn
 * at start under production rather than refuse, so a local production-profile stack still runs.
 * Only the reason is returned, never the URL or the password.
 */
export function weakDatabaseCredential(databaseUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    return null;
  }
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  if (password === '') return 'no password in the URL';
  if (password === user) return 'password equals the user name';
  if (DEFAULT_PASSWORDS.has(password.toLowerCase())) return 'a default password';
  return null;
}

const DEFAULT_PASSWORDS = new Set(['relay', 'postgres', 'password', 'secret', 'change-me']);
