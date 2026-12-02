import assert from "node:assert/strict";
import test from "node:test";

import { SegmentUploader, type RecordingSegment } from "@/lib/segment-uploader";
import { SegmentedRecorder, type RecorderLike } from "@/lib/segmented-recorder";
import { orderRecordingsForPlayback } from "@/lib/session-media";
import { createUploadActivity } from "@/lib/upload-activity";

// ── Fakes ─────────────────────────────────────────────────────────────

class FakeRecorder implements RecorderLike {
  state = "inactive";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  started = false;
  constructor(readonly label: string, readonly emitOnStop: string | null = label) {}
  start() {
    this.state = "recording";
    this.started = true;
  }
  stop() {
    this.state = "inactive";
    // A real MediaRecorder fires its last dataavailable, then stop, asynchronously.
    setTimeout(() => {
      if (this.emitOnStop) this.ondataavailable?.({ data: new Blob([this.emitOnStop]) });
      this.onstop?.();
    }, 0);
  }
}

function makeScheduler() {
  let tick: (() => void) | null = null;
  return {
    setInterval: (cb: () => void) => {
      tick = cb;
      return 1;
    },
    clearInterval: () => {
      tick = null;
    },
    fire: () => tick?.(),
    get active() {
      return tick !== null;
    },
  };
}

function makeActivity() {
  const listeners: Record<string, (e: BeforeUnloadEvent) => void> = {};
  const target = {
    addEventListener: (type: "beforeunload", l: (e: BeforeUnloadEvent) => void) => { listeners[type] = l; },
    removeEventListener: (type: "beforeunload") => { delete listeners[type]; },
  };
  return { activity: createUploadActivity(target), listeners };
}

const noSleep = async () => {};
const segment = (index: number, duration: number | null = 120): RecordingSegment => ({
  index,
  blob: new Blob([`audio-${index}`]),
  duration,
});

// ── Segmenting ────────────────────────────────────────────────────────

test("a new recorder starts every segment, and the old one stops after the new one starts", async () => {
  const recorders: FakeRecorder[] = [];
  const events: string[] = [];
  const scheduler = makeScheduler();
  const rec = new SegmentedRecorder({
    createRecorder: () => {
      const r = new FakeRecorder(`r${recorders.length}`);
      const realStart = r.start.bind(r);
      const realStop = r.stop.bind(r);
      r.start = () => { events.push(`start ${r.label}`); realStart(); };
      r.stop = () => { events.push(`stop ${r.label}`); realStop(); };
      recorders.push(r);
      return r;
    },
    mimeType: "audio/webm",
    onSegment: () => {},
    ...scheduler,
  });

  rec.start();
  scheduler.fire();
  scheduler.fire();
  await rec.stop();

  assert.equal(recorders.length, 3);
  // No gap in the audio: r1 is already recording when r0 stops, and r2 before r1 stops.
  assert.deepEqual(events, ["start r0", "start r1", "stop r0", "start r2", "stop r1", "stop r2"]);
});

test("every finished segment is its own blob with its own number, in order", async () => {
  const delivered: { index: number; text: string }[] = [];
  let n = 0;
  const scheduler = makeScheduler();
  const rec = new SegmentedRecorder({
    createRecorder: () => new FakeRecorder(`part-${n++}`),
    mimeType: "audio/webm",
    onSegment: async ({ index, blob }) => {
      delivered.push({ index, text: await blob.text() });
    },
    ...scheduler,
  });

  rec.start();
  scheduler.fire();
  scheduler.fire();
  await rec.stop();

  delivered.sort((a, b) => a.index - b.index);
  assert.deepEqual(delivered, [
    { index: 0, text: "part-0" },
    { index: 1, text: "part-1" },
    { index: 2, text: "part-2" },
  ]);
  assert.equal(scheduler.active, false, "the segment timer is cleared on stop");
});

test("stop waits for the last segment's callback before it resolves", async () => {
  let callbackFinished = false;
  const rec = new SegmentedRecorder({
    createRecorder: () => new FakeRecorder("last"),
    mimeType: "audio/webm",
    onSegment: async () => {
      await new Promise((r) => setTimeout(r, 20));
      callbackFinished = true;
    },
    ...makeScheduler(),
  });
  rec.start();
  await rec.stop();
  assert.equal(callbackFinished, true);
});

