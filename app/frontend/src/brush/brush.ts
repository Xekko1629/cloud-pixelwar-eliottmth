import { DEFAULT_MAX_BATCH_PIXELS, type DrawPixel } from '@pixelwar/shared/grid';
import { ApiError, type ApiClient } from '../api/client';
import { postPixels, type UserQuota } from '../api/grid';
import type { CanvasConfig } from '../realtime/feed';
import { MAX_BRUSH_SIZE, MIN_BRUSH_SIZE, Stroke, type BrushShape, type Point } from './stroke';

// The brush (WEB-05): a stroke is cut into POST /api/pixels requests of 500 pixels at most,
// sent while the stroke goes on. Same pipeline as one pixel: web-proxy publishes one
// pixel-draw event per pixel (ADR-0014), and the canvas only shows what the deltas bring.
//
// The refusals of a stroke are grouped in one message: after the stroke, /api/state says
// whether the last refusal belongs to one of its events.

export type StrokeStatus =
  | { status: 'idle' }
  | { status: 'drawing' | 'sending'; sent: number; covered: number }
  | { status: 'done'; sent: number; limited: boolean }
  | { status: 'rejected'; sent: number; reason: string }
  | { status: 'error'; sent: number; code: string };

export interface BrushState {
  size: number;
  shape: BrushShape;
  stroke: StrokeStatus;
}

export interface BrushContext {
  color(): number;
  config(): CanvasConfig | null;
  // Pixels the user may still draw this minute, null when unknown.
  remaining(): number | null;
  // Reads /api/state again; resolves with the new quota, or null.
  reloadQuota(): Promise<UserQuota | null>;
  // Out of quota as far as we know: asks the server again, on this try only.
  recheckQuota?(): Promise<void>;
  // Shows the pixels of the stroke at once, on the preview layer.
  preview?(pixels: readonly DrawPixel[]): void;
  // Takes back the preview of a refused stroke.
  forget?(pixels: readonly DrawPixel[]): void;
  // Counts the pixels sent against the known quota, before /api/state sees them. Counted
  // when sent, not when covered: the server charges them to the minute they reach it.
  consume?(count: number): void;
}

export interface BrushOptions {
  // Requests in flight at once for one stroke.
  concurrency?: number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  confirmAfterMs?: number;
}

export type BrushBlock = 'paused' | 'quota';
// One stroke being sent. It goes on after the pointer is up, and after a next stroke has
// started: a covered pixel is shown at once, so it is always sent, or taken back.
interface Run {
  stroke: Stroke;
  inFlight: number;
  sent: number;
  ended: boolean;
  failed: string | null;
  // The quota refused part of the stroke before publication (ADR-0017): stop sending.
  refused: string | null;
  eventIds: Set<string>;
  sentPixels: DrawPixel[];
}

export class Brush {
  private state: BrushState = { size: 4, shape: 'square', stroke: { status: 'idle' } };
  private readonly listeners = new Set<() => void>();
  private readonly concurrency: number;
  private readonly setTimer: (callback: () => void, ms: number) => unknown;
  private readonly confirmAfterMs: number;
  // Strokes still sending, oldest first: they share the requests in flight.
  private readonly runs: Run[] = [];
  private inFlight = 0;
  // The stroke the panel reports.
  private current: Run | null = null;

  constructor(private readonly api: ApiClient, private readonly context: BrushContext, options: BrushOptions = {}) {
    this.concurrency = options.concurrency ?? 4;
    this.setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
    this.confirmAfterMs = options.confirmAfterMs ?? 3000;
  }

  getState = (): BrushState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  setSize(size: number): void {
    const value = Math.round(size);
    if (Number.isFinite(value)) this.update({ size: Math.min(MAX_BRUSH_SIZE, Math.max(MIN_BRUSH_SIZE, value)) });
  }

  setShape(shape: BrushShape): void {
    this.update({ shape });
  }

  /** Pixels covered and not sent yet: they will count in the minute they are sent. */
  get unsent(): number {
    return this.runs.reduce((sum, run) => sum + run.stroke.pending, 0);
  }

  /** Why a stroke cannot start now, or null. */
  block(): BrushBlock | null {
    if (this.context.config()?.paused) return 'paused';
    if (this.available() === 0) return 'quota';
    return null;
  }

  // The known quota, less what earlier strokes have yet to send.
  private available(): number | null {
    const remaining = this.context.remaining();
    return remaining === null ? null : Math.max(0, remaining - this.unsent);
  }

