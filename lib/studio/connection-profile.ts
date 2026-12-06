import { normalizeConnectionUriSyntax } from "./url-utils";

/**
 * Store only a passwordless connection profile in browser storage. The active
 * credential remains in the encrypted server-side Studio session; reconnects
 * from a saved profile require password re-entry.
 */
export function sanitizeSavedConnectionUri(uri: string): string {
  const syntaxUri = normalizeConnectionUriSyntax(uri);
  const legacyMatch = syntaxUri.match(
    /^(liorandb(?:\+https?)?:\/\/)([^@/?#]+)@([^:/?#]+):([^:/?#]+):(\d+)(.*)$/i,
  );
  const normalizedUri = legacyMatch
    ? `${legacyMatch[1]}${legacyMatch[2]}:${legacyMatch[3]}@${legacyMatch[4]}:${legacyMatch[5]}${legacyMatch[6]}`
    : syntaxUri;

  const parsed = new URL(normalizedUri);
  parsed.password = "";
  return parsed.toString();
}