test("a segment with no audio is skipped, and numbering can continue after a page reload", async () => {
  const seen: number[] = [];
  const rec = new SegmentedRecorder({
    createRecorder: () => new FakeRecorder("empty", null),
    mimeType: "audio/webm",
    startIndex: 7,
    onSegment: ({ index }) => { seen.push(index); },
    ...makeScheduler(),
  });
  rec.start();
  await rec.stop();
  assert.deepEqual(seen, []);

  const seen2: number[] = [];
  const scheduler = makeScheduler();
  const rec2 = new SegmentedRecorder({
    createRecorder: () => new FakeRecorder("x"),
    mimeType: "audio/webm",
    startIndex: 7,
    onSegment: ({ index }) => { seen2.push(index); },
    ...scheduler,
  });
  rec2.start();
  scheduler.fire();
  await rec2.stop();
  assert.deepEqual(seen2.sort(), [7, 8]);
});

test("an error in one segment's callback does not lose the others", async () => {
  const seen: number[] = [];
  const scheduler = makeScheduler();
  const rec = new SegmentedRecorder({
    createRecorder: () => new FakeRecorder("x"),
    mimeType: "audio/webm",
    onSegment: ({ index }) => {
      if (index === 0) throw new Error("boom");
      seen.push(index);
    },
    ...scheduler,
  });
  rec.start();
  scheduler.fire();
  await rec.stop();
  assert.deepEqual(seen, [1]);
});

// ── Upload, retry and final flush ─────────────────────────────────────

test("a segment is uploaded and saved while the session runs, before any end step", async () => {
  const { activity } = makeActivity();
  const saved: { index: number; url: string; duration: number | null }[] = [];
  const uploader = new SegmentUploader({
    activity,
    sleep: noSleep,
    upload: async (s) => `url-${s.index}`,
    save: async (entry) => { saved.push(entry); },
  });

  uploader.enqueue(segment(0, 118));
  uploader.enqueue(segment(1, 120));
  const result = await uploader.flush();

  assert.deepEqual(saved.map((s) => s.index).sort(), [0, 1]);
  assert.deepEqual(saved.find((s) => s.index === 0), { index: 0, url: "url-0", duration: 118 });
  assert.deepEqual(result, { saved: [0, 1], failed: [] });
});

test("a failed upload is retried with growing waits and then succeeds", async () => {
  const { activity } = makeActivity();
  const waits: number[] = [];
  let attempts = 0;
  const uploader = new SegmentUploader({
    activity,
    sleep: async (ms) => { waits.push(ms); },
    retryDelaysMs: [1000, 3000, 8000],
    upload: async () => {
      attempts++;
      if (attempts < 3) throw new Error("network");
      return "url-0";
    },
    save: async () => {},
  });

  uploader.enqueue(segment(0));
  const result = await uploader.flush();

  assert.equal(attempts, 3);
  assert.deepEqual(waits, [1000, 3000]);
  assert.deepEqual(result, { saved: [0], failed: [] });
});

test("each upload attempt gets its own attempt number, so the caller can use a new file name", async () => {
  const { activity } = makeActivity();
  const attemptsSeen: number[] = [];
  const uploader = new SegmentUploader({
    activity,
    sleep: noSleep,
    upload: async (_s, attempt) => {
      attemptsSeen.push(attempt);
      if (attempt < 2) throw new Error("lost response");
      return "url";
    },
    save: async () => {},
  });
  uploader.enqueue(segment(0));
  await uploader.flush();
  assert.deepEqual(attemptsSeen, [1, 2]);
});

