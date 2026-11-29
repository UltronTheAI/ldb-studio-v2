import {
  ClientClosedError,
  ConfigurationError,
  ConnectionError,
  DnsResolutionError,
  LioranDBClient,
  TlsError,
  type TransportResponseDiagnostics,
} from "@liorandb/driver";
import {
  canonicalizeConnectionUri,
  normalizeConnectionUri,
  parseStudioConnectionUri,
  validateConnectionTarget,
} from "./connection";
import type { StudioDiagnosticStage } from "./errors";

export interface DiagnosticEvent {
  readonly durationMs: number;
  readonly transport: string;
  readonly operation: string;
  readonly ok: boolean;
  readonly statusCode: number | null;
  readonly requestId: string | null;
}

export interface ClientExecutionOptions {
  readonly allowLocal?: boolean;
  readonly sessionId?: string;
  readonly onStage?: (event: ClientStageEvent) => void;
}

export interface ClientStageEvent {
  readonly stage: Extract<
    StudioDiagnosticStage,
    | "HTTPS_AUTHENTICATION"
    | "AUTH_TOKEN_RECEIVED"
    | "DRIVER_INITIALIZATION"
    | "GRPC_CHANNEL_INITIALIZATION"
    | "GRPC_CONNECTION"
  >;
  readonly success: boolean;
  readonly durationMs: number;
  readonly error?: unknown;
  readonly skipped?: boolean;
}

interface ConfiguredClient {
  readonly client: LioranDBClient;
  readonly username?: string;
  readonly password?: string;
}

interface PooledClient {
  readonly client: LioranDBClient;
  readonly sessionId: string;
  readonly connectionUri: string;
  lastUsedAt: number;
  inFlight: number;
  readonly activeDiagnostics: Set<DiagnosticEvent[]>;
}

// Session-isolated connection pool to avoid gRPC channel churn and connection storms.
// Each active user session gets its own dedicated client instance with complete credential separation.
const clientPool = new Map<string, PooledClient>();
const clientInitialization = new Map<string, Promise<PooledClient>>();
// Keep the process-wide pool small for shared hosting. Each entry is isolated
// by session/tenant and owns a gRPC channel, so an oversized pool wastes RAM.
const MAX_POOLED_CLIENTS = 8;
const IDLE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

function isFatalConnectionError(error: unknown): boolean {
  return (
    error instanceof ConnectionError ||
    error instanceof DnsResolutionError ||
    error instanceof TlsError ||
    error instanceof ClientClosedError
  );
}

function sweepIdleClients(): void {
  const now = Date.now();
  for (const [sessionId, entry] of clientPool.entries()) {
    if (entry.inFlight === 0 && now - entry.lastUsedAt > IDLE_TIMEOUT_MS) {
      clientPool.delete(sessionId);
      void entry.client.close().catch(() => {});
    }
  }
}

function createConfiguredClient(
  normalizedConnectionUri: string,
  options?: Pick<ClientExecutionOptions, "allowLocal" | "onStage">,
): ConfiguredClient {
  const initializationStartedAt = Date.now();
  try {
    const { parsed } = parseStudioConnectionUri(normalizedConnectionUri, {
      transport: "grpc",
      allowHttpFallback: false,
      logoutOnClose: false,
      grpcChannels: 1,
    });
    // Keep credentials out of the client config so connect() cannot attempt
    // implicit authentication against the operation endpoint. Authenticate
    // explicitly through the driver's HTTPS AuthService first.
    const client = new LioranDBClient({
      host: parsed.host,
      port: parsed.port,
      protocol: parsed.protocol,
      database: parsed.database,
      tls: parsed.tls,
      timeoutMS: parsed.timeoutMS,
      connectTimeoutMS: parsed.connectTimeoutMS,
      requestTimeoutMS: parsed.requestTimeoutMS,
      maxRetries: parsed.maxRetries,
      retryDelayMS: parsed.retryDelayMS,
      autoRefreshTokens: parsed.autoRefreshTokens,
      appName: parsed.appName,
      authSource: parsed.authSource,
      logoutOnClose: false,
      transport: "grpc",
      allowHttpFallback: false,
      grpcChannels: 1,
    });

    if (client.options.transport !== "grpc" || client.options.allowHttpFallback !== false) {
      throw new ConfigurationError(
        "LioranDB Studio enforces exclusive gRPC transport with HTTP fallback disabled.",
      );
    }

    options?.onStage?.({
      stage: "DRIVER_INITIALIZATION",
      success: true,
      durationMs: Date.now() - initializationStartedAt,
    });
    return {
      client,
      username: parsed.username,
      password: parsed.password,
    };
  } catch (error) {
    options?.onStage?.({
      stage: "DRIVER_INITIALIZATION",
      success: false,
      durationMs: Date.now() - initializationStartedAt,
      error,
    });
    throw error;
  }
}

