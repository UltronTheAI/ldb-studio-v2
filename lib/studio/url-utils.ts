/**
 * Utility functions for URL handling and connection string parameter parsing.
 * This module is safe to import in both client and server components.
 */

/**
 * Decodes a URL-provided connection parameter safely.
 *
 * NOTE: In standard database connection strings (e.g. liorandb://user:pass@host:port/db),
 * special characters in credentials (such as '@' as '%40', '#' as '%23', ':' as '%3A')
 * MUST remain percent-encoded so that the driver's URI parser can unambiguously
 * distinguish authority delimiters from credential values.
 *
 * Therefore, once a string begins with a valid URI scheme delimiter ("://"),
 * we must NEVER call decodeURIComponent on the entire URI.
 */
export function decodeConnectionParam(raw: string): string {
  if (!raw) return "";
  let current = raw.trim();

  // Strip enclosing single or double quotes
  if (
    (current.startsWith('"') && current.endsWith('"')) ||
    (current.startsWith("'") && current.endsWith("'"))
  ) {
    current = current.slice(1, -1).trim();
  }

  // If already a canonical URI with a scheme delimiter (e.g. "liorandb://", "mongodb://"),
  // return immediately without un-escaping credential percent-encodings!
  if (/^[a-zA-Z0-9+.-]+:\/\//i.test(current)) {
    return current;
  }

  // If the scheme itself is still percent-encoded (e.g. "liorandb%3A%2F%2F..."),
  // decode repeatedly ONLY until the scheme delimiter "://" is reached.
  for (let i = 0; i < 3; i++) {
    if (!current.includes("%")) break;
    try {
      const next = decodeURIComponent(current).trim();
      if (next === current) break;
      current = next;

      // Strip enclosing quotes again if they were URL-encoded
      if (
        (current.startsWith('"') && current.endsWith('"')) ||
        (current.startsWith("'") && current.endsWith("'"))
      ) {
        current = current.slice(1, -1).trim();
      }

      // Stop as soon as we have a valid URI scheme delimiter!
      if (/^[a-zA-Z0-9+.-]+:\/\//i.test(current)) {
        break;
      }
    } catch {
      break;
    }
  }

  return current;
}

export class ConnectionUriSyntaxError extends Error {
  readonly code = "CONNECTION_URI_CREDENTIAL_ENCODING_AMBIGUOUS";

  constructor() {
    super(
      "This connection URI contains an ambiguous or malformed credential. URL-encode reserved username and password characters (for example, %40 for @, %23 for #, and %25 for %) and try again.",
    );
    this.name = "ConnectionUriSyntaxError";
  }
}

function encodeCredentialPreservingPercentEncoding(value: string): string {
  let encoded = "";
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === "%" && /^[0-9A-Fa-f]{2}$/.test(value.slice(index + 1, index + 3))) {
      encoded += value.slice(index, index + 3);
      index += 2;
      continue;
    }
    encoded += encodeURIComponent(value[index]);
  }
  return encoded;
}

function isHostPort(value: string): boolean {
  return /^(?:\[[^\]]+\]|[^:/?#]+):\d+$/.test(value);
}

/**
 * Normalize only URI syntax. Credential percent-encoding is deliberately
 * preserved for the installed driver's single decode pass.
 */
export function normalizeConnectionUriSyntax(raw: string): string {
  let trimmed = decodeConnectionParam(raw);
  const schemeMatch = trimmed.match(/^(liorandb(?:\+https?)?):\/\//i);
  if (!schemeMatch) return trimmed;

  const authorityStart = schemeMatch[0].length;
  const remainder = trimmed.slice(authorityStart);
  let atIndex = -1;
  let authorityEnd = -1;

  // Find a structurally valid final authority separator. This permits raw
  // reserved characters in credentials when the endpoint after the final @
  // is unambiguous, while still rejecting strings with no valid endpoint.
  for (let index = remainder.lastIndexOf("@"); index >= 0; index = remainder.lastIndexOf("@", index - 1)) {
    const candidateHostPort = remainder.slice(index + 1).split(/[/?#]/, 1)[0];
    if (!isHostPort(candidateHostPort)) continue;
    atIndex = authorityStart + index;
    const suffixStart = remainder.slice(index + 1).search(/[/?#]/);
    authorityEnd = suffixStart < 0 ? trimmed.length : atIndex + 1 + suffixStart;
    break;
  }

  if (atIndex < 0) {
    // Preserve the older `username@password:host:port` input accepted by the
    // Studio connection form. Its separator is unambiguous only when the
    // legacy authority has the expected password/host/port shape.
    const legacySuffixStart = remainder.search(/[/?#]/);
    const legacyAuthorityEnd =
      legacySuffixStart < 0 ? trimmed.length : authorityStart + legacySuffixStart;
    const legacyAuthority = trimmed.slice(authorityStart, legacyAuthorityEnd);
    const legacyAtIndex = legacyAuthority.indexOf("@");
    if (legacyAtIndex < 0) {
      if (remainder.includes("@")) throw new ConnectionUriSyntaxError();
      return trimmed;
    }

    const legacyParts = legacyAuthority.slice(legacyAtIndex + 1).split(":");
    if (legacyParts.length !== 3 || !/^\d+$/.test(legacyParts[2])) {
      throw new ConnectionUriSyntaxError();
    }
    const username = legacyAuthority.slice(0, legacyAtIndex);
    const password = legacyParts[0];
    const host = legacyParts[1];
    const port = legacyParts[2];
    if (!username || !password || !host || !port) return trimmed;
    return `${trimmed.slice(0, authorityStart)}${encodeCredentialPreservingPercentEncoding(username)}:${encodeCredentialPreservingPercentEncoding(password)}@${host}:${port}${trimmed.slice(legacyAuthorityEnd)}`;
  }

  const authority = trimmed.slice(authorityStart, authorityEnd);
  const localAtIndex = authority.lastIndexOf("@");
  const userinfo = authority.slice(0, localAtIndex);

  // Accept the legacy username@password:host:port layout, but emit the
  // canonical username:password@host:port form without decoding credentials.
  if (userinfo.includes(":")) {
    const credentialSeparator = userinfo.indexOf(":");
    const username = userinfo.slice(0, credentialSeparator);
    const password = userinfo.slice(credentialSeparator + 1);
    const hostPort = authority.slice(localAtIndex + 1);
    return `${trimmed.slice(0, authorityStart)}${encodeCredentialPreservingPercentEncoding(username)}:${encodeCredentialPreservingPercentEncoding(password)}@${hostPort}${trimmed.slice(authorityEnd)}`;
  }

  const legacyAuthority = authority.slice(atIndex + 1);
  const passwordSeparator = legacyAuthority.indexOf(":");
  const portSeparator = legacyAuthority.lastIndexOf(":");
  if (
    passwordSeparator <= 0 ||
    portSeparator <= passwordSeparator + 1 ||
    portSeparator === legacyAuthority.length - 1
  ) {
    return trimmed;
  }

  const username = userinfo;
  const password = legacyAuthority.slice(0, passwordSeparator);
  const host = legacyAuthority.slice(passwordSeparator + 1, portSeparator);
  const port = legacyAuthority.slice(portSeparator + 1);
  if (!host || !/^\d+$/.test(port)) return trimmed;
  return `${trimmed.slice(0, authorityStart)}${encodeCredentialPreservingPercentEncoding(username)}:${encodeCredentialPreservingPercentEncoding(password)}@${host}:${port}${trimmed.slice(authorityEnd)}`;
}
