import { randomBytes } from 'node:crypto';
import type { createObservability } from './runtime';

/** A request export at least this long is logged (telemetry.flush_slow). */
export const SLOW_FLUSH_MS = 250;
import type { DrawObservation, FunctionOutcome, FunctionReason, PixelSource } from './metrics';
import type { Severity } from './logger';

type Runtime = ReturnType<typeof createObservability>;
type Carrier = { correlation_id: string; traceparent: string };
type Service = 'discord-proxy' | 'web-proxy' | 'tile-reader' | 'command-worker' | 'draw-worker' | 'discord-notifier' | 'admin-worker' | 'render-worker'
  | 'snapshot-worker' | 'snapshot-notifier' | 'draw-shard';
export interface FunctionOperation {
  attributes(): Carrier;
  logFields(): Record<string, string | boolean>;
  log(severity: Severity, message: string, eventType: string): void;
  outcome(value: FunctionOutcome, reason?: FunctionReason): void;
  source(value: PixelSource): void;
  drawResult(result: DrawObservation): void;
  notificationAge(createdAt: number): void;
}
export interface FunctionTelemetry {
  /** Root span of a public request; the name defaults to the Discord draw route. */
  request<T>(correlationId: string, work: (operation: FunctionOperation) => Promise<T>, name?: string): Promise<T>;
  message<T>(name: string, attributes: Carrier, work: (operation: FunctionOperation) => Promise<T>): Promise<T>;
}
interface Options {
  getRuntime?: () => Runtime | Promise<Runtime>;
  writeLog?: (line: string) => void;
  now?: () => number;
}

const warner = (service: Service, write: (line: string) => void) => (event: string, fields: Record<string, string | number> = {}) => {
  try { write(`${JSON.stringify({ severity: 'WARNING', function: service, event_type: event, ...fields })}\n`); } catch { /* Best effort only. */ }
};

/** The lazy SDK of one function instance: Google exporters in dev/prd, none in tests. */
function lazyRuntime(service: Service, write: (line: string) => void, getRuntime?: Options['getRuntime']) {
  const warning = warner(service, write);
  const initialize = async (): Promise<Runtime> => {
    if (getRuntime) return getRuntime();
    const config = { serviceName: service, projectId: process.env.GOOGLE_CLOUD_PROJECT ?? '',
      environment: process.env.APP_ENV === 'prd' ? 'prd' as const : 'dev' as const,
      region: process.env.FUNCTION_REGION || process.env.GOOGLE_CLOUD_REGION || 'unknown',
      serviceVersion: process.env.K_REVISION, exportTimeoutMillis: 500, writeLog: write,
      onExportFailure: (signal: string, reason: string) => { warning('telemetry.export_failed', { signal, reason }); } };
    // Cloud Monitoring rejects every point of an unknown region: export nothing rather than fail each minute.
    if (process.env.NODE_ENV !== 'test' && config.projectId && config.region !== 'unknown' && ['dev', 'prd'].includes(process.env.APP_ENV ?? '')) {
      const { createGoogleObservability } = await import('./google');
      return createGoogleObservability(config);
    }
    if (process.env.NODE_ENV !== 'test' && config.projectId) warning('telemetry.export_not_configured');
    const { createObservability } = await import('./runtime');
    return createObservability(config);
  };
  let runtime: Promise<Runtime | undefined> | undefined;
  return () => runtime ??= initialize().catch(() => { warning('telemetry.initialization_failed'); return undefined; });
}

/**
 * Draw results observed in batches (draw-shard, ADR-0018): the same metrics as a draw-worker
 * result (pixelwar.draw.result_pixels, pixelwar.draw.result_age), without a span nor an export
 * per message. flush() exports the metrics at most every 10 s (flushRequest), after a batch,
 * while its requests still hold the CPU.
 */
