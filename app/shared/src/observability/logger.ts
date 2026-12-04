import { ROOT_CONTEXT, trace, isSpanContextValid, TraceFlags, type Context } from '@opentelemetry/api';
import { correlationKey } from './context';

export type Severity = 'DEBUG' | 'INFO' | 'WARNING' | 'ERROR' | 'CRITICAL';
export interface LogFields {
  event_type?: string;
  correlation_id?: string;
  user_id?: string;
  reason?: string;
  pixels_requested?: number;
  pixels_granted?: number;
  pixels_refused?: number;
  messages?: number;
  shards?: number;
  message_ids?: readonly string[];
  batch_id?: string;
  'logging.googleapis.com/trace'?: string;
  'logging.googleapis.com/spanId'?: string;
  'logging.googleapis.com/trace_sampled'?: boolean;
}

/** Only these optional fields are copied: a log call never spreads a request or an Error. */
const SAFE_LOG_FIELDS = [
  'reason', 'pixels_requested', 'pixels_granted', 'pixels_refused', 'messages', 'shards', 'message_ids', 'batch_id',
] as const;
const SAFE_TRACE_FIELDS = [
  'logging.googleapis.com/trace', 'logging.googleapis.com/spanId', 'logging.googleapis.com/trace_sampled',
] as const;

export interface LoggerOptions {
  serviceName: string;
  projectId: string;
  activeContext?: () => Context;
  write?: (line: string) => void;
}

/** Safe context fields for an existing structured log; never carries baggage or payloads. */
export function logContextFields(active: Context, projectId: string): Record<string, string | boolean> {
  const fields: Record<string, string | boolean> = {};
  const correlation = active.getValue(correlationKey);
  if (typeof correlation === 'string') fields.correlation_id = correlation;
  const span = trace.getSpanContext(active);
  if (span && isSpanContextValid(span)) {
    fields['logging.googleapis.com/trace'] = `projects/${projectId}/traces/${span.traceId}`;
    fields['logging.googleapis.com/spanId'] = span.spanId;
    fields['logging.googleapis.com/trace_sampled'] = Boolean(span.traceFlags & TraceFlags.SAMPLED);
  }
  return fields;
}

export function createLogger(options: LoggerOptions) {
  const write = options.write ?? ((line: string) => { process.stdout.write(line); });

  return (severity: Severity, message: string, fields: LogFields = {}): void => {
    const active = options.activeContext?.() ?? ROOT_CONTEXT;
    const record: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      severity,
      message,
      function: options.serviceName,
      event_type: fields.event_type ?? null,
      correlation_id: active.getValue(correlationKey) ?? fields.correlation_id ?? null,
      user_id: fields.user_id ?? null,
    };
    for (const key of SAFE_TRACE_FIELDS) {
      if (fields[key] !== undefined) record[key] = fields[key];
    }
    Object.assign(record, logContextFields(active, options.projectId));
    // Only known fields: never spread a request, message, token or Error object.
    for (const key of SAFE_LOG_FIELDS) {
      if (fields[key] !== undefined) record[key] = fields[key];
    }
    write(`${JSON.stringify(record)}\n`);
  };
}