async function authenticateAndConnect(
  configured: ConfiguredClient,
  options?: Pick<ClientExecutionOptions, "onStage">,
): Promise<LioranDBClient> {
  const { client, username, password } = configured;

  if (username && password) {
    const authenticationStartedAt = Date.now();
    try {
      await client.auth.login(username, password);
      options?.onStage?.({
        stage: "HTTPS_AUTHENTICATION",
        success: true,
        durationMs: Date.now() - authenticationStartedAt,
      });
      options?.onStage?.({
        stage: "AUTH_TOKEN_RECEIVED",
        success: true,
        durationMs: 0,
      });
    } catch (error) {
      options?.onStage?.({
        stage: "HTTPS_AUTHENTICATION",
        success: false,
        durationMs: Date.now() - authenticationStartedAt,
        error,
      });
      options?.onStage?.({
        stage: "AUTH_TOKEN_RECEIVED",
        success: false,
        durationMs: 0,
        error,
      });
      await client.close().catch(() => {});
      throw error;
    }
  } else {
    options?.onStage?.({
      stage: "HTTPS_AUTHENTICATION",
      success: true,
      skipped: true,
      durationMs: 0,
    });
    options?.onStage?.({
      stage: "AUTH_TOKEN_RECEIVED",
      success: true,
      skipped: true,
      durationMs: 0,
    });
  }

  const grpcStartedAt = Date.now();
  try {
    await client.connect();
    options?.onStage?.({
      stage: "GRPC_CHANNEL_INITIALIZATION",
      success: true,
      durationMs: Date.now() - grpcStartedAt,
    });
    options?.onStage?.({
      stage: "GRPC_CONNECTION",
      success: true,
      durationMs: Date.now() - grpcStartedAt,
    });
    return client;
  } catch (error) {
    options?.onStage?.({
      stage: "GRPC_CHANNEL_INITIALIZATION",
      success: false,
      durationMs: Date.now() - grpcStartedAt,
      error,
    });
    options?.onStage?.({
      stage: "GRPC_CONNECTION",
      success: false,
      durationMs: Date.now() - grpcStartedAt,
      error,
    });
    await client.close().catch(() => {});
    throw error;
  }
}

