"use client";

import { recordingUploadActivity } from "@/lib/upload-activity";
import { useSyncExternalStore } from "react";

/** True while a recording upload is running, even after the interview component has unmounted. */
export function useRecordingUploadActive(): boolean {
  return useSyncExternalStore(
    recordingUploadActivity.subscribe,
    recordingUploadActivity.isActive,
    () => false,
  );
}

/** True when a recording segment could not be saved after all retries. */
export function useRecordingUploadFailed(): boolean {
  return useSyncExternalStore(
    recordingUploadActivity.subscribe,
    recordingUploadActivity.hasFailed,
    () => false,
  );
}
