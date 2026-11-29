import {
  ApiError,
  AuthenticationError,
  AuthorizationError,
  ConfigurationError,
  ConnectionError,
  ConflictError,
  DnsResolutionError,
  DuplicateKeyError,
  LioranDriverError,
  NetworkError,
  NotFoundError,
  PasswordChangeRequiredError,
  RequestAbortedError,
  ServerNotReadyError,
  ServerOverloadedError,
  ServerUnavailableError,
  SessionExpiredError,
  TimeoutError,
  TlsError,
  ValidationError,
} from "@liorandb/driver";
import { ConnectionUriSyntaxError } from "../studio/url-utils";

export class LocalTargetNotReachableError extends Error {
  readonly code = "LDB_LOCAL_TARGET_HOSTED_STUDIO";
  readonly targetHost: string;
  readonly targetPort: number;

  constructor(host: string, port: number) {
    super(
      `Local database detected. LioranDB Studio is hosted remotely and cannot access ${host}:${port} on your computer directly. To connect to a local database, run Studio locally via the LioranDB CLI (liorandb studio) or use a secure local bridge tunnel.`,
    );
    this.name = "LocalTargetNotReachableError";
    this.targetHost = host;
    this.targetPort = port;
  }
}

export class ProhibitedTargetError extends Error {
  readonly code = "LDB_PROHIBITED_TARGET";
  readonly targetHost: string;

  constructor(host: string) {
    super(
      `Connections to restricted internal or cloud metadata addresses (${host}) are prohibited for security.`,
    );
    this.name = "ProhibitedTargetError";
    this.targetHost = host;
  }
}

export class AssignedDatabaseUnavailableError extends Error {
  readonly code = "LDB_DATABASE_NOT_FOUND";

  constructor() {
    super("Your assigned database is currently unavailable. Please contact support.");
    this.name = "AssignedDatabaseUnavailableError";
  }
}

export type DatabaseScopeErrorCode =
  | "DATABASE_ACCESS_DENIED"
  | "ALLOCATION_METADATA_UNAVAILABLE"
  | "ALLOCATION_ENDPOINT_UNSUPPORTED"
  | "DATABASE_SCOPE_MISMATCH"
  | "DEPLOYMENT_MODE_UNRESOLVED"
  | "DATABASE_SCOPE_VERIFICATION_FAILED";

export interface DatabaseScopeDiagnosticContext {
  readonly deploymentMode: "dedicated" | "shared" | "unknown";
  readonly principalRoleIdentifiers: readonly string[];
  readonly allocationMetadataAvailable: boolean | null;
  readonly returnedDatabaseNames: readonly string[];
  readonly errorClassification?: string | null;
}

export class DatabaseScopeVerificationError extends Error {
  readonly code: DatabaseScopeErrorCode;
  readonly context: DatabaseScopeDiagnosticContext;
  readonly originalError?: unknown;

  constructor(
    code: DatabaseScopeErrorCode,
    message: string,
    context: DatabaseScopeDiagnosticContext,
    originalError?: unknown,
  ) {
    super(message);
    this.name = "DatabaseScopeVerificationError";
    this.code = code;
    this.context = context;
    this.originalError = originalError;
  }
}

export class StudioPermissionError extends Error {
  readonly code = "STUDIO_PERMISSION_DENIED";

  constructor(message: string) {
    super(message);
    this.name = "StudioPermissionError";
  }
}

export interface StudioErrorDescriptor {
  readonly title: string;
  readonly message: string;
  readonly code: string;
  readonly stage?: string;
  readonly category?: string;
  readonly grpcStatus?: string;
  readonly grpcStatusCode?: number;
  readonly requestId?: string;
  readonly serverCode?: string;
  readonly retryable?: boolean;
  readonly retryAfterMs?: number;
  readonly operation?: string;
  readonly endpoint?: string;
  readonly suggestion?: string;
  readonly shouldClearSession?: boolean;
  readonly isAuthorizationError?: boolean;
}

export type StudioDiagnosticStage =
  | "JWE_DECRYPTION"
  | "DASHBOARD_REDEMPTION"
  | "URI_NORMALIZATION"
  | "URI_VALIDATION"
  | "HTTPS_AUTHENTICATION"
  | "AUTH_TOKEN_RECEIVED"
  | "DRIVER_INITIALIZATION"
  | "GRPC_CHANNEL_INITIALIZATION"
  | "GRPC_CONNECTION"
  | "PRINCIPAL_AUTHENTICATION"
  | "DATABASE_SCOPE_VERIFICATION"
  | "SESSION_CREATION"
  | "WORKSPACE_REDIRECT";

