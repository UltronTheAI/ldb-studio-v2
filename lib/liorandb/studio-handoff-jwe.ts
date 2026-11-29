import "server-only";

import { compactDecrypt, decodeProtectedHeader } from "jose";

export const STUDIO_HANDOFF_JWE_TYP = "liorandb-studio-handoff+jwe";
const MAX_HANDOFF_TICKET_LENGTH = 16_384;
const MAX_HANDOFF_LIFETIME_SECONDS = 60;

export type StudioDeploymentMode = "dedicated" | "shared";

export interface StudioHandoffClaims {
  readonly customerId: string;
  readonly instanceId: string;
  readonly databaseName: string;
  readonly connectionUri: string;
  readonly jti: string;
  readonly issuer: "https://app.liorandb.com";
  readonly audience: "https://studio.liorandb.com";
  readonly purpose: "studio-handoff";
  readonly version: 1;
  readonly nbf: number;
  readonly iat: number;
  readonly exp: number;
}

export type StudioHandoffJweErrorCode =
  | "HANDOFF_INVALID"
  | "HANDOFF_EXPIRED"
  | "HANDOFF_DECRYPTION_FAILED";

export class StudioHandoffJweError extends Error {
  readonly code: StudioHandoffJweErrorCode;

  constructor(code: StudioHandoffJweErrorCode, message: string) {
    super(message);
    this.name = "StudioHandoffJweError";
    this.code = code;
  }
}

function isCompactBase64UrlSegment(value: string, allowEmpty = false): boolean {
  return (allowEmpty && value.length === 0) || /^[A-Za-z0-9_-]+$/.test(value);
}

function validateTicketFormat(ticket: string): string {
  const normalized = ticket.trim();
  const segments = normalized.split(".");

  if (
    normalized.length === 0 ||
    normalized.length > MAX_HANDOFF_TICKET_LENGTH ||
    segments.length !== 5 ||
    !isCompactBase64UrlSegment(segments[0] ?? "") ||
    !isCompactBase64UrlSegment(segments[1] ?? "", true) ||
    (segments[1] ?? "") !== "" ||
    !isCompactBase64UrlSegment(segments[2] ?? "") ||
    !isCompactBase64UrlSegment(segments[3] ?? "") ||
    !isCompactBase64UrlSegment(segments[4] ?? "")
  ) {
    throw new StudioHandoffJweError(
      "HANDOFF_INVALID",
      "This Studio handoff is invalid or has expired. Return to Dashboard and open Studio again.",
    );
  }

  return normalized;
}

function handoffKey(): Uint8Array {
  const encoded = process.env.LIORANDB_STUDIO_HANDOFF_SECRET?.trim() ?? "";
  const unpadded = encoded.replace(/=+$/, "");

  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(encoded) || !unpadded) {
    throw new StudioHandoffJweError(
      "HANDOFF_DECRYPTION_FAILED",
      "Studio handoff security is not configured correctly.",
    );
  }

  const decoded = Buffer.from(unpadded, "base64url");
  if (decoded.length !== 32 || decoded.toString("base64url") !== unpadded) {
    throw new StudioHandoffJweError(
      "HANDOFF_DECRYPTION_FAILED",
      "Studio handoff security is not configured correctly.",
    );
  }

  return new Uint8Array(decoded);
}

function isValidIdentifier(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && pattern.test(value);
}

function isValidConnectionUri(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 8_192;
}

function isNumericDate(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && Number.isSafeInteger(value);
}

function validateClaims(value: unknown): StudioHandoffClaims {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new StudioHandoffJweError(
      "HANDOFF_INVALID",
      "This Studio handoff is invalid or has expired. Return to Dashboard and open Studio again.",
    );
  }

  const claims = value as Record<string, unknown>;
  const identifierPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
  const jtiPattern = /^[A-Za-z0-9_-]{16,256}$/;

  if (
    !isValidIdentifier(claims.customerId, identifierPattern) ||
    !isValidIdentifier(claims.instanceId, identifierPattern) ||
    !isValidIdentifier(claims.databaseName, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/) ||
    !isValidIdentifier(claims.jti, jtiPattern) ||
    !isValidConnectionUri(claims.connectionUri) ||
    claims.iss !== "https://app.liorandb.com" ||
    claims.aud !== "https://studio.liorandb.com" ||
    claims.purpose !== "studio-handoff" ||
    claims.version !== 1 ||
    !isNumericDate(claims.nbf) ||
    !isNumericDate(claims.iat) ||
    !isNumericDate(claims.exp)
  ) {
    throw new StudioHandoffJweError(
      "HANDOFF_INVALID",
      "This Studio handoff is invalid or has expired. Return to Dashboard and open Studio again.",
    );
  }

  const now = Math.floor(Date.now() / 1_000);
  if (
    claims.exp <= now ||
    claims.nbf > now ||
    claims.iat > now ||
    claims.iat > claims.exp ||
    claims.exp - claims.iat > MAX_HANDOFF_LIFETIME_SECONDS
  ) {
    throw new StudioHandoffJweError(
      "HANDOFF_EXPIRED",
      "This Studio handoff is invalid, expired, or was already used. Return to Dashboard and open Studio again.",
    );
  }

  return {
    customerId: claims.customerId,
    instanceId: claims.instanceId,
    databaseName: claims.databaseName,
    connectionUri: claims.connectionUri,
    jti: claims.jti,
    issuer: claims.iss,
    audience: claims.aud,
    purpose: claims.purpose,
    version: claims.version,
    nbf: claims.nbf,
    iat: claims.iat,
    exp: claims.exp,
  };
}

/** Decrypts and validates the Dashboard handoff entirely on the server. */
export async function decryptAndValidateStudioHandoff(
  ticket: string,
): Promise<StudioHandoffClaims> {
  const normalized = validateTicketFormat(ticket);
  let protectedHeader: ReturnType<typeof decodeProtectedHeader>;

  try {
    protectedHeader = decodeProtectedHeader(normalized);
  } catch {
    throw new StudioHandoffJweError(
      "HANDOFF_INVALID",
      "This Studio handoff is invalid or has expired. Return to Dashboard and open Studio again.",
    );
  }

  if (
    protectedHeader.alg !== "dir" ||
    protectedHeader.enc !== "A256GCM" ||
    protectedHeader.typ !== STUDIO_HANDOFF_JWE_TYP
  ) {
    throw new StudioHandoffJweError(
      "HANDOFF_DECRYPTION_FAILED",
      "Studio could not decrypt the Dashboard handoff.",
    );
  }

  let plaintext: Uint8Array;
  try {
    const result = await compactDecrypt(normalized, handoffKey(), {
      keyManagementAlgorithms: ["dir"],
      contentEncryptionAlgorithms: ["A256GCM"],
    });
    plaintext = result.plaintext;
  } catch (error) {
    if (error instanceof StudioHandoffJweError) {
      throw error;
    }
    throw new StudioHandoffJweError(
      "HANDOFF_DECRYPTION_FAILED",
      "Studio could not decrypt the Dashboard handoff.",
    );
  }

  try {
    return validateClaims(JSON.parse(Buffer.from(plaintext).toString("utf8")));
  } catch (error) {
    if (error instanceof StudioHandoffJweError) {
      throw error;
    }
    throw new StudioHandoffJweError(
      "HANDOFF_INVALID",
      "This Studio handoff is invalid or has expired. Return to Dashboard and open Studio again.",
    );
  }
}
