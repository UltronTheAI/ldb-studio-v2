import {
  AuthorizationError,
  type LioranDBClient,
  type Principal,
} from "@liorandb/driver";
import { withLioranClient } from "./client";
import { canonicalizeConnectionUri, validateConnectionTarget } from "./connection";
import {
  DatabaseScopeVerificationError,
  emitStudioDiagnostic,
  mapStudioError,
  redactMessage,
  type DatabaseScopeDiagnosticContext,
  type StudioDiagnosticStage,
  type StudioErrorDescriptor,
} from "./errors";
import { getStudioPrincipal } from "./principal";
import type { StudioDeploymentMode } from "./studio-handoff-jwe";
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

const SCOPE_RPC_PATHS = {
  getMyAllocation: "/liorandb.v1.DatabaseService/GetMyAllocation",
  listDatabases: "/liorandb.v1.DatabaseService/ListDatabases",
} as const;

interface DatabaseScopeResult {
  readonly context: DatabaseScopeDiagnosticContext;
}

function errorField(error: unknown, field: string): unknown {
  if (!error || typeof error !== "object") return undefined;
  const record = error as Record<string, unknown>;
  const value = record[field];
  if (value !== undefined) return value;
  const cause = record.cause;
  return cause && typeof cause === "object"
    ? (cause as Record<string, unknown>)[field]
    : undefined;
}

function errorCode(error: unknown): string {
  const value = errorField(error, "serverCode") ?? errorField(error, "code");
  return typeof value === "string" ? value.toUpperCase() : "";
}

function returnedNames(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => typeof value === "string" && value.length > 0))].slice(0, 128);
}

function scopeContext(input: {
  readonly deploymentMode: "dedicated" | "shared" | "unknown";
  readonly principalRoleIdentifiers: readonly string[];
  readonly allocationMetadataAvailable: boolean | null;
  readonly returnedDatabaseNames?: readonly string[];
  readonly errorClassification?: string | null;
}): DatabaseScopeDiagnosticContext {
  return {
    deploymentMode: input.deploymentMode,
    principalRoleIdentifiers: input.principalRoleIdentifiers,
    allocationMetadataAvailable: input.allocationMetadataAvailable,
    returnedDatabaseNames: returnedNames(input.returnedDatabaseNames ?? []),
    errorClassification: input.errorClassification ?? null,
  };
}

function operationsEndpoint(host: string, port: number): { host: string; port: number } {
  const hostname = host.toLowerCase();
  if (hostname.endsWith(".db.liorandb.com")) {
    return {
      host: `${hostname.slice(0, -".db.liorandb.com".length)}.grpc.liorandb.com`,
      port,
    };
  }
  return { host, port };
}

function grpcStatusCode(error: unknown): number | null {
  const value = errorField(error, "grpcStatusCode");
  return typeof value === "number" ? value : null;
}

function grpcStatusName(error: unknown): string | null {
  const value = errorField(error, "grpcStatusName");
  if (typeof value === "string" && value.length > 0) return value;
  return grpcStatusCode(error) === 12 ? "UNIMPLEMENTED" : null;
}

function sanitizedRpcDetails(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  return redactMessage(error.message).replace(/\s+/g, " ").slice(0, 512);
}

function emitScopeRpcDiagnostic(input: {
  readonly phase: "before" | "after";
  readonly method: string;
  readonly path: string;
  readonly success: boolean;
  readonly durationMs: number;
  readonly error?: unknown;
  readonly host: string;
  readonly port: number;
  readonly tls: boolean;
  readonly expectedDatabaseName: string;
  readonly context: DatabaseScopeDiagnosticContext;
}): void {
  const operations = operationsEndpoint(input.host, input.port);
  emitStudioDiagnostic({
    stage: "DATABASE_SCOPE_VERIFICATION",
    success: input.success,
    durationMs: input.durationMs,
    error: input.error,
    host: input.host,
    port: input.port,
    operationsHost: operations.host,
    operationsPort: operations.port,
    transport: "grpc",
    grpcTls: input.tls,
    expectedDatabaseName: input.expectedDatabaseName,
    deploymentMode: input.context.deploymentMode,
    principalRoleIdentifiers: input.context.principalRoleIdentifiers,
    allocationMetadataAvailable: input.context.allocationMetadataAvailable,
    returnedDatabaseNames: input.context.returnedDatabaseNames,
    errorClassification: input.context.errorClassification,
    rpcMethod: input.method,
    rpcPath: input.path,
    rpcPhase: input.phase,
    grpcStatusCode: input.phase === "after" && input.success ? 0 : grpcStatusCode(input.error),
    grpcStatusName: input.phase === "after" && input.success ? "OK" : grpcStatusName(input.error),
    rpcErrorDetails: sanitizedRpcDetails(input.error),
  });
}

