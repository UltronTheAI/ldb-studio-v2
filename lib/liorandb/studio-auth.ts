import { withLioranClient } from "./client";
import { normalizeConnectionUri, validateConnectionTarget } from "./connection";
import {
  AssignedDatabaseUnavailableError,
  emitStudioDiagnostic,
  mapStudioError,
  type StudioDiagnosticStage,
  type StudioErrorDescriptor,
} from "./errors";
import { getStudioPrincipal } from "./principal";
import {
  createStudioSession,
  destroyStudioSession,
  getStudioSession,
} from "./session";

export interface StudioConnectionResult {
  readonly host: string;
  readonly port: number;
  readonly database: string | null;
}

export class StudioAuthenticationError extends Error {
  readonly stage: Exclude<
    StudioDiagnosticStage,
    "JWE_DECRYPTION" | "DASHBOARD_REDEMPTION" | "WORKSPACE_REDIRECT"
  >;
  readonly code: string;
  readonly descriptor: StudioErrorDescriptor;

  constructor(
    stage: StudioAuthenticationError["stage"],
    code: string,
    message: string,
    descriptor?: StudioErrorDescriptor,
  ) {
    super(message);
    this.name = "StudioAuthenticationError";
    this.stage = stage;
    this.code = code;
    this.descriptor = {
      ...(descriptor ?? { title: "Connection failed", message, code }),
      title: stage === "HTTPS_AUTHENTICATION" || stage === "AUTH_TOKEN_RECEIVED" || stage === "PRINCIPAL_AUTHENTICATION"
        ? "LioranDB authentication failed"
        : stage === "DATABASE_SCOPE_VERIFICATION"
          ? "Database access verification failed"
          : stage === "GRPC_CONNECTION" || stage === "GRPC_CHANNEL_INITIALIZATION" || stage === "DRIVER_INITIALIZATION"
          ? "LioranDB connection failed"
          : stage === "SESSION_CREATION"
            ? "Studio session could not be created"
            : "Invalid database connection",
      message,
      code,
      stage,
    };
  }
}

/**
 * Authenticates a connection URI and replaces the current Studio session only
 * after the new principal has been verified successfully.
 */
