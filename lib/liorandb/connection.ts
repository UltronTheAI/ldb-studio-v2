import { isIP } from "node:net";
import {
  ConfigurationError,
  parseConnectionString,
  type ImmutableMongoClientConfig,
} from "@liorandb/driver";
import { LocalTargetNotReachableError, ProhibitedTargetError } from "./errors";
import { decodeConnectionParam } from "../studio/url-utils";

export type ConnectionTargetType =
  | "local-loopback"
  | "cloud-metadata"
  | "private-network"
  | "remote";

export interface SanitizedConnectionMetadata {
  readonly host: string;
  readonly port: number;
  readonly database: string | null;
  readonly protocol: string;
  readonly tls: boolean;
  readonly transport: string;
  readonly targetType: ConnectionTargetType;
  readonly isLocal: boolean;
}

const LIORANDB_GRPC_HOST_SUFFIX = ".grpc.liorandb.com";
const LIORANDB_AUTH_HOST_SUFFIX = ".db.liorandb.com";

/**
 * Dashboard may hand off the public operation alias. The driver needs the
 * HTTPS service host as its URI authority so it can authenticate and discover
 * the authoritative gRPC address from /v1.
 */
function normalizeAuthenticationEndpoint(connectionUri: string): string {
  try {
    const parsed = new URL(connectionUri);
    if (!parsed.protocol.startsWith("liorandb")) {
      return connectionUri;
    }

    const hostname = parsed.hostname.toLowerCase();
    if (!hostname.endsWith(LIORANDB_GRPC_HOST_SUFFIX)) {
      return connectionUri;
    }

    parsed.hostname = `${hostname.slice(0, -LIORANDB_GRPC_HOST_SUFFIX.length)}${LIORANDB_AUTH_HOST_SUFFIX}`;
    return parsed.toString();
  } catch {
    return connectionUri;
  }
}

/**
 * Accept the older local URI layout `user@password:host:port` and normalize
 * it to the driver format `user:password@host:port`.
 */