async function invokeScopeRpc<T>(input: {
  readonly client: LioranDBClient;
  readonly method: string;
  readonly path: string;
  readonly call: () => Promise<T>;
  readonly host: string;
  readonly port: number;
  readonly tls: boolean;
  readonly expectedDatabaseName: string;
  readonly context: DatabaseScopeDiagnosticContext;
}): Promise<T> {
  const startedAt = Date.now();
  emitScopeRpcDiagnostic({
    phase: "before",
    method: input.method,
    path: input.path,
    success: true,
    durationMs: 0,
    host: input.host,
    port: input.port,
    tls: input.tls,
    expectedDatabaseName: input.expectedDatabaseName,
    context: input.context,
  });
  try {
    const result = await input.call();
    emitScopeRpcDiagnostic({
      phase: "after",
      method: input.method,
      path: input.path,
      success: true,
      durationMs: Date.now() - startedAt,
      host: input.host,
      port: input.port,
      tls: input.tls,
      expectedDatabaseName: input.expectedDatabaseName,
      context: input.context,
    });
    return result;
  } catch (error) {
    emitScopeRpcDiagnostic({
      phase: "after",
      method: input.method,
      path: input.path,
      success: false,
      durationMs: Date.now() - startedAt,
      error,
      host: input.host,
      port: input.port,
      tls: input.tls,
      expectedDatabaseName: input.expectedDatabaseName,
      context: input.context,
    });
    throw error;
  }
}

