"use client";

import { createLogger } from "@/lib/logger";
import {
    getStoredCameraStream,
    getStoredScreenStream,
    setStoredCameraStream,
    setStoredScreenStream,
    wasCameraSkipped,
    wasScreenSkipped,
} from "@/lib/media-stream-store";
import { SegmentUploader, type RecordingSegment } from "@/lib/segment-uploader";
import { SegmentedRecorder, type RecorderLike } from "@/lib/segmented-recorder";
import { recordingUploadActivity } from "@/lib/upload-activity";
import fixWebmDuration from "fix-webm-duration";
import { useCallback, useEffect, useRef, useState } from "react";

const log = createLogger("recording");

/** Give up on one upload attempt after this long, so a stalled request cannot block the retries. */
const UPLOAD_ATTEMPT_TIMEOUT_MS = 90_000;

async function postWithTimeout(url: string, init: RequestInit): Promise<{ url?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPLOAD_ATTEMPT_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    if (!response.ok) throw new Error(`Recording request failed with HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Remember the next segment number, so a reloaded page does not reuse numbers already saved. */
function segmentCounterKey(sessionId: string) {
  return `aural:recording-next-segment:${sessionId}`;
}

function readNextSegmentIndex(sessionId: string): number {
  try {
    const value = Number(localStorage.getItem(segmentCounterKey(sessionId)));
    return Number.isInteger(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

function writeNextSegmentIndex(sessionId: string, next: number) {
  try {
    localStorage.setItem(segmentCounterKey(sessionId), String(Math.max(next, readNextSegmentIndex(sessionId))));
  } catch { /* storage unavailable: the next page load starts at 0 */ }
}

export interface ScreenshotEntry {
  url: string;
  path: string;
  timestamp: string;
  type: "camera" | "screen";
}

interface UseInterviewRecordingOptions {
  sessionId: string;
  enabled: boolean;
  screenshotIntervalMs?: number;
}

/**
 * Resolve the actual playable duration of a WebM audio blob.
 * WebM files from MediaRecorder often have Infinity/missing duration;
 * the seek-to-end trick forces the browser to compute it.
 */
function resolveBlobDuration(blob: Blob): Promise<number | undefined> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const audio = new Audio();
    let resolved = false;
    const timeout = setTimeout(() => {
      if (!resolved) { resolved = true; cleanup(); resolve(undefined); }
    }, 5000);

    function cleanup() {
      clearTimeout(timeout);
      audio.removeAttribute("src");
      audio.load();
      URL.revokeObjectURL(url);
    }

    function finish(dur: number) {
      if (resolved) return;
      resolved = true;
      cleanup();
      resolve(Math.round(dur));
    }

    audio.addEventListener("durationchange", () => {
      if (audio.duration && isFinite(audio.duration)) {
        finish(audio.duration);
      }
    });

    audio.addEventListener("loadedmetadata", () => {
      if (audio.duration && isFinite(audio.duration)) {
        finish(audio.duration);
      } else {
        audio.currentTime = 1e10;
      }
    });

    audio.preload = "auto";
    audio.src = url;
  });
}

/**
 * Manages audio recording (combined mic + TTS), camera/screen streams,
 * and periodic screenshot capture during a voice interview.
 *
 * Audio mixing strategy:
 *   - A single AudioContext drives a MediaStreamAudioDestinationNode.
 *   - The mic MediaStream is piped in via createMediaStreamSource.
 *   - TTS PCM chunks (int16 @ 24 kHz) are decoded into AudioBuffers
 *     and played into the same destination via BufferSourceNodes.
 *   - MediaRecorder records the destination's combined stream as webm/opus.
 */
export function useInterviewRecording({
  sessionId,
  enabled,
  screenshotIntervalMs = 60_000,
}: UseInterviewRecordingOptions) {
  const [isRecording, setIsRecording] = useState(false);
  const [cameraStream, setCameraStream] = useState<MediaStream | null>(null);
  const [screenStream, setScreenStream] = useState<MediaStream | null>(null);

  // Refs for recording infrastructure
  const segmentRecorderRef = useRef<SegmentedRecorder | null>(null);
  const uploaderRef = useRef<SegmentUploader | null>(null);
  const mixCtxRef = useRef<AudioContext | null>(null);
  const mixDestRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const micSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const screenshotTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const screenshotsRef = useRef<ScreenshotEntry[]>([]);
  const cameraVideoRef = useRef<HTMLVideoElement | null>(null);
  const screenVideoRef = useRef<HTMLVideoElement | null>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const stoppedRef = useRef(false);
  const ttsPlayTimeRef = useRef(0);
  const ttsSourcesRef = useRef<AudioBufferSourceNode[]>([]);

  // Keep refs in sync with state
  useEffect(() => { cameraStreamRef.current = cameraStream; }, [cameraStream]);
  useEffect(() => { screenStreamRef.current = screenStream; }, [screenStream]);

  /** Acquire camera and screen streams, reusing stored streams from onboarding. */
  const acquireStreams = useCallback(async () => {
    // Reuse camera stream from onboarding if still active
    const storedCam = getStoredCameraStream();
    if (storedCam) {
      setCameraStream(storedCam);
      cameraStreamRef.current = storedCam;
      setStoredCameraStream(null);
    } else if (!wasCameraSkipped()) {
      try {
        const cam = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "user", width: 640, height: 480 },
        });
        setCameraStream(cam);
        cameraStreamRef.current = cam;
      } catch (err) {
        log.warn("Camera not available:", err);
      }
    }

    // Reuse screen stream from onboarding if still active
    const storedScreen = getStoredScreenStream();
    if (storedScreen) {
      setScreenStream(storedScreen);
      screenStreamRef.current = storedScreen;
      setStoredScreenStream(null);

      storedScreen.getVideoTracks()[0]?.addEventListener("ended", () => {
        setScreenStream(null);
        screenStreamRef.current = null;
      });
    } else if (!wasScreenSkipped()) {
      try {
        const screen = await navigator.mediaDevices.getDisplayMedia({
          video: true,
        });
        setScreenStream(screen);
        screenStreamRef.current = screen;

        screen.getVideoTracks()[0]?.addEventListener("ended", () => {
          setScreenStream(null);
          screenStreamRef.current = null;
        });
      } catch (err) {
        log.warn("Screen share not available:", err);
      }
    }
  }, []);

  /** Pipe a mic MediaStream into the recording mixer. */
  const attachMicStream = useCallback((micStream: MediaStream) => {
    const ctx = mixCtxRef.current;
    if (!ctx || !mixDestRef.current) return;

    // Disconnect previous mic source if any
    try { micSourceRef.current?.disconnect(); } catch { /* noop */ }

    const source = ctx.createMediaStreamSource(micStream);
    source.connect(mixDestRef.current);
    micSourceRef.current = source;
  }, []);

  /**
   * Feed a TTS PCM chunk (int16 @ 24 kHz) into the recording mixer.
   * Chunks are scheduled sequentially to avoid overlapping audio.
   */
  const addTtsChunk = useCallback((pcmData: ArrayBuffer) => {
    const ctx = mixCtxRef.current;
    const dest = mixDestRef.current;
    if (!ctx || !dest || pcmData.byteLength === 0) return;

    const int16 = new Int16Array(pcmData);
    const float32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) {
      float32[i] = int16[i] / 32768;
    }
    const sampleRate = 24000;
    const audioBuffer = ctx.createBuffer(1, float32.length, sampleRate);
    audioBuffer.copyToChannel(float32, 0);

    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(dest);

    const startAt = Math.max(ctx.currentTime, ttsPlayTimeRef.current);
    source.start(startAt);
    ttsPlayTimeRef.current = startAt + audioBuffer.duration;

    ttsSourcesRef.current.push(source);
    source.onended = () => {
      ttsSourcesRef.current = ttsSourcesRef.current.filter((s) => s !== source);
    };
  }, []);

  /**
   * Cancel all scheduled TTS sources in the recording mixer.
   * Must be called when the user interrupts the agent so the recording
   * only contains audio that was actually heard.
   */
  const cancelTts = useCallback(() => {
    for (const source of ttsSourcesRef.current) {
      try { source.stop(); } catch { /* already stopped */ }
    }
    ttsSourcesRef.current = [];
    ttsPlayTimeRef.current = 0;
  }, []);

  /** Capture a screenshot from a video element and upload it. */
  const captureAndUpload = useCallback(
    async (video: HTMLVideoElement, type: "camera" | "screen") => {
      if (video.readyState < 2 || video.videoWidth === 0) return;

      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx2d = canvas.getContext("2d");
      if (!ctx2d) return;

      if (type === "camera") {
        ctx2d.translate(canvas.width, 0);
        ctx2d.scale(-1, 1);
      }
      ctx2d.drawImage(video, 0, 0);

      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), "image/jpeg", 0.7),
      );
      if (!blob) return;

      const timestamp = new Date().toISOString();
      const filename = `${timestamp.replace(/[:.]/g, "-")}-${type}.jpg`;

      try {
        const form = new FormData();
        form.append("file", blob, filename);
        form.append("sessionId", sessionId);
        form.append("type", "screenshot");
        form.append("filename", filename);

        const res = await fetch("/api/session/upload", {
          method: "POST",
          body: form,
        });

        if (res.ok) {
          const data = await res.json();
          screenshotsRef.current.push({
            url: data.url,
            path: data.path,
            timestamp,
            type,
          });
          log.info(`Screenshot uploaded: ${type}`);
        }
      } catch (err) {
        log.error("Screenshot upload failed:", err);
      }
    },
    [sessionId],
  );

  /** Take screenshots from both camera and screen streams. */
  const takeScreenshots = useCallback(() => {
    if (cameraVideoRef.current && cameraStreamRef.current) {
      captureAndUpload(cameraVideoRef.current, "camera");
    }
    if (screenVideoRef.current && screenStreamRef.current) {
      captureAndUpload(screenVideoRef.current, "screen");
    }
  }, [captureAndUpload]);

  /** Start recording audio and periodic screenshots. */
  const start = useCallback(
    async (micStream?: MediaStream) => {
      if (!enabled || isRecording) return;
      stoppedRef.current = false;
      recordingUploadActivity.setFailed(false);
      ttsPlayTimeRef.current = 0;

      // Create mixing AudioContext and destination
      const ctx = new AudioContext();
      mixCtxRef.current = ctx;
      const dest = ctx.createMediaStreamDestination();
      mixDestRef.current = dest;

      // Attach mic if provided
      if (micStream) {
        attachMicStream(micStream);
      }

      // Start MediaRecorder — prefer MP4/AAC (iOS-compatible) with WebM fallback
      const preferredMime = ["audio/mp4", "audio/mp4;codecs=aac", "audio/webm;codecs=opus", "audio/webm"]
        .find((m) => MediaRecorder.isTypeSupported(m)) ?? "";
      log.info("Recording MIME:", preferredMime || "(default)");
      const mime = preferredMime || "audio/webm";
      const isWebm = mime.includes("webm");
      const ext = isWebm ? "webm" : "m4a";
      const runId = Date.now();

      // Upload each ~2 minute segment during the interview. On a healthy connection only the
      // last short segment remains at the end; network failures can leave an older backlog.
      const uploader = new SegmentUploader({
        activity: recordingUploadActivity,
        upload: async (segment, attempt) => {
          // A new file name per attempt: the upload route refuses a name that already exists,
          // and an earlier attempt may have reached storage before its response was lost.
          const fname = `recording-${runId}-part${segment.index}${attempt > 1 ? `-r${attempt}` : ""}.${ext}`;
          const form = new FormData();
          form.append("file", segment.blob, fname);
          form.append("sessionId", sessionId);
          form.append("type", "recording");
          form.append("filename", fname);
          const data = await postWithTimeout("/api/session/upload", { method: "POST", body: form });
          if (typeof data?.url !== "string") throw new Error("segment upload returned no url");
          log.info(`Audio segment ${segment.index} uploaded`);
          return data.url;
        },
        save: async ({ index, url, duration }) => {
          await postWithTimeout("/api/trpc/session.saveRecording", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              json: { sessionId, audioRecordingUrl: url, audioDuration: duration, segmentIndex: index },
            }),
          });
        },
        onError: (message, error) => log.warn(message, error),
      });
      uploaderRef.current = uploader;

      const startIndex = readNextSegmentIndex(sessionId);
      const segmentRecorder = new SegmentedRecorder({
        createRecorder: () =>
          new MediaRecorder(dest.stream, {
            ...(preferredMime ? { mimeType: preferredMime } : {}),
          }) as RecorderLike,
        mimeType: mime,
        startIndex,
        onSegment: async ({ index, blob }) => {
          const release = recordingUploadActivity.begin();
          try {
            writeNextSegmentIndex(sessionId, index + 1);
            let duration: number | null = null;
            let finalBlob = blob;
            try {
              duration = (await resolveBlobDuration(blob)) ?? null;
              if (isWebm && duration) finalBlob = await fixWebmDuration(blob, duration * 1000);
            } catch (error) {
              // Container repair is best effort. Always retain and upload the original audio.
              log.warn("Segment duration repair failed; keeping original audio", error);
            }
            const segment: RecordingSegment = { index, blob: finalBlob, duration };
            uploader.enqueue(segment);
          } finally {
            release();
          }
        },
      });
      segmentRecorder.start();
      segmentRecorderRef.current = segmentRecorder;

      // Acquire camera + screen
      await acquireStreams();

      // Set up hidden video elements for screenshot capture
      if (!cameraVideoRef.current) {
        const v = document.createElement("video");
        v.muted = true;
        v.playsInline = true;
        v.style.display = "none";
        document.body.appendChild(v);
        cameraVideoRef.current = v;
      }
      if (!screenVideoRef.current) {
        const v = document.createElement("video");
        v.muted = true;
        v.playsInline = true;
        v.style.display = "none";
        document.body.appendChild(v);
        screenVideoRef.current = v;
      }

      // Bind streams to hidden video elements for canvas capture
      const bindStream = (video: HTMLVideoElement, stream: MediaStream | null) => {
        if (stream) {
          video.srcObject = stream;
          video.play().catch(() => {});
        }
      };
      // Use refs (set in acquireStreams via state update + useEffect sync)
      // Small delay to let state sync
      setTimeout(() => {
        bindStream(cameraVideoRef.current!, cameraStreamRef.current);
        bindStream(screenVideoRef.current!, screenStreamRef.current);
      }, 500);

      // Start periodic screenshot timer
      screenshotTimerRef.current = setInterval(takeScreenshots, screenshotIntervalMs);

      setIsRecording(true);
      log.info("Started");
    },
    [enabled, isRecording, acquireStreams, attachMicStream, takeScreenshots, screenshotIntervalMs, sessionId],
  );

  /**
   * Stop recording. Uploads the last audio segment and retries any segment that failed earlier.
   * Earlier segments were already uploaded and saved while the interview ran.
   * Returns the screenshot entries and the numbers of segments that could not be saved.
   */
  const stop = useCallback(async (): Promise<{
    failedSegments: number[];
    screenshots: ScreenshotEntry[];
  }> => {
    if (stoppedRef.current) {
      return { failedSegments: [], screenshots: screenshotsRef.current };
    }
    stoppedRef.current = true;

    // Stop screenshot timer
    if (screenshotTimerRef.current) {
      clearInterval(screenshotTimerRef.current);
      screenshotTimerRef.current = null;
    }

    // Take one final set of screenshots
    takeScreenshots();

    // Finish the last segment, then wait for every segment to reach storage. Hold the upload
    // flag from here, so the end screen and the tab-close warning cover the whole wait.
    const releaseActivity = recordingUploadActivity.begin();
    let failedSegments: number[] = [];
    try {
      await segmentRecorderRef.current?.stop();
      const result = await uploaderRef.current?.flush();
      failedSegments = result?.failed ?? [];
      if (failedSegments.length > 0) {
        log.error("Audio segments not saved after retries:", failedSegments);
        recordingUploadActivity.setFailed(true);
      }
    } catch (err) {
      recordingUploadActivity.setFailed(true);
      log.error("Audio upload failed:", err);
    } finally {
      releaseActivity();
    }

    // Disconnect mic source
    try { micSourceRef.current?.disconnect(); } catch { /* noop */ }
    micSourceRef.current = null;

    // Close mix context
    try { mixCtxRef.current?.close(); } catch { /* noop */ }
    mixCtxRef.current = null;
    mixDestRef.current = null;
    segmentRecorderRef.current = null;

    // Stop camera/screen tracks
    cameraStreamRef.current?.getTracks().forEach((t) => t.stop());
    screenStreamRef.current?.getTracks().forEach((t) => t.stop());
    setCameraStream(null);
    setScreenStream(null);

    // Clean up hidden video elements
    if (cameraVideoRef.current) {
      cameraVideoRef.current.srcObject = null;
      cameraVideoRef.current.remove();
      cameraVideoRef.current = null;
    }
    if (screenVideoRef.current) {
      screenVideoRef.current.srcObject = null;
      screenVideoRef.current.remove();
      screenVideoRef.current = null;
    }

    setIsRecording(false);
    log.info("Stopped");

    return {
      failedSegments,
      screenshots: screenshotsRef.current,
    };
  }, [takeScreenshots]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (screenshotTimerRef.current) clearInterval(screenshotTimerRef.current);
      // Closing the recorder hands the last segment to the uploader, which keeps running
      // after this component is gone. The upload flag keeps the tab-close warning on.
      if (!stoppedRef.current) {
        const release = recordingUploadActivity.begin();
        const uploader = uploaderRef.current;
        void (segmentRecorderRef.current?.stop() ?? Promise.resolve())
          .then(() => uploader?.flush())
          .then((result) => {
            if (result?.failed.length) recordingUploadActivity.setFailed(true);
          })
          .catch(() => recordingUploadActivity.setFailed(true))
          .finally(release);
      }
      try { micSourceRef.current?.disconnect(); } catch { /* noop */ }
      try { mixCtxRef.current?.close(); } catch { /* noop */ }
      cameraStreamRef.current?.getTracks().forEach((t) => t.stop());
      screenStreamRef.current?.getTracks().forEach((t) => t.stop());
      if (cameraVideoRef.current) { cameraVideoRef.current.remove(); cameraVideoRef.current = null; }
      if (screenVideoRef.current) { screenVideoRef.current.remove(); screenVideoRef.current = null; }
    };
  }, []);

  return {
    start,
    stop,
    addTtsChunk,
    cancelTts,
    attachMicStream,
    cameraStream,
    screenStream,
    isRecording,
    screenshots: screenshotsRef,
  };
}