test("a segment that fails every retry stays in memory, and the end-of-session flush tries it again", async () => {
  const { activity } = makeActivity();
  let networkUp = false;
  let uploads = 0;
  const uploader = new SegmentUploader({
    activity,
    sleep: noSleep,
    retryDelaysMs: [1, 1, 1],
    upload: async (s) => {
      uploads++;
      if (!networkUp) throw new Error("offline");
      return `url-${s.index}`;
    },
    save: async () => {},
  });

  uploader.enqueue(segment(0));
  // Let the first round run out of retries (4 attempts) without calling flush.
  while (uploads < 4) await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(uploader.failedIndexes, [0]);
  assert.equal(uploader.isUploading, false);

  networkUp = true;
  const result = await uploader.flush();
  assert.deepEqual(result, { saved: [0], failed: [] });
  assert.deepEqual(uploader.failedIndexes, []);
});

test("flush reports a segment that is still failing after its last round", async () => {
  const { activity } = makeActivity();
  const uploader = new SegmentUploader({
    activity,
    sleep: noSleep,
    retryDelaysMs: [1],
    upload: async () => { throw new Error("offline"); },
    save: async () => {},
  });
  uploader.enqueue(segment(3));
  assert.deepEqual(await uploader.flush(), { saved: [], failed: [3] });
});

test("when only the save fails, the retry does not upload the file again", async () => {
  const { activity } = makeActivity();
  let uploads = 0;
  let saves = 0;
  const uploader = new SegmentUploader({
    activity,
    sleep: noSleep,
    upload: async () => { uploads++; return "url-0"; },
    save: async () => { saves++; if (saves < 3) throw new Error("trpc 500"); },
  });
  uploader.enqueue(segment(0));
  const result = await uploader.flush();
  assert.equal(uploads, 1);
  assert.equal(saves, 3);
  assert.deepEqual(result, { saved: [0], failed: [] });
});

test("saves run one at a time, so two segments cannot overwrite each other's list entry", async () => {
  const { activity } = makeActivity();
  let running = 0;
  let maxRunning = 0;
  const uploader = new SegmentUploader({
    activity,
    sleep: noSleep,
    upload: async (s) => `url-${s.index}`,
    save: async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
    },
  });
  for (let i = 0; i < 4; i++) uploader.enqueue(segment(i));
  await uploader.flush();
  assert.equal(maxRunning, 1);
});

test("a failed save does not block later saves", async () => {
  const { activity } = makeActivity();
  const saved: number[] = [];
  const uploader = new SegmentUploader({
    activity,
    sleep: noSleep,
    retryDelaysMs: [],
    upload: async (s) => `url-${s.index}`,
    save: async (e) => {
      if (e.index === 0) throw new Error("fail");
      saved.push(e.index);
    },
  });
  uploader.enqueue(segment(0));
  uploader.enqueue(segment(1));
  const result = await uploader.flush();
  assert.deepEqual(saved, [1]);
  assert.deepEqual(result.saved, [1]);
  assert.deepEqual(result.failed, [0]);
});

test("a segment number that was already queued is ignored", async () => {
  const { activity } = makeActivity();
  let uploads = 0;
  const uploader = new SegmentUploader({
    activity,
    sleep: noSleep,
    upload: async () => { uploads++; return "u"; },
    save: async () => {},
  });
  uploader.enqueue(segment(0));
  uploader.enqueue(segment(0));
  await uploader.flush();
  assert.equal(uploads, 1);
});

// ── Upload activity: end screen text and tab-close warning ───────────

test("the tab-close warning is on while an upload runs and off when it ends", async () => {
  const { activity, listeners } = makeActivity();
  let release!: (url: string) => void;
  const uploader = new SegmentUploader({
    activity,
    sleep: noSleep,
    upload: () => new Promise<string>((resolve) => { release = resolve; }),
    save: async () => {},
  });

  assert.equal(activity.isActive(), false);
  assert.equal(listeners.beforeunload, undefined);

  uploader.enqueue(segment(0));
  assert.equal(activity.isActive(), true);
  assert.ok(listeners.beforeunload, "beforeunload listener installed");

  const event = { preventDefault() { this.prevented = true; }, prevented: false, returnValue: "x" };
  (listeners["beforeunload"] as (event: BeforeUnloadEvent) => void)(event as unknown as BeforeUnloadEvent);
  assert.equal(event.prevented, true);
  assert.equal(event.returnValue, "");

  release("url");
  await uploader.flush();
  assert.equal(activity.isActive(), false);
  assert.equal(listeners.beforeunload, undefined, "listener removed when nothing runs");
});