  begin(point: Point | null): void {
    if (point === null) return;
    this.end();
    // The server may allow more (new minute, /admin ratelimit): the next try will know.
    if (this.block() === 'quota') void this.context.recheckQuota?.();
    if (this.block() !== null) return;
    const run: Run = {
      stroke: new Stroke({
        color: this.context.color(),
        size: this.state.size,
        shape: this.state.shape,
        grid: this.context.config()?.size ?? null,
        budget: this.available() ?? Number.POSITIVE_INFINITY,
      }),
      inFlight: 0, sent: 0, ended: false, failed: null, refused: null, eventIds: new Set(), sentPixels: [],
    };
    this.runs.push(run);
    this.current = run;
    this.extend(point);
  }

  extend(point: Point | null): void {
    const run = this.current;
    if (!run || run.ended || point === null) return;
    const added = run.stroke.moveTo(point);
    this.context.preview?.(run.stroke.recent(added));
    this.pump();
    this.report(run);
  }

  /** The pointer is up: send what is left, then group the refusals. */
  end(): void {
    const run = this.current;
    if (!run || run.ended) return;
    run.ended = true;
    this.pump();
    this.report(run);
  }

  // Sends full batches while a stroke goes on, and the rest once it has ended, older
  // strokes first. After a failure or a refusal, the rest of that stroke is not sent.
  private pump(): void {
    for (const run of [...this.runs]) {
      const { stroke } = run;
      const stopped = run.failed !== null || run.refused !== null;
      while (!stopped && this.inFlight < this.concurrency &&
        (stroke.pending >= DEFAULT_MAX_BATCH_PIXELS || (run.ended && stroke.pending > 0))) {
        void this.send(run, stroke.take());
      }
      if (run.ended && run.inFlight === 0 && (stopped || stroke.pending === 0)) this.finish(run);
    }
  }

  private async send(run: Run, pixels: DrawPixel[]): Promise<void> {
    this.inFlight += 1;
    run.inFlight += 1;
    this.context.consume?.(pixels.length);
    try {
      const accepted = await postPixels(this.api, pixels);
      for (const eventId of accepted.eventIds) run.eventIds.add(eventId);
      // Only the first pixels of the request may be granted: the others will never be drawn.
      const granted = pixels.slice(0, accepted.eventIds.length);
      run.sent += granted.length;
      run.sentPixels.push(...granted);
      if (accepted.refused) {
        this.context.forget?.(pixels.slice(granted.length));
        run.refused ??= accepted.refused.reason;
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 429) {
        // Refused before publication: certain, unlike a failure. Nothing of it will be drawn.
        this.context.forget?.(pixels);
        run.refused ??= error.code;
      } else {
        // The rest of the stroke is dropped, never sent again automatically: the outcome
        // of a failed request is uncertain (docs/web-proxy.md).
        run.failed ??= typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : 'network';
      }
    } finally {
      this.inFlight -= 1;
      run.inFlight -= 1;
    }
    this.pump();
    this.report(run);
  }

  private finish(run: Run): void {
    this.runs.splice(this.runs.indexOf(run), 1);
    // Covered but never sent (failure or refusal): it will not be drawn.
    const unsent = run.stroke.take(Number.POSITIVE_INFINITY);
    if (unsent.length > 0) this.context.forget?.(unsent);
    if (run.failed !== null || run.refused !== null) {
      this.setStroke(run, run.failed !== null
        ? { status: 'error', sent: run.sent, code: run.failed }
        : { status: 'rejected', sent: run.sent, reason: run.refused! });
      void this.context.reloadQuota();
      return;
    }
    this.setStroke(run, { status: 'done', sent: run.sent, limited: run.stroke.exhausted });
    if (run.sent > 0) this.setTimer(() => void this.confirm(run), this.confirmAfterMs);
  }

  private async confirm(run: Run): Promise<void> {
    const quota = await this.context.reloadQuota();
    const rejection = quota?.lastRejection;
    if (!rejection || !run.eventIds.has(rejection.eventId)) return;
    // Part of the stroke was refused: what is not on the canvas by now will not come.
    this.context.forget?.(run.sentPixels);
    this.setStroke(run, { status: 'rejected', sent: run.sent, reason: rejection.reason });
  }

  private report(run: Run): void {
    if (!this.runs.includes(run)) return;
    this.setStroke(run, { status: run.ended ? 'sending' : 'drawing', sent: run.sent, covered: run.stroke.count });
  }

  // Only the latest stroke reports; an older one finishes silently.
  private setStroke(run: Run, stroke: StrokeStatus): void {
    if (run === this.current) this.update({ stroke });
  }

  private update(patch: Partial<BrushState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
}
