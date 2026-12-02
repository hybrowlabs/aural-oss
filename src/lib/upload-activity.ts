/**
 * Tracks whether a recording upload is running, outside any React component.
 *
 * The interview component unmounts when the session ends, but an upload can still be running
 * at that moment. This store outlives the component. It drives two things while an upload runs:
 * the "keep this tab open" text on the end screen, and the browser's tab-close warning.
 */

interface BeforeUnloadTarget {
  addEventListener(type: "beforeunload", listener: (event: BeforeUnloadEvent) => void): void;
  removeEventListener(type: "beforeunload", listener: (event: BeforeUnloadEvent) => void): void;
}

export interface UploadActivity {
  /** Mark one upload as running. Call the returned function once when it is done. */
  begin(): () => void;
  isActive(): boolean;
  hasFailed(): boolean;
  setFailed(failed: boolean): void;
  subscribe(listener: () => void): () => void;
}

export function createUploadActivity(
  target: BeforeUnloadTarget | null = typeof window === "undefined" ? null : window,
): UploadActivity {
  let running = 0;
  let failed = false;
  const listeners = new Set<() => void>();

  // Asks the browser to confirm before the tab closes. Browsers show their own text.
  const warnBeforeUnload = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = "";
  };

  const notify = () => {
    for (const listener of [...listeners]) listener();
  };

  return {
    begin() {
      running += 1;
      if (running === 1) {
        target?.addEventListener("beforeunload", warnBeforeUnload);
        notify();
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        running -= 1;
        if (running === 0) {
          target?.removeEventListener("beforeunload", warnBeforeUnload);
          notify();
        }
      };
    },
    isActive: () => running > 0,
    hasFailed: () => failed,
    setFailed(next) {
      if (failed === next) return;
      failed = next;
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The one instance shared by the recording hook and the end screen. */
export const recordingUploadActivity = createUploadActivity();