test("the flag stays on during backoff between retries and until the last upload ends", async () => {
  const { activity } = makeActivity();
  const states: boolean[] = [];
  let attempts = 0;
  const uploader = new SegmentUploader({
    activity,
    sleep: async () => { states.push(activity.isActive()); },
    upload: async () => { if (++attempts < 2) throw new Error("x"); return "u"; },
    save: async () => {},
  });
  uploader.enqueue(segment(0));
  await uploader.flush();
  assert.deepEqual(states, [true]);
  assert.equal(activity.isActive(), false);
});

test("two overlapping holds keep the flag on until both are released, and release is idempotent", () => {
  const { activity, listeners } = makeActivity();
  const changes: boolean[] = [];
  activity.subscribe(() => changes.push(activity.isActive()));
  const a = activity.begin();
  const b = activity.begin();
  a();
  a();
  assert.equal(activity.isActive(), true);
  assert.ok(listeners.beforeunload);
  b();
  assert.equal(activity.isActive(), false);
  assert.deepEqual(changes, [true, false]);
});

test("failure state notifies the end screen even after all activity holds are released", () => {
  const { activity } = makeActivity();
  const failures: boolean[] = [];
  const unsubscribe = activity.subscribe(() => failures.push(activity.hasFailed()));
  const done = activity.begin();
  activity.setFailed(true);
  done();
  assert.equal(activity.isActive(), false);
  assert.equal(activity.hasFailed(), true);
  activity.setFailed(false);
  assert.equal(activity.hasFailed(), false);
  assert.deepEqual(failures, [false, true, true, false]);
  unsubscribe();
});

// ── Whole path: the closing case from OPS-1119 ────────────────────────

test("closing right after the end: only the last short segment is left to upload", async () => {
  const { activity } = makeActivity();
  const uploadedBeforeEnd: number[] = [];
  const scheduler = makeScheduler();
  const uploader = new SegmentUploader({
    activity,
    sleep: noSleep,
    upload: async (s) => { uploadedBeforeEnd.push(s.index); return `url-${s.index}`; },
    save: async () => {},
  });
  let n = 0;
  const rec = new SegmentedRecorder({
    createRecorder: () => new FakeRecorder(`audio-${n++}`),
    mimeType: "audio/webm",
    onSegment: ({ index, blob }) => uploader.enqueue({ index, blob, duration: null }),
    ...scheduler,
  });

  rec.start();
  scheduler.fire(); // 2 minutes
  scheduler.fire(); // 4 minutes
  scheduler.fire(); // 6 minutes
  await new Promise((r) => setTimeout(r, 10)); // earlier segments finish while the session runs
  assert.deepEqual(uploadedBeforeEnd.sort(), [0, 1, 2], "three segments were already uploaded");

  await rec.stop(); // the candidate ends the session: one short segment is left
  const result = await uploader.flush();
  assert.deepEqual(result, { saved: [0, 1, 2, 3], failed: [] });
});

// ── Playback order and single-URL sessions ───────────────────────────

test("playback lists segments in segment order whatever order they were stored", () => {
  const ordered = orderRecordingsForPlayback(
    [
      { url: "c", segmentIndex: 2 },
      { url: "a", segmentIndex: 0 },
      { url: "b", segmentIndex: 1 },
    ],
    "a",
  );
  assert.deepEqual(ordered.map((r) => r.url), ["a", "b", "c"]);
});

test("a session with only audioRecordingUrl still plays, and a session with no audio lists nothing", () => {
  assert.deepEqual(orderRecordingsForPlayback([], "old.webm"), [{ url: "old.webm", segmentIndex: 0 }]);
  assert.deepEqual(orderRecordingsForPlayback(null, "old.webm"), [{ url: "old.webm", segmentIndex: 0 }]);
  assert.deepEqual(orderRecordingsForPlayback(undefined, null), []);
  assert.deepEqual(orderRecordingsForPlayback([], null), []);
});
