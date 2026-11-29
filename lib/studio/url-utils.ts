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

function validateCredentialPercentEncoding(value: string): void {
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] !== "%") continue;
    if (!/^[0-9A-Fa-f]{2}$/.test(value.slice(index + 1, index + 3))) {
      throw new ConnectionUriSyntaxError();
    }
    index += 2;
  }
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
  const authorityRemainder = trimmed.slice(authorityStart);
  const suffixStart = authorityRemainder.search(/[/?#]/);
  const authorityEnd = suffixStart < 0 ? trimmed.length : authorityStart + suffixStart;
  const firstAt = trimmed.indexOf("@", authorityStart);

  // A reserved delimiter before the authority separator is necessarily an
  // ambiguous plain credential. Require its URL-encoded form instead.
  if (firstAt >= 0 && firstAt > authorityEnd) {
    throw new ConnectionUriSyntaxError();
  }

  const authority = trimmed.slice(authorityStart, authorityEnd);
  const atIndex = authority.lastIndexOf("@");
  if (atIndex < 0) return trimmed;
  if (atIndex !== authority.indexOf("@")) {
    throw new ConnectionUriSyntaxError();
  }

  const userinfo = authority.slice(0, atIndex);
  validateCredentialPercentEncoding(userinfo);

  // Accept the legacy username@password:host:port layout, but emit the
  // canonical username:password@host:port form without decoding credentials.
  if (userinfo.includes(":")) return trimmed;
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
  return `${trimmed.slice(0, authorityStart)}${username}:${password}@${host}:${port}${trimmed.slice(authorityEnd)}`;
}