export interface StudioDiagnosticInput {
  readonly stage: StudioDiagnosticStage;
  readonly success: boolean;
  readonly durationMs: number;
  readonly error?: unknown;
  readonly host?: string | null;
  readonly port?: number | null;
  readonly operationsHost?: string | null;
  readonly operationsPort?: number | null;
  readonly httpStatus?: number | null;
  readonly grpcStatusCode?: number | null;
  readonly expectedDatabaseName?: string | null;
  readonly deploymentMode?: "dedicated" | "shared" | "unknown" | null;
  readonly principalRoleIdentifiers?: readonly string[] | null;
  readonly allocationMetadataAvailable?: boolean | null;
  readonly returnedDatabaseNames?: readonly string[] | null;
  readonly errorClassification?: string | null;
  readonly driverErrorCode?: string | null;
  readonly rpcMethod?: string | null;
  readonly rpcPath?: string | null;
  readonly rpcPhase?: "before" | "after" | null;
  readonly grpcStatusName?: string | null;
  readonly grpcTls?: boolean | null;
  readonly transport?: string | null;
  readonly rpcErrorDetails?: string | null;
  readonly skipped?: boolean;
}

function diagnosticErrorField(error: unknown, field: string): unknown {
  if (!error || typeof error !== "object") return undefined;
  return (error as Record<string, unknown>)[field];
}

function diagnosticEndpoint(error: unknown): { host: string | null; port: number | null } {
  const endpoint = diagnosticErrorField(error, "endpoint");
  if (typeof endpoint !== "string" || endpoint.length === 0) {
    return { host: null, port: null };
  }

  try {
    const url = new URL(endpoint.includes("://") ? endpoint : `https://${endpoint}`);
    return {
      host: url.hostname || null,
      port: url.port ? Number.parseInt(url.port, 10) : null,
    };
  } catch {
    return { host: endpoint, port: null };
  }
}

/** Emits metadata-only diagnostics. Never include URI, credentials, tokens, or secrets. */
export function emitStudioDiagnostic(input: StudioDiagnosticInput): void {
  const errorClass = input.error instanceof Error
    ? input.error.name
    : input.error === undefined
      ? null
      : typeof input.error;
  const driverErrorCode = input.driverErrorCode ?? diagnosticErrorField(input.error, "code");
  const grpcStatusCode = input.grpcStatusCode ?? diagnosticErrorField(input.error, "grpcStatusCode");
  const httpStatus = input.httpStatus ?? diagnosticErrorField(input.error, "httpStatus");
  const endpoint = diagnosticEndpoint(input.error);

  console.info(JSON.stringify({
    event: "studio.authentication",
    stage: input.stage,
    success: input.success,
    skipped: input.skipped ?? false,
    durationMs: input.durationMs,
    errorClass,
    driverErrorCode: typeof driverErrorCode === "string" ? driverErrorCode : null,
    httpStatus: typeof httpStatus === "number" ? httpStatus : null,
    grpcStatusCode: typeof grpcStatusCode === "number" ? grpcStatusCode : null,
    authenticationHostname: input.host ?? null,
    authenticationPort: input.port ?? null,
    operationsHostname: input.operationsHost ?? endpoint.host,
    operationsPort: input.operationsPort ?? endpoint.port,
    expectedDatabaseName: input.expectedDatabaseName ?? null,
    deploymentMode: input.deploymentMode ?? "unknown",
    principalRoleIdentifiers: input.principalRoleIdentifiers ?? [],
    allocationMetadataAvailable: input.allocationMetadataAvailable ?? null,
    returnedDatabaseNames: input.returnedDatabaseNames ?? [],
    errorClassification: input.errorClassification ?? null,
    rpcMethod: input.rpcMethod ?? null,
    rpcPath: input.rpcPath ?? null,
    rpcPhase: input.rpcPhase ?? null,
    grpcStatusName: input.grpcStatusName ?? diagnosticErrorField(input.error, "grpcStatusName") ?? null,
    grpcTls: input.grpcTls ?? null,
    transport: input.transport ?? null,
    rpcErrorDetails: input.rpcErrorDetails ?? null,
  }));
}

export function redactMessage(message: string): string {
  return message
    .replace(/:\/\/([^:@\s]+):([^@\s]+)@/g, "://$1:***@")
    .replace(/(?:password|token|secret|auth)=([^&\s]+)/gi, "$1=***");
}

