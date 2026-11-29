import {
  AuthorizationError,
  NotFoundError,
  type LioranDBClient,
  type PermissionGrant,
  type Principal,
  type TenantAllocation,
} from "@liorandb/driver";
import { withLioranClient } from "./client";
import { normalizeConnectionUri, validateConnectionTarget } from "./connection";
import {
  DatabaseScopeVerificationError,
  emitStudioDiagnostic,
  mapStudioError,
  type DatabaseScopeDiagnosticContext,
  type StudioDiagnosticStage,
  type StudioErrorDescriptor,
} from "./errors";
import { getStudioPrincipal, getStudioPrincipalPermissions } from "./principal";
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

const DATABASE_ACCESS_PERMISSIONS = new Set<string>([
  "CollectionList",
  "CollectionCreate",
  "CollectionDrop",
  "DocumentRead",
  "DocumentInsert",
  "DocumentUpdate",
  "DocumentDelete",
  "IndexList",
  "IndexCreate",
  "IndexDrop",
  "QueryExecute",
  "QueryExplain",
  "TransactionExecute",
]);

type AllocationFailureKind =
  | "ALLOCATION_ENDPOINT_UNSUPPORTED"
  | "ALLOCATION_METADATA_UNAVAILABLE"
  | "ALLOCATION_ACCESS_DENIED";

interface DatabaseScopeResult {
  readonly context: DatabaseScopeDiagnosticContext;
}

function errorField(error: unknown, field: string): unknown {
  if (!error || typeof error !== "object") return undefined;
  return (error as Record<string, unknown>)[field];
}

function errorCode(error: unknown): string {
  const value = errorField(error, "serverCode") ?? errorField(error, "code");
  return typeof value === "string" ? value.toUpperCase() : "";
}

function allocationFailureKind(error: unknown): AllocationFailureKind | null {
  const code = errorCode(error);
  if ([
    "UNIMPLEMENTED",
    "NOT_IMPLEMENTED",
    "UNSUPPORTED",
    "UNSUPPORTED_OPERATION",
    "METHOD_NOT_FOUND",
  ].includes(code)) {
    return "ALLOCATION_ENDPOINT_UNSUPPORTED";
  }
  if (
    error instanceof NotFoundError ||
    code === "TENANT_ALLOCATION_NOT_FOUND" ||
    code === "ALLOCATION_NOT_FOUND" ||
    code === "NOT_FOUND"
  ) {
    return "ALLOCATION_METADATA_UNAVAILABLE";
  }
  if (error instanceof AuthorizationError || code === "PERMISSION_DENIED" || code === "FORBIDDEN") {
    return "ALLOCATION_ACCESS_DENIED";
  }
  return null;
}

function returnedNames(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => typeof value === "string" && value.length > 0))].slice(0, 128);
}

function allocationDatabaseNames(allocation: TenantAllocation): string[] {
  return returnedNames([allocation.databaseName, ...allocation.databases]);
}

function grantAllowsDatabase(grant: PermissionGrant, databaseName: string): boolean {
  if (!DATABASE_ACCESS_PERMISSIONS.has(grant.permission)) return false;
  if (grant.scope.kind === "cluster") return true;
  return grant.scope.database === databaseName;
}

