# OPS-1119 recording-loss bug fix

Baseline: ddb1e07, clean checkout. Branch: ops-1119-segmented-recording, based on ops-1119-recording-upload-limit. Owner approved option A on the issue on 2 December 2026. No merge or deploy is authorized in this run.

## Scope and implementation checklist
- [x] `src/lib/segmented-recorder.ts`, recording hook: start a fresh MediaRecorder on the same mixed stream every 120 seconds; do not split raw timeslice chunks because later chunks have no header. Start next recorder before stopping previous. Stop waits for asynchronous final data/stop events and segment preparation.
- [x] `src/lib/segment-uploader.ts`, recording hook: upload each complete segment and save its metadata through session.saveRecording. Four attempts per round with 1/3/8 second backoff; failed blobs remain in memory and final flush retries them. Keep successful URL when metadata alone fails. Serialize saves because server does read/merge/write. Release successful blobs from memory. Bound HTTP attempts, including response-body consumption. Retried storage writes use distinct names to avoid conflict after lost acknowledgement; possible orphan file is an accepted tradeoff, normal retention applies.
- [x] `src/lib/upload-activity.ts`, hook and end screen: shared subscription survives component unmount. Show exact uploading text and beforeunload warning during upload, backoff, metadata save, final flush and segment preparation. Remove warning only when no work runs. Warns cannot prevent forced close; last unsaved segment is not guaranteed to survive it.
- [x] `voice-interface.tsx`: stop and final-flush without a detached 45-second timeout that unmounts the upload owner. Keep screenshot checkpoints. Route account-time-limit end through the same finalization. Report exhausted failures, do not silently claim full success.
- [x] results playback: sort by segmentIndex, play segments in sequence and retain single audioRecordingUrl fallback. Keep old -seg rolling-file semantics and old recovery behavior unchanged. New files use -part naming so old rolling-segment cleanup cannot delete them. Storage recovery must not replace an existing segmented list with one part.
- [x] server saveRecording: preserve existing nonsegmented behavior; for new -part files choose earliest part as fallback primary and append by index. Serialize client saves; do not introduce DB changes. Reload numbering must avoid replacing saved parts.
- [x] Unit tests: independent files per rotation, final event ordering and flush, retry success/exhaustion and final retry, metadata-only retries, upload activity cleanup, out-of-order saves and ordered playback/legacy fallback. Existing media integration regression tests.
- [x] Verification: focused node tests, test:web, changed-file lint, tsc. Local synthetic .invalid session only if local dependencies exist; never use production as test environment. Report any skipped browser/real recording checks.

## Performance findings
Current full recording retains all audio until end. Segmentation releases saved blobs, but failed blobs remain until tab exit. Each two-minute segment adds one upload and one read/write metadata request. Metadata saves serialize to avoid lost list entries; no new query loops or migrations. Existing review page signs each segment individually; acceptable within the current session duration limits.

## Risks and exclusions
Browser codec and overlapping MediaRecorder compatibility need empirical checks. No production smoke test, real candidate data, infra/limits/credentials changes, disk persistence, email or publish. Existing 150 MiB limits unchanged. Tab-close warning is best effort and needs prior browser interaction. Immediate forced tab close can still lose last segment and in-flight backlog, not necessarily only two minutes on a failed network.

Hindsight connector search returned no matching available tool. Repo checkout is not configured in workspace; direct authorized git clone succeeded through existing Infisical helper.

## EGM process record
EGM-lite applies as a bug fix under approved concrete scope. Implementation started before the checklist/review was written; this is a process deviation, not a passed preimplementation review. Fresh Goldfish review must inspect checklist and complete diff; normal Technical Architect independent PR review remains required. No new owner scope decision is requested.