export function normalizeConnectionUri(connectionUri: string): string {
  let trimmed = connectionUri.trim();
  // Dashboard builders may serialize the complete URI for transport through
  // JSON or a URL. Decode only until the scheme is visible; credential
  // percent-encoding after the scheme remains untouched for the driver.
  if (!/^[a-zA-Z0-9+.-]+:\/\//i.test(trimmed)) {
    const decoded = decodeConnectionParam(trimmed);
    if (/^[a-zA-Z0-9+.-]+:\/\//i.test(decoded)) {
      trimmed = decoded;
    }
  }
  const schemeMatch = trimmed.match(/^(liorandb(?:\+https?)?):\/\//i);
  if (!schemeMatch) {
    return normalizeAuthenticationEndpoint(trimmed);
  }

  const authorityStart = schemeMatch[0].length;
  const suffixStart = trimmed.slice(authorityStart).search(/[/?#]/);
  const authorityEnd = suffixStart < 0 ? trimmed.length : authorityStart + suffixStart;
  const authority = trimmed.slice(authorityStart, authorityEnd);
  const suffix = trimmed.slice(authorityEnd);
  const atIndex = authority.indexOf("@");

  if (atIndex <= 0) {
    return normalizeAuthenticationEndpoint(trimmed);
  }

  const username = authority.slice(0, atIndex);
  const legacyAuthority = authority.slice(atIndex + 1);
  const passwordSeparator = legacyAuthority.indexOf(":");
  const portSeparator = legacyAuthority.lastIndexOf(":");

  // A standard URI has the colon before `@`; only rewrite the requested
  // `username@password:host:port` layout.
  if (
    username.includes(":") ||
    passwordSeparator <= 0 ||
    portSeparator <= passwordSeparator + 1 ||
    portSeparator === legacyAuthority.length - 1
  ) {
    return normalizeAuthenticationEndpoint(trimmed);
  }

  const password = legacyAuthority.slice(0, passwordSeparator);
  const host = legacyAuthority.slice(passwordSeparator + 1, portSeparator);
  const port = legacyAuthority.slice(portSeparator + 1);
  if (!host || !/^\d+$/.test(port)) {
    return normalizeAuthenticationEndpoint(trimmed);
  }

  return normalizeAuthenticationEndpoint(
    `${trimmed.slice(0, authorityStart)}${username}:${password}@${host}:${port}${suffix}`,
  );
}

export function trimIpv6Brackets(host: string): string {
  if (host.startsWith("[") && host.endsWith("]")) {
    return host.slice(1, -1);
  }
  return host;
}

export function isLoopbackHost(hostname: string): boolean {
  const host = trimIpv6Brackets(hostname).toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) {
    return true;
  }
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") {
    return true;
  }
  if (host === "0.0.0.0" || host === "::") {
    return true;
  }
  if (isIP(host) === 4) {
    const [first] = host.split(".").map((n) => Number.parseInt(n, 10));
    return first === 127;
  }
  return false;
}

export function isCloudMetadataHost(hostname: string): boolean {
  const host = trimIpv6Brackets(hostname).toLowerCase();
  if (
    host === "169.254.169.254" ||
    host === "instance-data" ||
    host === "metadata.google.internal" ||
    host === "metadata.packet.net" ||
    host === "fd00:ec2::254"
  ) {
    return true;
  }

  const ipVersion = isIP(host);
  if (ipVersion === 4) {
    const [first, second] = host.split(".").map((n) => Number.parseInt(n, 10));
    return first === 169 && second === 254;
  }
  if (ipVersion === 6) {
    return /^fe[89ab]/i.test(host);
  }

  return false;
}

export function isPrivateNetworkHost(hostname: string): boolean {
  const host = trimIpv6Brackets(hostname).toLowerCase();
  const ipVersion = isIP(host);

  if (ipVersion === 4) {
    const [first, second] = host.split(".").map((n) => Number.parseInt(n, 10));
    if (first === 10) return true;
    if (first === 172 && second >= 16 && second <= 31) return true;
    if (first === 192 && second === 168) return true;
    if (first === 100 && second >= 64 && second <= 127) return true;
    return false;
  }

  if (ipVersion === 6) {
    return /^f[cd]/i.test(host);
  }

  return false;
}

export function classifyConnectionTarget(host: string): ConnectionTargetType {
  if (isLoopbackHost(host)) {
    return "local-loopback";
  }
  if (isCloudMetadataHost(host)) {
    return "cloud-metadata";
  }
  if (isPrivateNetworkHost(host)) {
    return "private-network";
  }
  return "remote";
}

export function isLocalModeActive(): boolean {
  const localVal = (process.env.LOCAL ?? process.env.local ?? process.env.NEXT_PUBLIC_LOCAL)
    ?.replace(/^["']|["']$/g, "")
    .trim()
    .toLowerCase();
  return localVal === "true" || localVal === "1" || localVal === "yes";
}

export function isLocalAllowedByEnv(): boolean {
  if (isLocalModeActive()) {
    return true;
  }
  const allowLocalVal = process.env.STUDIO_ALLOW_LOCAL_CONNECTION
    ?.replace(/^["']|["']$/g, "")
    .trim()
    .toLowerCase();
  if (allowLocalVal === "true" || allowLocalVal === "1" || allowLocalVal === "yes") {
    return true;
  }
  return false;
}

export function isRemoteHostedEnvironment(): boolean {
  if (isLocalAllowedByEnv()) {
    return false;
  }
  if (process.env.STUDIO_HOSTED === "1" || process.env.STUDIO_HOSTED === "true") {
    return true;
  }
  if (process.env.STUDIO_HOSTED === "0" || process.env.STUDIO_HOSTED === "false") {
    return false;
  }
  if (process.env.VERCEL === "1") {
    return true;
  }
  return process.env.NODE_ENV === "production";
}

export function shouldBlockLocalhostInCurrentEnvironment(): boolean {
  if (isLocalAllowedByEnv()) {
    return false;
  }
  return isRemoteHostedEnvironment();
}

export function sanitizeConnectionString(connectionString: string): string {
  const normalized = normalizeConnectionUri(connectionString);
  try {
    const parsed = new URL(normalized);
    if (parsed.password) {
      parsed.password = "***";
    }
    return parsed.toString();
  } catch {
    return normalized.replace(/:\/\/([^:@\s]+):([^@\s]+)@/g, "://$1:***@");
  }
}

export function parseAndClassifyConnection(connectionUri: string): {
  parsed: ImmutableMongoClientConfig;
  targetType: ConnectionTargetType;
  isLocal: boolean;
} {
  const parsed = parseConnectionString(normalizeConnectionUri(connectionUri), {
    transport: "grpc",
    allowHttpFallback: false,
  });
  const targetType = classifyConnectionTarget(parsed.host);
  const isLocal = targetType === "local-loopback";

  return { parsed, targetType, isLocal };
}

export function getSanitizedConnectionMetadata(
  connectionUri: string,
): SanitizedConnectionMetadata {
  const { parsed, targetType, isLocal } = parseAndClassifyConnection(connectionUri);

  return {
    host: parsed.host,
    port: parsed.port,
    database: parsed.database ?? null,
    protocol: parsed.scheme,
    tls: parsed.tls ?? false,
    transport: "grpc",
    targetType,
    isLocal,
  };
}

export function validateConnectionTarget(
  connectionUri: string,
  options?: { readonly allowLocal?: boolean },
): SanitizedConnectionMetadata {
  const normalizedConnectionUri = normalizeConnectionUri(connectionUri);
  // Check if URI explicitly specifies non-gRPC transport or HTTP fallback
  try {
    const rawUrl = new URL(normalizedConnectionUri);
    const requestedTransport = rawUrl.searchParams.get("transport");
    if (requestedTransport && requestedTransport.toLowerCase() !== "grpc") {
      throw new ConfigurationError(
        `LioranDB Studio operates exclusively over gRPC transport. Requested transport "${requestedTransport}" is not supported.`,
      );
    }
    const requestedFallback = rawUrl.searchParams.get("allowHttpFallback");
    if (requestedFallback && requestedFallback.toLowerCase() === "true") {
      throw new ConfigurationError(
        "LioranDB Studio operates exclusively over gRPC transport. HTTP fallback cannot be enabled.",
      );
    }
  } catch (err) {
    if (err instanceof ConfigurationError) {
      throw err;
    }
  }

  const metadata = getSanitizedConnectionMetadata(normalizedConnectionUri);

  // A direct gRPC endpoint on the public TLS port must opt into TLS in the
  // URI. Do not silently change the driver's TLS choice or fall back to HTTP.
  if (metadata.port === 443 && !metadata.tls) {
    throw new ConfigurationError(
      "LioranDB gRPC connections on port 443 must explicitly enable TLS.",
    );
  }

  if (metadata.targetType === "cloud-metadata") {
    throw new ProhibitedTargetError(metadata.host);
  }

  const allowLocal = options?.allowLocal ?? !shouldBlockLocalhostInCurrentEnvironment();
  if (metadata.isLocal && !allowLocal) {
    throw new LocalTargetNotReachableError(metadata.host, metadata.port);
  }

  return metadata;
}

export { decodeConnectionParam } from "../studio/url-utils";