function hasServerTenantRole(principal: Principal): boolean {
  return principal.roles.some((role) => role.startsWith("tenant_role:"));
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

async function verifyDedicatedDatabaseScope(
  client: LioranDBClient,
  principal: Principal,
  expectedDatabaseName: string,
  allocationFailure: AllocationFailureKind,
): Promise<DatabaseScopeResult> {
  const permissions = await getStudioPrincipalPermissions(client, principal);
  let authorizedDatabases: string[] = [];
  let databaseListError: unknown;

  try {
    authorizedDatabases = returnedNames([...(await client.listMyDatabases())]);
    if (authorizedDatabases.includes(expectedDatabaseName)) {
      return {
        context: scopeContext({
          deploymentMode: "dedicated",
          principalRoleIdentifiers: permissions.roleIdentifiers,
          allocationMetadataAvailable: false,
          returnedDatabaseNames: authorizedDatabases,
          errorClassification: allocationFailure,
        }),
      };
    }
  } catch (error) {
    databaseListError = error;
    if (!(error instanceof AuthorizationError) && errorCode(error) !== "PERMISSION_DENIED" && errorCode(error) !== "FORBIDDEN") {
      throw new DatabaseScopeVerificationError(
        "DATABASE_SCOPE_VERIFICATION_FAILED",
        "The server could not verify the assigned database scope.",
        scopeContext({
          deploymentMode: "unknown",
          principalRoleIdentifiers: permissions.roleIdentifiers,
          allocationMetadataAvailable: false,
          errorClassification: errorCode(error) || "DATABASE_LIST_FAILED",
        }),
        error,
      );
    }
  }

  const hasPermission = permissions.grants.some((grant) =>
    grantAllowsDatabase(grant, expectedDatabaseName),
  );
  if (hasPermission) {
    return {
      context: scopeContext({
        deploymentMode: "dedicated",
        principalRoleIdentifiers: permissions.roleIdentifiers,
        allocationMetadataAvailable: false,
        returnedDatabaseNames: authorizedDatabases,
        errorClassification: allocationFailure,
      }),
    };
  }

  const classification = databaseListError || permissions.verified
    ? "DATABASE_ACCESS_DENIED"
    : allocationFailure === "ALLOCATION_ENDPOINT_UNSUPPORTED"
      ? "ALLOCATION_ENDPOINT_UNSUPPORTED"
      : "ALLOCATION_METADATA_UNAVAILABLE";
  const code = classification;
  throw new DatabaseScopeVerificationError(
    code,
    code === "DATABASE_ACCESS_DENIED"
      ? "The authenticated principal is not authorized for the assigned database."
      : code === "ALLOCATION_ENDPOINT_UNSUPPORTED"
        ? "The server does not support the allocation verification endpoint and did not provide an alternate authoritative access proof."
        : "The server did not provide enough authoritative metadata to verify database access.",
    scopeContext({
      deploymentMode: "dedicated",
      principalRoleIdentifiers: permissions.roleIdentifiers,
      allocationMetadataAvailable: false,
      returnedDatabaseNames: authorizedDatabases,
      errorClassification: classification,
    }),
    databaseListError,
  );
}

async function verifyDatabaseScope(
  client: LioranDBClient,
  principal: Principal,
  expectedDatabaseName: string,
): Promise<DatabaseScopeResult> {
  let allocation: TenantAllocation;
  try {
    allocation = await client.getMyAllocation();
  } catch (error) {
    const failure = allocationFailureKind(error);
    if (!failure) {
      throw new DatabaseScopeVerificationError(
        "DATABASE_SCOPE_VERIFICATION_FAILED",
        "The server could not verify the assigned database scope.",
        scopeContext({
          deploymentMode: "unknown",
          principalRoleIdentifiers: principal.roles,
          allocationMetadataAvailable: null,
          errorClassification: errorCode(error) || "ALLOCATION_REQUEST_FAILED",
        }),
        error,
      );
    }
    if (
      failure === "ALLOCATION_ACCESS_DENIED" ||
      hasServerTenantRole(principal)
    ) {
      const code = failure === "ALLOCATION_ACCESS_DENIED"
        ? "ALLOCATION_METADATA_UNAVAILABLE"
        : failure;
      throw new DatabaseScopeVerificationError(
        code,
        code === "ALLOCATION_ENDPOINT_UNSUPPORTED"
          ? "The shared deployment does not support authoritative allocation verification."
          : "The authenticated tenant allocation could not be verified.",
        scopeContext({
          deploymentMode: "unknown",
          principalRoleIdentifiers: principal.roles,
          allocationMetadataAvailable: false,
          errorClassification: failure,
        }),
        error,
      );
    }
    return verifyDedicatedDatabaseScope(client, principal, expectedDatabaseName, failure);
  }

  const databases = allocationDatabaseNames(allocation);
  const context = scopeContext({
    deploymentMode: "shared",
    principalRoleIdentifiers: principal.roles,
    allocationMetadataAvailable: true,
    returnedDatabaseNames: databases,
    errorClassification: null,
  });
  if (allocation.status.toUpperCase() !== "ACTIVE") {
    throw new DatabaseScopeVerificationError(
      "ALLOCATION_METADATA_UNAVAILABLE",
      "The shared database allocation is not active.",
      context,
    );
  }
  if (!databases.includes(expectedDatabaseName)) {
    throw new DatabaseScopeVerificationError(
      "DATABASE_SCOPE_MISMATCH",
      "The assigned database is outside the authenticated tenant allocation.",
      context,
    );
  }
  return { context };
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
          const scope = await verifyDatabaseScope(
            client,
            authenticatedPrincipal,
            expectedDatabaseName,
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
