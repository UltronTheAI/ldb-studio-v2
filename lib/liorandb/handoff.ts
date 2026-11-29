import { validateConnectionTarget } from "./connection";
import {
  decryptAndValidateStudioHandoff,
  StudioHandoffJweError,
  type StudioHandoffClaims,
} from "./studio-handoff-jwe";

const DEFAULT_DASHBOARD_ORIGIN = "https://app.liorandb.com";
const HANDOFF_TIMEOUT_MS = 8_000;

export type StudioHandoffStage =
  | "handoff_validation"
  | "dashboard_exchange"
  | "handoff_response_validation"
  | "connection_uri_validation"
  | "grpc_connection"
  | "principal_authentication"
  | "studio_session_creation"
  | "workspace_initialization";

export type StudioHandoffErrorCode =
  | "HANDOFF_INVALID"
  | "HANDOFF_EXPIRED"
  | "HANDOFF_REPLAYED"
  | "HANDOFF_DECRYPTION_FAILED"
  | "HANDOFF_CONNECTION_INVALID"
  | "DASHBOARD_UNAVAILABLE"
  | "DASHBOARD_HTTP_ERROR";

export class StudioHandoffError extends Error {
  readonly code: StudioHandoffErrorCode;
  readonly stage: StudioHandoffStage;
  readonly httpStatus?: number;

  constructor(
    stage: StudioHandoffStage,
    code: StudioHandoffErrorCode,
    message: string,
    httpStatus?: number,
  ) {
    super(message);
    this.name = "StudioHandoffError";
    this.stage = stage;
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function dashboardHandoffEndpoint(): string {
  const configuredOrigin = process.env.LIORANDB_DASHBOARD_ORIGIN?.trim() || DEFAULT_DASHBOARD_ORIGIN;
  let origin: URL;
  try {
    origin = new URL(configuredOrigin);
  } catch {
    throw new StudioHandoffError(
      "dashboard_exchange",
      "DASHBOARD_UNAVAILABLE",
      "Studio handoff is not configured correctly.",
    );
  }

  if (origin.protocol !== "https:") {
    throw new StudioHandoffError(
      "dashboard_exchange",
      "DASHBOARD_UNAVAILABLE",
      "Studio handoff is not configured correctly.",
    );
  }

  return new URL("/api/studio/handoff", origin).toString();
}

function validateHandoffTicket(ticket: string): string {
  const normalized = ticket.trim();
  if (normalized.length === 0 || normalized.length > 16_384) {
    throw new StudioHandoffError(
      "handoff_validation",
      "HANDOFF_INVALID",
      "This Studio handoff is invalid or has expired. Return to Dashboard and open Studio again.",
    );
  }
  return normalized;
}

interface DashboardHandoffResponse {
  readonly connectionUri?: unknown;
  readonly databaseName?: unknown;
  readonly instanceId?: unknown;
  readonly customerId?: unknown;
  readonly jti?: unknown;
  readonly error?: unknown;
  readonly code?: unknown;
}

function dashboardErrorCode(payload: DashboardHandoffResponse | null): string {
  const value = payload?.code ?? payload?.error;
  return typeof value === "string" ? value.toUpperCase() : "";
}

function responseString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 8_192;
}

function validateAuthorizedResponse(
  payload: DashboardHandoffResponse | null,
  claims: StudioHandoffClaims,
  status: number,
): string {
  if (
    !payload ||
    !responseString(payload.connectionUri) ||
    typeof payload.databaseName !== "string" ||
    typeof payload.instanceId !== "string" ||
    payload.databaseName !== claims.databaseName ||
    payload.instanceId !== claims.instanceId ||
    (payload.customerId !== undefined && payload.customerId !== claims.customerId) ||
    (payload.jti !== undefined && payload.jti !== claims.jti)
  ) {
    throw new StudioHandoffError(
      "handoff_response_validation",
      "HANDOFF_CONNECTION_INVALID",
      "Dashboard returned an invalid Studio handoff response. Return to Dashboard and try again.",
      status,
    );
  }

  try {
    const metadata = validateConnectionTarget(payload.connectionUri);
    if (metadata.database && metadata.database !== claims.databaseName) {
      throw new Error("Database scope did not match the allocated database.");
    }
  } catch {
    throw new StudioHandoffError(
      "connection_uri_validation",
      "HANDOFF_CONNECTION_INVALID",
      "Dashboard returned an invalid database connection. Return to Dashboard and try again.",
      status,
    );
  }

  return payload.connectionUri;
}

/**
 * Decrypts the JWE locally, then redeems that same JWE with Dashboard. The
 * returned URI is used only after Dashboard has atomically consumed its jti
 * and confirmed the current allocation.
 */
export async function exchangeStudioHandoff(ticket: string): Promise<{
  connectionUri: string;
  databaseName: string;
  instanceId: string;
  claims: StudioHandoffClaims;
}> {
  const normalizedTicket = validateHandoffTicket(ticket);
  let claims: StudioHandoffClaims;

  try {
    claims = await decryptAndValidateStudioHandoff(normalizedTicket);
  } catch (error) {
    if (error instanceof StudioHandoffJweError) {
      throw new StudioHandoffError(
        "handoff_validation",
        error.code,
        error.message,
      );
    }
    throw new StudioHandoffError(
      "handoff_validation",
      "HANDOFF_DECRYPTION_FAILED",
      "Studio could not decrypt the Dashboard handoff.",
    );
  }

  // Validate the authenticated URI before redemption, but never use it as
  // proof of current authorization. Dashboard remains the source of truth.
  try {
    const metadata = validateConnectionTarget(claims.connectionUri);
    if (metadata.database && metadata.database !== claims.databaseName) {
      throw new Error("Database scope did not match the handoff.");
    }
  } catch {
    throw new StudioHandoffError(
      "connection_uri_validation",
      "HANDOFF_CONNECTION_INVALID",
      "The Dashboard handoff contains an invalid database connection. Return to Dashboard and try again.",
    );
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), HANDOFF_TIMEOUT_MS);

