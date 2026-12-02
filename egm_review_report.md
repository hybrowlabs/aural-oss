# OPS-1119 EGM-lite review report

2 December 2026 IST. Fresh reviewer: egm:egm-codebase-details. Persona and standards were accessible. Reviewed recording segmentation, uploader, activity state, integration, playback, server saves and tests. This was a postimplementation review, not the required preimplementation review; the checklist records this process deviation.

## Findings and disposition
1. Response-body parsing outside timeout: fixed. The AbortController stays active until JSON parsing completes.
2. Account-time-limit bypass of finalization: fixed. Routes through handleEndInterviewRef.
3. Segment preparation not covered by upload activity: fixed. Hold spans duration probing, repair and enqueue.
4. Failed duration repair silently drops audio: fixed. Fall back to original blob and enqueue it.
5. Exhausted failures only in console: fixed. Shared failure state survives unmount; end screen displays recording-upload failure.

## Additional changes from builder checks
- Removed 45-second outer recording timeout. Individual upload attempts remain bounded at 90 seconds including body parsing. Final flush must finish before normal unmount.
- Release saved blobs from the queue to bound normal recording memory.
- Keep new independent parts separate from legacy -seg rolling checkpoints via -part names; legacy cleanup and recovery unchanged.
- Save part metadata serially and select the earliest part as legacy primary fallback. Legacy nonpart saves keep existing behavior.
- Segment counter only moves forward within local storage, including out-of-order preparation.

## Verification
- Focused segment and media suites: 46 tests passed, zero failed.
- TypeScript: passed.
- Changed-file ESLint: passed.
- Full test:web: 435 tests, 431 passed, 4 failed. One source-string assertion uses LF while Windows checkout has CRLF in unchanged voice-relay.ts; three voice-relay-recovery tests fail ASR initialization with HTTP 401. No claim that the whole suite is green. No unrelated test or relay modifications.
- No local Supabase at 127.0.0.1:54321. Synthetic candidate end-to-end session and real browser MP4/WebM playback not run. No production testing, real candidate reads/writes, merge or deployment.

Independent Technical Architect PR review is still required. Forced browser termination can lose final unsaved audio or backlog; progressive upload reduces loss, it is not durable offline storage.
