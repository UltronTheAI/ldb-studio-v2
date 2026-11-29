import { validateConnectionTarget } from "./connection";
import {
  emitStudioDiagnostic,
  type StudioDiagnosticStage,
} from "./errors";
import {
  decryptAndValidateStudioHandoff,
  StudioHandoffJweError,
  type StudioHandoffClaims,
  type StudioDeploymentMode,
} from "./studio-handoff-jwe";

const DEFAULT_DASHBOARD_ORIGIN = "https://app.liorandb.com";
const HANDOFF_TIMEOUT_MS = 8_000;

export type StudioHandoffStage = StudioDiagnosticStage;

export type StudioHandoffErrorCode =
  | "HANDOFF_INVALID"
  | "HANDOFF_EXPIRED"
  | "HANDOFF_REPLAYED"
  | "HANDOFF_DECRYPTION_FAILED"
  | "HANDOFF_CONNECTION_INVALID"
  | "DEPLOYMENT_MODE_UNRESOLVED"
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
      "DASHBOARD_REDEMPTION",
      "DASHBOARD_UNAVAILABLE",
      "Studio handoff is not configured correctly.",
    );
  }

  if (origin.protocol !== "https:") {
    throw new StudioHandoffError(
      "DASHBOARD_REDEMPTION",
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
      "JWE_DECRYPTION",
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
  readonly deploymentMode?: unknown;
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

function responseDeploymentMode(value: unknown): StudioDeploymentMode | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return normalized === "dedicated" || normalized === "shared"
    ? normalized
    : null;
}

function validateAuthorizedResponse(
  payload: DashboardHandoffResponse | null,
  claims: StudioHandoffClaims,
  status: number,
): {
  connectionUri: string;
  databaseName: string;
  deploymentMode: StudioDeploymentMode;
  metadata: ReturnType<typeof validateConnectionTarget>;
} {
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
      "DASHBOARD_REDEMPTION",
      "HANDOFF_CONNECTION_INVALID",
      "Dashboard returned an invalid Studio handoff response. Return to Dashboard and try again.",
      status,
    );
  }

  const deploymentMode = responseDeploymentMode(payload.deploymentMode);
  if (!deploymentMode) {
    throw new StudioHandoffError(
      "DASHBOARD_REDEMPTION",
      "DEPLOYMENT_MODE_UNRESOLVED",
      "Dashboard did not provide a verified deployment mode for this Studio handoff.",
      status,
    );
  }

  const validationStartedAt = Date.now();
  let metadata: ReturnType<typeof validateConnectionTarget>;
  try {
    metadata = validateConnectionTarget(payload.connectionUri);
    if (metadata.database && metadata.database !== claims.databaseName) {
      throw new Error("Database scope did not match the allocated database.");
    }
    emitStudioDiagnostic({
      stage: "URI_VALIDATION",
      success: true,
      durationMs: Date.now() - validationStartedAt,
      host: metadata.host,
      port: metadata.port,
      expectedDatabaseName: claims.databaseName,
    });
  } catch (error) {
    emitStudioDiagnostic({
      stage: "URI_VALIDATION",
      success: false,
      durationMs: Date.now() - validationStartedAt,
      error,
      expectedDatabaseName: claims.databaseName,
    });
    throw new StudioHandoffError(
      "URI_VALIDATION",
      "HANDOFF_CONNECTION_INVALID",
      "Dashboard returned an invalid database connection. Return to Dashboard and try again.",
      status,
    );
  }

  return {
    connectionUri: payload.connectionUri,
    databaseName: payload.databaseName,
    deploymentMode,
    metadata,
  };
}

/**
 * Decrypts the JWE locally, then redeems that same JWE with Dashboard. The
 * returned URI is used only after Dashboard has atomically consumed its jti
 * and confirmed the current allocation.
 */