async function verifyDatabaseScope(
  client: LioranDBClient,
  principal: Principal,
  expectedDatabaseName: string,
  deploymentMode: StudioDeploymentMode | undefined,
  endpoint: { readonly host: string; readonly port: number; readonly tls: boolean },
): Promise<DatabaseScopeResult> {
  if (!deploymentMode) {
    throw new DatabaseScopeVerificationError(
      "DEPLOYMENT_MODE_UNRESOLVED",
      "Studio could not verify the deployment mode for the assigned database.",
      scopeContext({
        deploymentMode: "unknown",
        principalRoleIdentifiers: principal.roles,
        allocationMetadataAvailable: null,
        errorClassification: "DEPLOYMENT_MODE_UNRESOLVED",
      }),
    );
  }

  if (deploymentMode === "dedicated") {
    const context = scopeContext({
      deploymentMode,
      principalRoleIdentifiers: principal.roles,
      allocationMetadataAvailable: false,
      errorClassification: null,
    });
    let databases: readonly string[];
    try {
      databases = await invokeScopeRpc({
        client,
        method: "ListDatabases",
        path: SCOPE_RPC_PATHS.listDatabases,
        call: () => client.listDatabases(),
        host: endpoint.host,
        port: endpoint.port,
        tls: endpoint.tls,
        expectedDatabaseName,
        context,
      });
    } catch (error) {
      const code = error instanceof AuthorizationError || grpcStatusCode(error) === 7
        ? "DATABASE_ACCESS_DENIED"
        : "DATABASE_SCOPE_VERIFICATION_FAILED";
      throw new DatabaseScopeVerificationError(
        code,
        code === "DATABASE_ACCESS_DENIED"
          ? "The authenticated principal is not authorized to list the assigned database."
          : "The server could not verify the assigned database scope.",
        { ...context, errorClassification: code },
        error,
      );
    }
    const returnedDatabaseNames = returnedNames([...databases]);
    if (!returnedDatabaseNames.includes(expectedDatabaseName)) {
      throw new DatabaseScopeVerificationError(
        "DATABASE_SCOPE_MISMATCH",
        "The assigned database was not returned by the authorized server database list.",
        { ...context, returnedDatabaseNames, errorClassification: "DATABASE_SCOPE_MISMATCH" },
      );
    }
    return { context: { ...context, returnedDatabaseNames } };
  }

  const context = scopeContext({
    deploymentMode,
    principalRoleIdentifiers: principal.roles,
    allocationMetadataAvailable: null,
    errorClassification: null,
  });
  let allocation: { readonly databaseName: string; readonly databases: readonly string[]; readonly status: string };
  try {
    allocation = await invokeScopeRpc({
      client,
      method: "GetMyAllocation",
      path: SCOPE_RPC_PATHS.getMyAllocation,
      call: () => client.getMyAllocation(),
      host: endpoint.host,
      port: endpoint.port,
      tls: endpoint.tls,
      expectedDatabaseName,
      context,
    });
  } catch (error) {
    const unimplemented = grpcStatusCode(error) === 12 ||
      errorCode(error) === "UNIMPLEMENTED" ||
      errorCode(error) === "NOT_IMPLEMENTED";
    const code = unimplemented
      ? "ALLOCATION_ENDPOINT_UNSUPPORTED"
      : error instanceof AuthorizationError || grpcStatusCode(error) === 7
        ? "ALLOCATION_METADATA_UNAVAILABLE"
        : "DATABASE_SCOPE_VERIFICATION_FAILED";
    throw new DatabaseScopeVerificationError(
      code,
      code === "ALLOCATION_ENDPOINT_UNSUPPORTED"
        ? "The shared deployment does not support the allocation verification endpoint."
        : code === "ALLOCATION_METADATA_UNAVAILABLE"
          ? "The authenticated tenant allocation could not be verified."
          : "The server could not verify the assigned tenant database scope.",
      { ...context, errorClassification: code },
      error,
    );
  }
  const returnedDatabaseNames = returnedNames([allocation.databaseName, ...allocation.databases]);
  const sharedContext = {
    ...context,
    allocationMetadataAvailable: true,
    returnedDatabaseNames,
  } as const;
  if (allocation.status.toUpperCase() !== "ACTIVE") {
    throw new DatabaseScopeVerificationError(
      "ALLOCATION_METADATA_UNAVAILABLE",
      "The shared database allocation is not active.",
      { ...sharedContext, errorClassification: "ALLOCATION_METADATA_UNAVAILABLE" },
    );
  }
  if (!returnedDatabaseNames.includes(expectedDatabaseName)) {
    throw new DatabaseScopeVerificationError(
      "DATABASE_SCOPE_MISMATCH",
      "The assigned database is outside the authenticated tenant allocation.",
      { ...sharedContext, errorClassification: "DATABASE_SCOPE_MISMATCH" },
    );
  }
  return { context: sharedContext };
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
  options?: {
    readonly expectedDatabaseName?: string;
    readonly deploymentMode?: StudioDeploymentMode;
  },
): Promise<StudioConnectionResult> {
  let rawUri: string;
  const normalizationStartedAt = Date.now();
  try {
    rawUri = canonicalizeConnectionUri(connectionUri);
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
          const scope = await verifyDatabaseScope(
            client,
            authenticatedPrincipal,
            expectedDatabaseName,
            options?.deploymentMode,
            { host: metadata.host, port: metadata.port, tls: metadata.tls },
          );
          emitStudioDiagnostic({
            stage: "DATABASE_SCOPE_VERIFICATION",
            success: true,
            durationMs: Date.now() - scopeStartedAt,
            host: metadata.host,
            port: metadata.port,
            expectedDatabaseName,
            deploymentMode: scope.context.deploymentMode,
            principalRoleIdentifiers: scope.context.principalRoleIdentifiers,
            allocationMetadataAvailable: scope.context.allocationMetadataAvailable,
            returnedDatabaseNames: scope.context.returnedDatabaseNames,
            errorClassification: scope.context.errorClassification,
          });
        } catch (error) {
          const scopeError = error instanceof DatabaseScopeVerificationError
            ? error
            : undefined;
          const diagnosticError = scopeError?.originalError ?? error;
          emitStudioDiagnostic({
            stage: "DATABASE_SCOPE_VERIFICATION",
            success: false,
            durationMs: Date.now() - scopeStartedAt,
            error: diagnosticError,
            host: metadata.host,
            port: metadata.port,
            expectedDatabaseName,
            deploymentMode: scopeError?.context.deploymentMode,
            principalRoleIdentifiers: scopeError?.context.principalRoleIdentifiers,
            allocationMetadataAvailable: scopeError?.context.allocationMetadataAvailable,
            returnedDatabaseNames: scopeError?.context.returnedDatabaseNames,
            errorClassification: scopeError?.context.errorClassification,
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
    const scopeFailureCodes = new Set([
      "DATABASE_ACCESS_DENIED",
      "ALLOCATION_METADATA_UNAVAILABLE",
      "ALLOCATION_ENDPOINT_UNSUPPORTED",
      "DATABASE_SCOPE_MISMATCH",
      "DEPLOYMENT_MODE_UNRESOLVED",
      "DATABASE_SCOPE_VERIFICATION_FAILED",
    ]);
    const databaseScopeCode = scopeFailureCodes.has(mapped.code)
      ? mapped.code
      : "DATABASE_SCOPE_VERIFICATION_FAILED";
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
          ? databaseScopeCode
          : authenticationRejected
            ? "PRINCIPAL_AUTHENTICATION_FAILED"
            : "GRPC_CONNECTION_FAILED",
      failedStage === "HTTPS_AUTHENTICATION" || failedStage === "AUTH_TOKEN_RECEIVED"
        ? "The LioranDB HTTPS authentication endpoint rejected the credentials."
        : failedStage === "PRINCIPAL_AUTHENTICATION"
        ? "The LioranDB credentials were rejected by the server."
        : failedStage === "DATABASE_SCOPE_VERIFICATION"
          ? mapped.message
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