  try {
    let response: Response;
    try {
      response = await fetch(dashboardHandoffEndpoint(), {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        // Keep the existing endpoint contract while changing the token value
        // from the legacy hex token to the compact JWE.
        body: JSON.stringify({ token: normalizedTicket }),
        cache: "no-store",
        redirect: "error",
        signal: controller.signal,
      });
    } catch {
      throw new StudioHandoffError(
        "dashboard_exchange",
        "DASHBOARD_UNAVAILABLE",
        "Studio could not reach Dashboard to complete the handoff. Return to Dashboard and open Studio again.",
      );
    }

    const payload = (await response.json().catch(() => null)) as DashboardHandoffResponse | null;
    const returnedCode = dashboardErrorCode(payload);
    if (returnedCode === "HANDOFF_REPLAYED") {
      throw new StudioHandoffError(
        "dashboard_exchange",
        "HANDOFF_REPLAYED",
        "This Studio handoff was already used. Return to Dashboard and open Studio again.",
        response.status,
      );
    }
    if (returnedCode === "HANDOFF_EXPIRED") {
      throw new StudioHandoffError(
        "dashboard_exchange",
        "HANDOFF_EXPIRED",
        "This Studio handoff is expired. Return to Dashboard and open Studio again.",
        response.status,
      );
    }
    if (response.status === 401) {
      throw new StudioHandoffError(
        "dashboard_exchange",
        "HANDOFF_EXPIRED",
        "This Studio handoff is invalid, expired, or was already used. Return to Dashboard and open Studio again.",
        response.status,
      );
    }
    if (response.status === 409) {
      throw new StudioHandoffError(
        "dashboard_exchange",
        "HANDOFF_REPLAYED",
        "This Studio handoff was already used or is no longer available. Return to Dashboard and open Studio again.",
        response.status,
      );
    }
    if (!response.ok) {
      throw new StudioHandoffError(
        "dashboard_exchange",
        "DASHBOARD_HTTP_ERROR",
        "Dashboard could not complete the Studio handoff. Return to Dashboard and try again.",
        response.status,
      );
    }

    const connectionUri = validateAuthorizedResponse(payload, claims, response.status);
    return {
      connectionUri,
      databaseName: claims.databaseName,
      instanceId: claims.instanceId,
      claims,
    };
  } finally {
    clearTimeout(timeout);
  }
}