export async function exchangeStudioHandoff(ticket: string): Promise<{
  connectionUri: string;
  databaseName: string;
  deploymentMode: StudioDeploymentMode;
  instanceId: string;
  claims: StudioHandoffClaims;
}> {
  const ticketStartedAt = Date.now();
  let normalizedTicket: string;
  try {
    normalizedTicket = validateHandoffTicket(ticket);
    emitStudioDiagnostic({
      stage: "JWE_DECRYPTION",
      success: true,
      durationMs: Date.now() - ticketStartedAt,
    });
  } catch (error) {
    emitStudioDiagnostic({
      stage: "JWE_DECRYPTION",
      success: false,
      durationMs: Date.now() - ticketStartedAt,
      error,
    });
    throw error;
  }
  let claims: StudioHandoffClaims;

  const decryptionStartedAt = Date.now();
  try {
    claims = await decryptAndValidateStudioHandoff(normalizedTicket);
    emitStudioDiagnostic({
      stage: "JWE_DECRYPTION",
      success: true,
      durationMs: Date.now() - decryptionStartedAt,
      expectedDatabaseName: claims.databaseName,
    });
  } catch (error) {
    emitStudioDiagnostic({
      stage: "JWE_DECRYPTION",
      success: false,
      durationMs: Date.now() - decryptionStartedAt,
      error,
    });
    if (error instanceof StudioHandoffJweError) {
      throw new StudioHandoffError(
        "JWE_DECRYPTION",
        error.code,
        error.message,
      );
    }
    throw new StudioHandoffError(
      "JWE_DECRYPTION",
      "HANDOFF_DECRYPTION_FAILED",
      "Studio could not decrypt the Dashboard handoff.",
    );
  }

  // Validate the authenticated URI before redemption, but never use it as
  // proof of current authorization. Dashboard remains the source of truth.
  const claimUriValidationStartedAt = Date.now();
  try {
    const metadata = validateConnectionTarget(claims.connectionUri);
    if (metadata.database && metadata.database !== claims.databaseName) {
      throw new Error("Database scope did not match the handoff.");
    }
    emitStudioDiagnostic({
      stage: "URI_VALIDATION",
      success: true,
      durationMs: Date.now() - claimUriValidationStartedAt,
      host: metadata.host,
      port: metadata.port,
      expectedDatabaseName: claims.databaseName,
    });
  } catch (error) {
    emitStudioDiagnostic({
      stage: "URI_VALIDATION",
      success: false,
      durationMs: Date.now() - claimUriValidationStartedAt,
      error,
      expectedDatabaseName: claims.databaseName,
    });
    throw new StudioHandoffError(
      "URI_VALIDATION",
      "HANDOFF_CONNECTION_INVALID",
      "The Dashboard handoff contains an invalid database connection. Return to Dashboard and try again.",
    );
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), HANDOFF_TIMEOUT_MS);
  const redemptionStartedAt = Date.now();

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
        "DASHBOARD_REDEMPTION",
        "DASHBOARD_UNAVAILABLE",
        "Studio could not reach Dashboard to complete the handoff. Return to Dashboard and open Studio again.",
      );
    }

    const payload = (await response.json().catch(() => null)) as DashboardHandoffResponse | null;
    const returnedCode = dashboardErrorCode(payload);
    if (returnedCode === "HANDOFF_REPLAYED") {
      throw new StudioHandoffError(
        "DASHBOARD_REDEMPTION",
        "HANDOFF_REPLAYED",
        "This Studio handoff was already used. Return to Dashboard and open Studio again.",
        response.status,
      );
    }
    if (returnedCode === "HANDOFF_EXPIRED") {
      throw new StudioHandoffError(
        "DASHBOARD_REDEMPTION",
        "HANDOFF_EXPIRED",
        "This Studio handoff is expired. Return to Dashboard and open Studio again.",
        response.status,
      );
    }
    if (response.status === 401) {
      throw new StudioHandoffError(
        "DASHBOARD_REDEMPTION",
        "HANDOFF_EXPIRED",
        "This Studio handoff is invalid, expired, or was already used. Return to Dashboard and open Studio again.",
        response.status,
      );
    }
    if (response.status === 409) {
      throw new StudioHandoffError(
        "DASHBOARD_REDEMPTION",
        "HANDOFF_REPLAYED",
        "This Studio handoff was already used or is no longer available. Return to Dashboard and open Studio again.",
        response.status,
      );
    }
    if (!response.ok) {
      throw new StudioHandoffError(
        "DASHBOARD_REDEMPTION",
        "DASHBOARD_HTTP_ERROR",
        "Dashboard could not complete the Studio handoff. Return to Dashboard and try again.",
        response.status,
      );
    }

    const authorizedResponse = validateAuthorizedResponse(payload, claims, response.status);
    emitStudioDiagnostic({
      stage: "DASHBOARD_REDEMPTION",
      success: true,
      durationMs: Date.now() - redemptionStartedAt,
      host: authorizedResponse.metadata.host,
      port: authorizedResponse.metadata.port,
      expectedDatabaseName: authorizedResponse.databaseName,
      deploymentMode: authorizedResponse.deploymentMode,
    });
    return {
      connectionUri: authorizedResponse.connectionUri,
      databaseName: authorizedResponse.databaseName,
      deploymentMode: authorizedResponse.deploymentMode,
      instanceId: claims.instanceId,
      claims,
    };
  } catch (error) {
    emitStudioDiagnostic({
      stage: "DASHBOARD_REDEMPTION",
      success: false,
      durationMs: Date.now() - redemptionStartedAt,
      error,
      expectedDatabaseName: claims.databaseName,
    });
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