export function mapStudioError(error: unknown): StudioErrorDescriptor {
  if (error instanceof ConnectionUriSyntaxError) {
    return {
      title: "Invalid connection credential encoding",
      message: error.message,
      code: error.code,
    };
  }

  if (error instanceof DatabaseScopeVerificationError) {
    const original = error.originalError && typeof error.originalError === "object"
      ? error.originalError as Record<string, unknown>
      : undefined;
    return {
      title: "Database scope verification failed",
      message: error.message,
      code: error.code,
      grpcStatus: typeof original?.grpcStatusName === "string" ? original.grpcStatusName : undefined,
      grpcStatusCode: typeof original?.grpcStatusCode === "number" ? original.grpcStatusCode : undefined,
      serverCode: typeof original?.serverCode === "string" ? original.serverCode : undefined,
      operation: typeof original?.operation === "string" ? original.operation : undefined,
      endpoint: typeof original?.endpoint === "string" ? original.endpoint : undefined,
      isAuthorizationError: error.code === "DATABASE_ACCESS_DENIED" || error.code === "DATABASE_SCOPE_MISMATCH",
    };
  }

  if (error instanceof AssignedDatabaseUnavailableError) {
    return {
      title: "Assigned database unavailable",
      message: error.message,
      code: error.code,
    };
  }

  if (error instanceof StudioPermissionError) {
    return {
      title: "Permission denied",
      message: error.message,
      code: error.code,
      isAuthorizationError: true,
    };
  }

  if (error instanceof LocalTargetNotReachableError) {
    return {
      title: "Local database detected",
      message: error.message,
      code: error.code,
    };
  }

  if (error instanceof ProhibitedTargetError) {
    return {
      title: "Restricted network target",
      message: error.message,
      code: error.code,
    };
  }

  if (
    error instanceof ApiError &&
    error.serverCode?.toUpperCase() === "STORAGE" &&
    error.message.toLowerCase().includes("collection has been dropped")
  ) {
    return {
      title: "Dropped collection cannot be recreated yet",
      message:
        "The server still treats this collection name as dropped. Use a different collection name, or recreate the database before reusing the same name.",
      code: error.serverCode,
    };
  }

  if (error instanceof NotFoundError || error instanceof ApiError) {
    const errorObj = error as unknown as Record<string, unknown>;
    const code = typeof errorObj.code === "string" ? errorObj.code.toUpperCase() : "";
    const serverCode = typeof errorObj.serverCode === "string" ? errorObj.serverCode.toUpperCase() : "";
    if (
      code === "LDB_DATABASE_NOT_FOUND" ||
      serverCode === "DATABASE_NOT_FOUND" ||
      serverCode === "LDB_DATABASE_NOT_FOUND"
    ) {
      return {
        title: "Assigned database unavailable",
        message: "Your assigned database is currently unavailable. Please contact support.",
        code: serverCode || code,
      };
    }
    if (serverCode === "TENANT_ALLOCATION_NOT_FOUND") {
      return {
        title: "Tenant allocation unavailable",
        message: "The shared-hosting allocation could not be found. Please contact support.",
        code: serverCode,
      };
    }
    if (serverCode === "UNSUPPORTED_DATABASE_NAMESPACE") {
      return {
        title: "Database namespace incompatible",
        message: "The server does not accept this database scope. Reconnect through Dashboard or contact support.",
        code: serverCode,
      };
    }
  }

  if (
    error instanceof ApiError &&
    error.serverCode === "DATABASE_CREATE_UNSUPPORTED"
  ) {
    return {
      title: "Database creation unsupported",
      message:
        "This LioranDB server currently rejects database creation through the public API.",
      code: error.serverCode,
    };
  }

  if (
    error instanceof ApiError &&
    error.serverCode === "DATABASE_DROP_UNSUPPORTED"
  ) {
    return {
      title: "Database deletion unsupported",
      message:
        "This LioranDB server currently rejects database deletion through the public API.",
      code: error.serverCode,
    };
  }

  if (error instanceof PasswordChangeRequiredError) {
    return {
      title: "Password change required",
      message: "The server requires this account to change its password before continuing.",
      code: error.code,
    };
  }

  if (error instanceof SessionExpiredError) {
    return {
      title: "Session expired",
      message: "The LioranDB session expired. Please reconnect.",
      code: error.code,
      shouldClearSession: true,
    };
  }

  if (error instanceof AuthenticationError) {
    return {
      title: "Authentication failure",
      message: "The connection URI was rejected by the server.",
      code: error.code,
      shouldClearSession: true,
    };
  }

  if (error instanceof AuthorizationError) {
    const errorObj = error as unknown as Record<string, unknown>;
    const grpcStatus = typeof errorObj.grpcStatusName === "string" ? errorObj.grpcStatusName : undefined;
    const grpcStatusCode = typeof errorObj.grpcStatusCode === "number" ? errorObj.grpcStatusCode : undefined;
    const requestId = typeof errorObj.requestId === "string" ? errorObj.requestId : undefined;
    const serverCode = typeof errorObj.serverCode === "string" ? errorObj.serverCode : undefined;
    const operation = typeof errorObj.operation === "string" ? errorObj.operation : undefined;
    const endpoint = typeof errorObj.endpoint === "string" ? errorObj.endpoint : undefined;
    return {
      title: "Permission denied",
      message: "Your account is connected, but this action is not allowed for the current principal.",
      code: serverCode ?? error.code,
      grpcStatus,
      grpcStatusCode,
      requestId,
      serverCode,
      operation,
      endpoint,
      isAuthorizationError: true,
    };
  }

  if (error instanceof TlsError) {
    return {
      title: "TLS failure",
      message: "The server TLS configuration could not be negotiated.",
      code: error.code,
    };
  }

  if (error instanceof DnsResolutionError) {
    return {
      title: "DNS resolution failure",
      message: "The server hostname could not be resolved.",
      code: error.code,
    };
  }

  if (error instanceof TimeoutError) {
    return {
      title: "Timeout",
      message: "The request did not finish before the configured timeout.",
      code: error.code,
    };
  }

  if (error instanceof RequestAbortedError) {
    return {
      title: "Request cancelled",
      message: "The request was aborted before the server completed it.",
      code: error.code,
    };
  }

  if (error instanceof DuplicateKeyError) {
    return {
      title: "Duplicate key",
      message: "The write could not be applied because it would create a duplicate key.",
      code: error.code,
    };
  }

  if (error instanceof ConflictError) {
    return {
      title: "Conflict",
      message: "The server rejected the change because it conflicts with the current state.",
      code: error.code,
    };
  }

  if (error instanceof ValidationError || error instanceof ConfigurationError) {
    return {
      title: "Validation error",
      message: redactMessage(error.message),
      code: error.code,
    };
  }

  if (error instanceof NotFoundError) {
    return {
      title: "Not found",
      message: redactMessage(error.message),
      code: error.code,
    };
  }

  if (error instanceof ServerOverloadedError) {
    const errorObj = error as unknown as Record<string, unknown>;
    const grpcDetail = typeof errorObj.grpcStatusName === "string" ? errorObj.grpcStatusName : undefined;
    const grpcCode = typeof errorObj.grpcStatusCode === "number" ? errorObj.grpcStatusCode : undefined;
    const requestId = typeof errorObj.requestId === "string" ? errorObj.requestId : undefined;
    const serverCode = typeof errorObj.serverCode === "string" ? errorObj.serverCode : undefined;
    const suggestion = typeof errorObj.suggestion === "string" ? errorObj.suggestion : undefined;
    const operation = typeof errorObj.operation === "string" ? errorObj.operation : undefined;
    const endpoint = typeof errorObj.endpoint === "string" ? errorObj.endpoint : undefined;
    const retryAfterMs = typeof errorObj.retryAfterMS === "number" ? errorObj.retryAfterMS : undefined;

    return {
      title: "Server overloaded / rate limited",
      message: grpcDetail
        ? `${redactMessage(error.message)} (gRPC: ${grpcDetail})`
        : redactMessage(error.message),
      code: error.code,
      category: "server-overloaded",
      grpcStatus: grpcDetail,
      grpcStatusCode: grpcCode,
      requestId,
      serverCode,
      retryable: true,
      retryAfterMs,
      operation,
      endpoint,
      suggestion,
    };
  }

  if (error instanceof ServerUnavailableError) {
    const errorObj = error as unknown as Record<string, unknown>;
    const grpcDetail = typeof errorObj.grpcStatusName === "string" ? errorObj.grpcStatusName : undefined;
    const grpcCode = typeof errorObj.grpcStatusCode === "number" ? errorObj.grpcStatusCode : undefined;
    const requestId = typeof errorObj.requestId === "string" ? errorObj.requestId : undefined;
    const serverCode = typeof errorObj.serverCode === "string" ? errorObj.serverCode : undefined;
    const suggestion = typeof errorObj.suggestion === "string" ? errorObj.suggestion : undefined;
    const operation = typeof errorObj.operation === "string" ? errorObj.operation : undefined;
    const endpoint = typeof errorObj.endpoint === "string" ? errorObj.endpoint : undefined;

    return {
      title: "Server unavailable",
      message: grpcDetail
        ? `${redactMessage(error.message)} (gRPC: ${grpcDetail})`
        : redactMessage(error.message),
      code: error.code,
      category: "server-unavailable",
      grpcStatus: grpcDetail,
      grpcStatusCode: grpcCode,
      requestId,
      serverCode,
      retryable: true,
      operation,
      endpoint,
      suggestion,
    };
  }

  if (error instanceof ServerNotReadyError) {
    const errorObj = error as unknown as Record<string, unknown>;
    const grpcDetail = typeof errorObj.grpcStatusName === "string" ? errorObj.grpcStatusName : undefined;
    const grpcCode = typeof errorObj.grpcStatusCode === "number" ? errorObj.grpcStatusCode : undefined;
    const requestId = typeof errorObj.requestId === "string" ? errorObj.requestId : undefined;
    const serverCode = typeof errorObj.serverCode === "string" ? errorObj.serverCode : undefined;
    const suggestion = typeof errorObj.suggestion === "string" ? errorObj.suggestion : undefined;
    const operation = typeof errorObj.operation === "string" ? errorObj.operation : undefined;
    const endpoint = typeof errorObj.endpoint === "string" ? errorObj.endpoint : undefined;

    return {
      title: "Server not ready",
      message: grpcDetail
        ? `${redactMessage(error.message)} (gRPC: ${grpcDetail})`
        : redactMessage(error.message),
      code: error.code,
      category: "server-not-ready",
      grpcStatus: grpcDetail,
      grpcStatusCode: grpcCode,
      requestId,
      serverCode,
      retryable: true,
      operation,
      endpoint,
      suggestion,
    };
  }

  if (error instanceof ConnectionError || error instanceof NetworkError) {
    const errorObj = error as unknown as Record<string, unknown>;
    const grpcDetail = typeof errorObj.grpcStatusName === "string" ? errorObj.grpcStatusName : undefined;
    const grpcCode = typeof errorObj.grpcStatusCode === "number" ? errorObj.grpcStatusCode : undefined;
    const requestId = typeof errorObj.requestId === "string" ? errorObj.requestId : undefined;
    const serverCode = typeof errorObj.serverCode === "string" ? errorObj.serverCode : undefined;
    const suggestion = typeof errorObj.suggestion === "string" ? errorObj.suggestion : undefined;
    const operation = typeof errorObj.operation === "string" ? errorObj.operation : undefined;
    const endpoint = typeof errorObj.endpoint === "string" ? errorObj.endpoint : undefined;

    return {
      title: "Connection failure",
      message: grpcDetail
        ? `${redactMessage(error.message)} (gRPC: ${grpcDetail}, HTTP fallback disabled)`
        : `${redactMessage(error.message)} (gRPC transport, HTTP fallback disabled)`,
      code: error.code,
      category: "network",
      grpcStatus: grpcDetail,
      grpcStatusCode: grpcCode,
      requestId,
      serverCode,
      retryable: error.retryable,
      operation,
      endpoint,
      suggestion,
    };
  }

  if (error instanceof ApiError || error instanceof LioranDriverError) {
    const errorObj = error as unknown as Record<string, unknown>;
    const grpcDetail = typeof errorObj.grpcStatusName === "string" ? errorObj.grpcStatusName : undefined;
    const grpcCode = typeof errorObj.grpcStatusCode === "number" ? errorObj.grpcStatusCode : undefined;
    const requestId = typeof errorObj.requestId === "string" ? errorObj.requestId : undefined;
    const serverCode = error instanceof ApiError && error.serverCode ? error.serverCode : (typeof errorObj.serverCode === "string" ? errorObj.serverCode : undefined);
    const suggestion = typeof errorObj.suggestion === "string" ? errorObj.suggestion : undefined;
    const operation = typeof errorObj.operation === "string" ? errorObj.operation : undefined;
    const endpoint = typeof errorObj.endpoint === "string" ? errorObj.endpoint : undefined;

    return {
      title: "Driver error",
      message:
        serverCode
          ? `${redactMessage(error.message)} (${serverCode})`
          : redactMessage(error.message),
      code: serverCode ?? error.code,
      category: typeof errorObj.category === "string" ? errorObj.category : "unknown",
      grpcStatus: grpcDetail,
      grpcStatusCode: grpcCode,
      requestId,
      serverCode,
      retryable: error.retryable,
      operation,
      endpoint,
      suggestion,
    };
  }

  if (error instanceof Error) {
    return {
      title: "Unexpected error",
      message: redactMessage(error.message),
      code: "UNKNOWN",
    };
  }

  return {
    title: "Unexpected error",
    message: "The operation failed for an unknown reason.",
    code: "UNKNOWN",
  };
}