async function initializePooledClient(
  sessionId: string,
  connectionUri: string,
  options?: ClientExecutionOptions,
): Promise<PooledClient> {
  if (clientPool.size >= MAX_POOLED_CLIENTS) {
    let oldestKey: string | null = null;
    let oldestTime = Number.POSITIVE_INFINITY;
    for (const [key, item] of clientPool.entries()) {
      if (item.inFlight === 0 && item.lastUsedAt < oldestTime) {
        oldestTime = item.lastUsedAt;
        oldestKey = key;
      }
    }
    if (oldestKey) {
      const evicted = clientPool.get(oldestKey);
      clientPool.delete(oldestKey);
      void evicted?.client.close().catch(() => {});
    }
  }

  const normalizedConnectionUri = normalizeConnectionUri(connectionUri);
  validateConnectionTarget(normalizedConnectionUri, options);
  const configured = createConfiguredClient(normalizedConnectionUri, options);
  const client = configured.client;

  const activeDiagnostics = new Set<DiagnosticEvent[]>();
  client.setResponseObserver((event: TransportResponseDiagnostics) => {
    const diag: DiagnosticEvent = {
      durationMs: event.durationMS,
      transport: event.transport,
      operation: event.operation,
      ok: event.ok,
      statusCode: event.grpcStatusCode ?? event.httpStatus ?? null,
      requestId: event.requestId ?? null,
    };
    for (const diagList of activeDiagnostics) diagList.push(diag);
  });

  try {
    await authenticateAndConnect(configured, options);
    const entry: PooledClient = {
      client,
      sessionId,
      connectionUri,
      lastUsedAt: Date.now(),
      inFlight: 0,
      activeDiagnostics,
    };
    clientPool.set(sessionId, entry);
    return entry;
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
}

// Background sweep for idle connections (unref to avoid hanging tests or processes)
if (typeof setInterval !== "undefined") {
  const timer = setInterval(sweepIdleClients, 60_000);
  if (timer && typeof timer === "object" && "unref" in timer) {
    (timer as { unref: () => void }).unref();
  }
}

// Process shutdown cleanup
if (typeof process !== "undefined" && typeof process.once === "function") {
  const onShutdown = () => {
    void closeAllPooledClients();
  };
  process.once("SIGTERM", onShutdown);
  process.once("SIGINT", onShutdown);
}

export async function evictLioranClient(sessionId?: string): Promise<void> {
  if (!sessionId) return;
  const entry = clientPool.get(sessionId);
  if (entry) {
    clientPool.delete(sessionId);
    await entry.client.close().catch(() => {});
  }
}

export async function closeAllPooledClients(): Promise<void> {
  const entries = Array.from(clientPool.values());
  clientPool.clear();
  await Promise.allSettled(entries.map((entry) => entry.client.close().catch(() => {})));
}

export function getClientPoolStats(): { size: number; activeSessions: string[] } {
  return {
    size: clientPool.size,
    activeSessions: Array.from(clientPool.keys()),
  };
}

export async function createLioranClient(
  connectionUri: string,
  diagnostics?: DiagnosticEvent[],
  options?: Pick<ClientExecutionOptions, "allowLocal" | "onStage">,
): Promise<LioranDBClient> {
  // Validate the target address before attempting any network connection
  const normalizedConnectionUri = normalizeConnectionUri(connectionUri);
  validateConnectionTarget(normalizedConnectionUri, options);

  const configured = createConfiguredClient(normalizedConnectionUri, options);
  const client = configured.client;

  if (diagnostics) {
    client.setResponseObserver((event: TransportResponseDiagnostics) => {
      diagnostics.push({
        durationMs: event.durationMS,
        transport: event.transport,
        operation: event.operation,
        ok: event.ok,
        statusCode: event.grpcStatusCode ?? event.httpStatus ?? null,
        requestId: event.requestId ?? null,
      });
    });
  }

  try {
    await authenticateAndConnect(configured, options);
    return client;
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
}

export async function withLioranClient<T>(
  connectionUri: string,
  callback: (client: LioranDBClient, diagnostics: DiagnosticEvent[]) => Promise<T>,
  options?: ClientExecutionOptions | string,
): Promise<T> {
  const diagnostics: DiagnosticEvent[] = [];
  const sessionId = typeof options === "string" ? options : options?.sessionId;
  const executionOptions = typeof options === "string" ? undefined : options;
  const connectionKey = canonicalizeConnectionUri(connectionUri);

  // If no sessionId is provided (e.g. testing credentials in connectAction before session creation),
  // use a transient connection that is closed upon completion.
  if (!sessionId) {
    const client = await createLioranClient(connectionKey, diagnostics, executionOptions);
    try {
      return await callback(client, diagnostics);
    } finally {
      await client.close().catch(() => {});
    }
  }

  // Pooled connection path with strict session/tenant isolation
  sweepIdleClients();

  let entry = clientPool.get(sessionId);

  // If cached client has mismatched URI or became disconnected, evict it
  if (entry && (entry.connectionUri !== connectionKey || !entry.client.isConnected())) {
    clientPool.delete(sessionId);
    void entry.client.close().catch(() => {});
    entry = undefined;
  }

  if (!entry) {
    let pending = clientInitialization.get(sessionId);
    if (!pending) {
      pending = initializePooledClient(sessionId, connectionKey, executionOptions);
      clientInitialization.set(sessionId, pending);
    }
    try {
      entry = await pending;
    } finally {
      if (clientInitialization.get(sessionId) === pending) {
        clientInitialization.delete(sessionId);
      }
    }
  }

  entry.lastUsedAt = Date.now();
  entry.inFlight += 1;
  entry.activeDiagnostics.add(diagnostics);

  try {
    return await callback(entry.client, diagnostics);
  } catch (error) {
    if (isFatalConnectionError(error)) {
      clientPool.delete(sessionId);
      void entry.client.close().catch(() => {});
    }
    throw error;
  } finally {
    entry.activeDiagnostics.delete(diagnostics);
    entry.inFlight = Math.max(0, entry.inFlight - 1);
    entry.lastUsedAt = Date.now();
  }
}