export function createResultMetrics(service: Service, options: Options = {}) {
  const write = options.writeLog ?? ((line: string) => { process.stdout.write(line); });
  const warning = warner(service, write);
  const get = lazyRuntime(service, write, options.getRuntime);
  return {
    record(result: DrawObservation): void {
      void get().then((obs) => { obs?.functions.drawResult(result); }).catch(() => { warning('telemetry.operation_failed'); });
    },
    async flush(): Promise<void> {
      try { await (await get())?.flushRequest(); } catch { warning('telemetry.flush_failed', { flush_ms: 0 }); }
    },
  };
}

/** One lazy SDK per function instance. Never logs errors/credentials or replays business work on SDK failure. */
export function createFunctionTelemetry(service: Service, options: Options = {}): FunctionTelemetry {
  const write = options.writeLog ?? ((line: string) => { process.stdout.write(line); });
  const now = options.now ?? Date.now;
  const warning = warner(service, write);
  const get = lazyRuntime(service, write, options.getRuntime);

  async function run<T>(request: boolean, name: string, attributes: Carrier, work: (operation: FunctionOperation) => Promise<T>): Promise<T> {
    const obs = await get();
    const started = performance.now();
    let source: PixelSource = 'discord';
    let outcome: FunctionOutcome = 'error';
    let reason: FunctionReason = 'none';
    const safe = <V>(action: () => V, fallback: V): V => {
      try { return action(); } catch { warning('telemetry.operation_failed'); return fallback; }
    };
    const operation: FunctionOperation = {
      attributes: () => safe(() => {
        const carrier = obs?.attributes();
        return carrier ? { correlation_id: carrier.correlation_id, traceparent: carrier.traceparent } : attributes;
      }, attributes),
      logFields: () => safe(() => obs?.logFields() ?? {}, {}),
      log: (severity, message, eventType) => { safe(() => {
        if (obs) obs.log(severity, message, { event_type: eventType });
        else write(`${JSON.stringify({ severity, message, function: service, event_type: eventType, correlation_id: attributes.correlation_id })}\n`);
      }, undefined); },
      outcome: (value, code = 'none') => { outcome = value; reason = code; },
      source: (value) => { source = value; },
      drawResult: (result) => { safe(() => { obs?.functions.drawResult(result); }, undefined); },
      notificationAge: (createdAt) => { safe(() => { obs?.functions.notificationAge(Math.max(0, now() - createdAt) / 1000); }, undefined); },
    };
    let invoked = false;
    let failed = false;
    let failure: unknown;
    let value!: T;
    let pending: Promise<T> | undefined;
    const invoke = () => pending ??= (async () => {
      invoked = true;
      try { value = await work(operation); return value; }
      catch (error) { failed = true; failure = error; outcome = 'error'; throw error; }
    })();
    try {
      if (!obs) return await invoke();
      try {
        if (request) await obs.request(name, {}, invoke, attributes.correlation_id);
        else await obs.message(name, attributes, invoke);
      } catch {
        if (failed) throw failure;
        warning('telemetry.operation_failed');
        if (!invoked) await invoke();
      }
      return value;
    } finally {
      safe(() => { obs?.functions.attempt(source, outcome, reason, Math.max(0, performance.now() - started) / 1000); }, undefined);
      // The request keeps its Cloud Run slot until this export ends: a slow one means 429s.
      const flushing = performance.now();
      let failed = false;
      try { await obs?.flushRequest(); } catch { failed = true; }
      const flush_ms = Math.round(performance.now() - flushing);
      // The reason of each failed export is logged by the exporter (telemetry.export_failed).
      if (failed) warning('telemetry.flush_failed', { flush_ms });
      else if (flush_ms >= SLOW_FLUSH_MS) warning('telemetry.flush_slow', { flush_ms });
    }
  }
  return {
    request<T>(correlationId: string, work: (operation: FunctionOperation) => Promise<T>, name = 'discord.interactions.draw') {
      const attributes = { correlation_id: correlationId, traceparent: `00-${randomBytes(16).toString('hex')}-${randomBytes(8).toString('hex')}-00` };
      return run(true, name, attributes, work);
    },
    message: <T>(name: string, attributes: Carrier, work: (operation: FunctionOperation) => Promise<T>) => run(false, name, attributes, work),
  };
}
