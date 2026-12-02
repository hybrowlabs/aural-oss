/** Target length of one segment. Network failures can leave more than one segment unsaved. */
export const SEGMENT_DURATION_MS = 120_000;

/** The part of MediaRecorder that this class uses. Tests supply a fake. */
export interface RecorderLike {
  state: string;
  ondataavailable: ((event: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  start(timesliceMs?: number): void;
  stop(): void;
}

export interface FinishedSegment {
  index: number;
  /** The recorded audio. Each segment is a complete file that plays on its own. */
  blob: Blob;
}

export interface SegmentedRecorderOptions {
  createRecorder(): RecorderLike;
  mimeType: string;
  /** Called once for every segment that holds audio. May return a promise; `stop` waits for it. */
  onSegment(segment: FinishedSegment): void | Promise<void>;
  /** First segment number. Lets a reloaded page continue after the segments it already sent. */
  startIndex?: number;
  segmentMs?: number;
  setInterval?: (callback: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
}

interface ActiveSegment {
  index: number;
  recorder: RecorderLike;
  chunks: Blob[];
}

/**
 * Records one audio stream as a series of segments.
 *
 * A MediaRecorder only writes the file header in its first chunk, so cutting one long recording
 * into pieces gives pieces that cannot play alone. Instead this class starts a new recorder
 * every `segmentMs`. The new recorder starts before the old one stops, so no audio is lost
 * at the cut.
 */
export class SegmentedRecorder {
  private current: ActiveSegment | null = null;
  private nextIndex: number;
  private timer: unknown = null;
  private readonly pending = new Set<Promise<void>>();
  private readonly segmentMs: number;
  private readonly schedule: (callback: () => void, ms: number) => unknown;
  private readonly cancel: (handle: unknown) => void;

  constructor(private readonly options: SegmentedRecorderOptions) {
    this.nextIndex = options.startIndex ?? 0;
    this.segmentMs = options.segmentMs ?? SEGMENT_DURATION_MS;
    this.schedule = options.setInterval ?? ((cb, ms) => setInterval(cb, ms));
    this.cancel = options.clearInterval ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>));
  }

  get isRecording(): boolean {
    return this.current !== null;
  }

  start(): void {
    if (this.current) return;
    this.current = this.open();
    this.timer = this.schedule(() => this.rotate(), this.segmentMs);
  }

  /** Finish the current segment and wait until `onSegment` has run for every segment. */
  async stop(): Promise<void> {
    if (this.timer !== null) {
      this.cancel(this.timer);
      this.timer = null;
    }
    const last = this.current;
    this.current = null;
    if (last) this.close(last);
    await Promise.all([...this.pending]);
  }

  private rotate(): void {
    const previous = this.current;
    if (!previous) return;
    // Open the next recorder first so the two overlap for a moment instead of leaving a gap.
    this.current = this.open();
    this.close(previous);
  }

  private open(): ActiveSegment {
    const recorder = this.options.createRecorder();
    const segment: ActiveSegment = { index: this.nextIndex++, recorder, chunks: [] };
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) segment.chunks.push(event.data);
    };
    recorder.start(5_000);
    return segment;
  }

  /** Stop one recorder. The returned promise settles after `onSegment` has run for it. */
  private close(segment: ActiveSegment): void {
    const { recorder } = segment;
    const closed = new Promise<void>((resolve) => {
      const finish = () => resolve(this.deliver(segment));
      if (recorder.state === "inactive") {
        finish();
        return;
      }
      recorder.onstop = finish;
      try {
        recorder.stop();
      } catch {
        finish();
      }
    });
    this.pending.add(closed);
    void closed.finally(() => this.pending.delete(closed));
  }

  private async deliver(segment: ActiveSegment): Promise<void> {
    if (segment.chunks.length === 0) return;
    const blob = new Blob(segment.chunks, { type: this.options.mimeType });
    if (blob.size === 0) return;
    try {
      await this.options.onSegment({ index: segment.index, blob });
    } catch {
      // The caller reports its own errors. One bad segment must not stop the others.
    }
  }
}
