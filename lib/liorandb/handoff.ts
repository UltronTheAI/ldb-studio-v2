import { validateConnectionTarget } from './connection';
import { emitStudioDiagnostic, type StudioDiagnosticStage } from './errors';

const DEFAULT_API_ORIGIN = 'https://api.liorandb.com';
const HANDOFF_TIMEOUT_MS = 8_000;
export type StudioHandoffStage = StudioDiagnosticStage;
export type StudioHandoffErrorCode = 'HANDOFF_INVALID' | 'HANDOFF_EXPIRED' | 'HANDOFF_REPLAYED' | 'HANDOFF_CONNECTION_INVALID' | 'DASHBOARD_UNAVAILABLE' | 'DASHBOARD_HTTP_ERROR';
export class StudioHandoffError extends Error {
  readonly code: StudioHandoffErrorCode; readonly stage: StudioHandoffStage; readonly httpStatus?: number;
  constructor(stage: StudioHandoffStage, code: StudioHandoffErrorCode, message: string, httpStatus?: number) { super(message); this.name = 'StudioHandoffError'; this.stage = stage; this.code = code; this.httpStatus = httpStatus; }
}
function exchangeEndpoint(): string {
  const configured = process.env.LIORANDB_API_ORIGIN?.trim() || DEFAULT_API_ORIGIN;
  try { const origin = new URL(configured); if (origin.protocol !== 'https:') throw new Error(); return new URL('/api/studio/handoff', origin).toString(); } catch { throw new StudioHandoffError('DASHBOARD_REDEMPTION', 'DASHBOARD_UNAVAILABLE', 'Studio handoff is not configured correctly.'); }
}
function ticket(value: string): string {
  const normalized = value.trim();
  if (!normalized || normalized.length > 32_768 || !/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*){4}$/.test(normalized)) throw new StudioHandoffError('DASHBOARD_REDEMPTION', 'HANDOFF_INVALID', 'This Studio handoff is invalid or has expired. Return to Dashboard and open Studio again.');
  return normalized;
}
export async function exchangeStudioHandoff(rawToken: string): Promise<{ connectionUri: string; databaseName: string; deploymentMode: 'dedicated' | 'shared'; instanceId: string }> {
  const token = ticket(rawToken);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), HANDOFF_TIMEOUT_MS);
  const started = Date.now();
  try {
    let response: Response;
    try { response = await fetch(exchangeEndpoint(), { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json', Origin: 'https://studio.liorandb.com' }, body: JSON.stringify({ token }), cache: 'no-store', redirect: 'error', signal: controller.signal }); }
    catch { throw new StudioHandoffError('DASHBOARD_REDEMPTION', 'DASHBOARD_UNAVAILABLE', 'Studio could not reach the API to complete the handoff.'); }
    const payload = await response.json().catch(() => null) as { connectionUri?: unknown; databaseName?: unknown; deploymentMode?: unknown; instanceId?: unknown; code?: unknown } | null;
    const code = typeof payload?.code === 'string' ? payload.code.toUpperCase() : '';
    if (response.status === 401 && code === 'HANDOFF_REPLAYED') throw new StudioHandoffError('DASHBOARD_REDEMPTION', 'HANDOFF_REPLAYED', 'This Studio handoff was already used. Return to Dashboard and open Studio again.', response.status);
    if (response.status === 401) throw new StudioHandoffError('DASHBOARD_REDEMPTION', 'HANDOFF_EXPIRED', 'This Studio handoff is invalid, expired, or was already used. Return to Dashboard and open Studio again.', response.status);
    if (!response.ok) throw new StudioHandoffError('DASHBOARD_REDEMPTION', 'DASHBOARD_HTTP_ERROR', 'The API could not complete the Studio handoff. Return to Dashboard and try again.', response.status);
    if (typeof payload?.connectionUri !== 'string' || typeof payload.databaseName !== 'string' || typeof payload.instanceId !== 'string' || (payload.deploymentMode !== 'dedicated' && payload.deploymentMode !== 'shared')) throw new StudioHandoffError('DASHBOARD_REDEMPTION', 'HANDOFF_CONNECTION_INVALID', 'The API returned an invalid Studio connection. Return to Dashboard and try again.', response.status);
    const metadata = validateConnectionTarget(payload.connectionUri);
    emitStudioDiagnostic({ stage: 'DASHBOARD_REDEMPTION', success: true, durationMs: Date.now() - started, host: metadata.host, port: metadata.port, expectedDatabaseName: payload.databaseName, deploymentMode: payload.deploymentMode });
    return { connectionUri: payload.connectionUri, databaseName: payload.databaseName, deploymentMode: payload.deploymentMode, instanceId: payload.instanceId };
  } catch (error) {
    emitStudioDiagnostic({ stage: 'DASHBOARD_REDEMPTION', success: false, durationMs: Date.now() - started, error });
    throw error;
  } finally { clearTimeout(timeout); }
}