export async function establishStudioSession(
  connectionUri: string,
  options?: { readonly expectedDatabaseName?: string },
): Promise<StudioConnectionResult> {
  let rawUri: string;
  const normalizationStartedAt = Date.now();
  try {
    rawUri = normalizeConnectionUri(connectionUri);
    emitStudioDiagnostic({
      stage: "URI_NORMALIZATION",
      success: true,
      durationMs: Date.now() - normalizationStartedAt,
    });
  } catch (error) {
    emitStudioDiagnostic({
      stage: "URI_NORMALIZATION",
      success: false,
      durationMs: Date.now() - normalizationStartedAt,
      error,
    });
    throw new StudioAuthenticationError(
      "URI_NORMALIZATION",
      "CONNECTION_URI_INVALID",
      "Connection URI cannot be normalized safely.",
    );
  }

  const expectedDatabaseName = options?.expectedDatabaseName?.trim();
  if (!rawUri) {
    const error = new Error("Connection URI cannot be empty.");
    emitStudioDiagnostic({
      stage: "URI_VALIDATION",
      success: false,
      durationMs: 0,
      error,
      expectedDatabaseName,
    });
    throw new StudioAuthenticationError(
      "URI_VALIDATION",
      "CONNECTION_URI_INVALID",
      error.message,
    );
  }

  const existingSession = await getStudioSession();
  let metadata: ReturnType<typeof validateConnectionTarget>;
  const validationStartedAt = Date.now();
  try {
    metadata = validateConnectionTarget(rawUri);
    if (
      expectedDatabaseName &&
      metadata.database &&
      metadata.database !== expectedDatabaseName
    ) {
      throw new Error("The connection is not scoped to the allocated database.");
    }
    emitStudioDiagnostic({
      stage: "URI_VALIDATION",
      success: true,
      durationMs: Date.now() - validationStartedAt,
      host: metadata.host,
      port: metadata.port,
      expectedDatabaseName,
    });
  } catch (error) {
    emitStudioDiagnostic({
      stage: "URI_VALIDATION",
      success: false,
      durationMs: Date.now() - validationStartedAt,
      error,
      expectedDatabaseName,
    });
    const mapped = mapStudioError(error);
    throw new StudioAuthenticationError(
      "URI_VALIDATION",
      "CONNECTION_URI_INVALID",
      "The database connection is invalid or unsupported.",
      mapped,
    );
  }

  let principal;
  let activeStage: Exclude<
    StudioAuthenticationError["stage"],
    "URI_NORMALIZATION" | "URI_VALIDATION" | "SESSION_CREATION"
  > = "GRPC_CONNECTION";
  try {
    principal = await withLioranClient(rawUri, async (client) => {
      activeStage = "PRINCIPAL_AUTHENTICATION";
      const principalStartedAt = Date.now();
      let authenticatedPrincipal;
      try {
        authenticatedPrincipal = await getStudioPrincipal(client);
        emitStudioDiagnostic({
          stage: "PRINCIPAL_AUTHENTICATION",
          success: true,
          durationMs: Date.now() - principalStartedAt,
          host: metadata.host,
          port: metadata.port,
          expectedDatabaseName,
        });
      } catch (error) {
        emitStudioDiagnostic({
          stage: "PRINCIPAL_AUTHENTICATION",
          success: false,
          durationMs: Date.now() - principalStartedAt,
          error,
          host: metadata.host,
          port: metadata.port,
          expectedDatabaseName,
        });
        throw error;
      }

      if (expectedDatabaseName) {
        activeStage = "DATABASE_SCOPE_VERIFICATION";
        const scopeStartedAt = Date.now();
        try {
          // The allocation endpoint is the server-authoritative authorization
          // check for Dashboard-managed databases. Listing collections is a
          // data-plane permission and is not required to prove allocation.
          const allocation = await client.getMyAllocation();
          const allocatedDatabases = new Set([
            allocation.databaseName,
            ...allocation.databases,
          ]);
          if (!allocatedDatabases.has(expectedDatabaseName)) {
            throw new AssignedDatabaseUnavailableError();
          }
          emitStudioDiagnostic({
            stage: "DATABASE_SCOPE_VERIFICATION",
            success: true,
            durationMs: Date.now() - scopeStartedAt,
            host: metadata.host,
            port: metadata.port,
            expectedDatabaseName,
          });
        } catch (error) {
          emitStudioDiagnostic({
            stage: "DATABASE_SCOPE_VERIFICATION",
            success: false,
            durationMs: Date.now() - scopeStartedAt,
            error,
            host: metadata.host,
            port: metadata.port,
            expectedDatabaseName,
          });
          throw error;
        }
      } else {
        emitStudioDiagnostic({
          stage: "DATABASE_SCOPE_VERIFICATION",
          success: true,
          skipped: true,
          durationMs: 0,
          host: metadata.host,
          port: metadata.port,
        });
      }
      return authenticatedPrincipal;
    }, {
      onStage: (event) => {
        if (!event.success && event.stage !== "AUTH_TOKEN_RECEIVED") {
          activeStage = event.stage;
        }
        emitStudioDiagnostic({
          stage: event.stage,
          success: event.success,
          durationMs: event.durationMs,
          error: event.error,
          host: metadata.host,
          port: metadata.port,
          skipped: event.skipped,
          expectedDatabaseName,
        });
      },
    });
  } catch (error) {
    const mapped = mapStudioError(error);
    const failedStage = activeStage as StudioAuthenticationError["stage"];
    const authenticationRejected =
      mapped.isAuthorizationError ||
      mapped.code === "AUTHENTICATION_FAILED" ||
      mapped.title.toLowerCase().includes("authentication");
    throw new StudioAuthenticationError(
      failedStage,
      failedStage === "HTTPS_AUTHENTICATION" || failedStage === "AUTH_TOKEN_RECEIVED"
        ? "HTTPS_AUTHENTICATION_FAILED"
        : failedStage === "PRINCIPAL_AUTHENTICATION"
        ? "PRINCIPAL_AUTHENTICATION_FAILED"
        : failedStage === "DATABASE_SCOPE_VERIFICATION"
          ? "DATABASE_SCOPE_VERIFICATION_FAILED"
          : authenticationRejected
            ? "PRINCIPAL_AUTHENTICATION_FAILED"
            : "GRPC_CONNECTION_FAILED",
      failedStage === "HTTPS_AUTHENTICATION" || failedStage === "AUTH_TOKEN_RECEIVED"
        ? "The LioranDB HTTPS authentication endpoint rejected the credentials."
        : failedStage === "PRINCIPAL_AUTHENTICATION"
        ? "The LioranDB credentials were rejected by the server."
        : failedStage === "DATABASE_SCOPE_VERIFICATION"
          ? "The authenticated principal is not authorized for the assigned database."
          : authenticationRejected
            ? "The LioranDB credentials were rejected by the server."
            : "Studio could not connect to the LioranDB instance. Check its status and try again.",
      mapped,
    );
  }

  if (existingSession) {
    try {
      await withLioranClient(
        existingSession.connectionUri,
        async (client) => {
          try {
            await client.logout();
          } catch {
            // Best-effort logout of the previous database session.
          }
        },
        existingSession.id,
      );
    } catch {
      // A new authenticated session must not be discarded because an old
      // session's remote logout is unavailable.
    }
    await destroyStudioSession(existingSession.id);
  }

  const sessionStartedAt = Date.now();
  try {
    const sessionMetadata = expectedDatabaseName
      ? { ...metadata, database: expectedDatabaseName }
      : metadata;
    await createStudioSession({ connectionUri: rawUri, principal, metadata: sessionMetadata });
    emitStudioDiagnostic({
      stage: "SESSION_CREATION",
      success: true,
      durationMs: Date.now() - sessionStartedAt,
      host: metadata.host,
      port: metadata.port,
      expectedDatabaseName,
    });
  } catch (error) {
    emitStudioDiagnostic({
      stage: "SESSION_CREATION",
      success: false,
      durationMs: Date.now() - sessionStartedAt,
      error,
      host: metadata.host,
      port: metadata.port,
      expectedDatabaseName,
    });
    const mapped = mapStudioError(error);
    throw new StudioAuthenticationError(
      "SESSION_CREATION",
      "STUDIO_SESSION_CREATION_FAILED",
      "LioranDB authentication succeeded, but Studio could not create its secure session.",
      mapped,
    );
  }
  return {
    host: metadata.host,
    port: metadata.port,
    database: expectedDatabaseName ?? metadata.database,
  };
}
