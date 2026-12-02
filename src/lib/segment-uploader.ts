import type { UploadActivity } from "@/lib/upload-activity";

/** Waits before retry 1, 2 and 3. A segment gets four attempts in one round. */
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000, 8_000];

export interface RecordingSegment {
  /** Position in the session. Segments play in ascending order. */
  index: number;
  blob: Blob;
  /** Length in seconds, when the browser could work it out. */
  duration: number | null;
}

export interface SegmentUploaderDeps {
  /** Send the file to storage and return its URL. Must throw when the upload fails. */
  upload(segment: RecordingSegment, attempt: number): Promise<string>;
  /** Save the URL as one entry in the session's recording list. Must throw on failure. */
  save(entry: { index: number; url: string; duration: number | null }): Promise<void>;
  activity: UploadActivity;
  sleep?: (ms: number) => Promise<void>;
  retryDelaysMs?: readonly number[];
  onError?: (message: string, error: unknown) => void;
}

export interface FlushResult {
  /** Index of every segment that is in storage and saved on the session. */
  saved: number[];
  /** Index of every segment that still has not made it, after all retries. */
  failed: number[];
}

interface SegmentState {
  index: number;
  duration: number | null;
  /** Dropped once the segment is saved, so a long interview does not keep all its audio in memory. */
  blob: Blob | null;
  /** Set once the file is in storage, so a later retry only repeats the save. */
  url: string | null;
  saved: boolean;
  /** Number of upload attempts so far. The caller uses it to pick a new file name. */
  uploadAttempts: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Uploads recording segments while the interview runs and keeps the ones that fail.
 *
 * Each segment goes through two steps: upload the file, then save its URL on the session.
 * Both steps retry with backoff. A segment that still fails stays in memory so `flush`
 * (called when the session ends) can try it again.
 */
export class SegmentUploader {
  private readonly states = new Map<number, SegmentState>();
  private readonly inFlight = new Map<number, Promise<void>>();
  // Saves are one at a time: each save reads the session's recording list and writes it back.
  private saveQueue: Promise<void> = Promise.resolve();
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly delays: readonly number[];

  constructor(private readonly deps: SegmentUploaderDeps) {
    this.sleep = deps.sleep ?? defaultSleep;
    this.delays = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  }

  /** Start uploading a finished segment. Does not wait for the upload. */
  enqueue(segment: RecordingSegment): void {
    if (this.states.has(segment.index)) return;
    this.states.set(segment.index, {
      index: segment.index,
      duration: segment.duration,
      blob: segment.blob,
      url: null,
      saved: false,
      uploadAttempts: 0,
    });
    this.start(segment.index);
  }

  /** True while any upload or save is running. */
  get isUploading(): boolean {
    return this.inFlight.size > 0;
  }

  /** Segments that ran out of retries and wait for the next `flush`. */
  get failedIndexes(): number[] {
    return [...this.states.values()]
      .filter((s) => !s.saved && !this.inFlight.has(s.index))
      .map((s) => s.index)
      .sort((a, b) => a - b);
  }

  /**
   * Wait for running uploads, then try every failed segment once more.
   * Call it when the session ends. It never throws.
   */
  async flush(): Promise<FlushResult> {
    await Promise.all(this.inFlight.values());
    for (const state of this.states.values()) {
      if (!state.saved) this.start(state.index);
    }
    await Promise.all(this.inFlight.values());

    const indexes = [...this.states.values()].sort((a, b) => a.index - b.index);
    return {
      saved: indexes.filter((s) => s.saved).map((s) => s.index),
      failed: indexes.filter((s) => !s.saved).map((s) => s.index),
    };
  }

  private start(index: number): void {
    if (this.inFlight.has(index)) return;
    const done = this.deps.activity.begin();
    const run = this.runWithRetry(index)
      .catch((error) => this.deps.onError?.(`Segment ${index} failed`, error))
      .finally(() => {
        this.inFlight.delete(index);
        done();
      });
    this.inFlight.set(index, run);
  }

  private async runWithRetry(index: number): Promise<void> {
    const state = this.states.get(index)!;
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.delays.length; attempt++) {
      if (attempt > 0) await this.sleep(this.delays[attempt - 1]);
      try {
        if (state.url === null) {
          state.uploadAttempts += 1;
          state.url = await this.deps.upload(
            { index: state.index, blob: state.blob!, duration: state.duration },
            state.uploadAttempts,
          );
        }
        await this.enqueueSave(state);
        state.saved = true;
        state.blob = null;
        return;
      } catch (error) {
        lastError = error;
        this.deps.onError?.(`Segment ${index} attempt ${attempt + 1} failed`, error);
      }
    }
    throw lastError;
  }

  private enqueueSave(state: SegmentState): Promise<void> {
    const save = this.saveQueue.then(() =>
      this.deps.save({
        index: state.index,
        url: state.url!,
        duration: state.duration,
      }),
    );
    // A failed save must not block the saves queued behind it.
    this.saveQueue = save.catch(() => undefined);
    return save;
  }
}

