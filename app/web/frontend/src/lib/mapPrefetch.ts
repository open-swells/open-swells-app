export type Activity = 'initial' | 'idle' | 'scrub' | 'play';

const windows = {
  initial: [2, 0],
  idle: [3, 1],
  scrub: [6, 2],
  play: [24, 6],
};

export function prefetchIndices(index: number, count: number, activity: Activity,
  saveData: boolean, heatmap: boolean, contourLimit: number): number[] {
  const [ahead, behind] = saveData ? [1, 0] : windows[activity];
  // Leave space for the displayed contour. Heatmaps are compact blobs.
  const forward = Math.min(ahead, count - 1, heatmap ? Infinity : Math.min(6, contourLimit - 1));
  const back = heatmap ? Math.min(behind, index) : 0;
  const queue = new Set<number>();
  for (let d = 1; d <= forward || d <= back; d++) {
    if (d <= forward) queue.add((index + d) % count);
    if (d <= back) queue.add(index - d);
  }
  return [...queue];
}

// The displayed frame can share requests started by prefetch. Keep those
// alive when the playhead moves, aborting only hours outside the new window.
export class FrameRequests {
  private controllers = new Map<number, AbortController>();

  signal(hour: number) {
    let controller = this.controllers.get(hour);
    if (!controller) {
      controller = new AbortController();
      this.controllers.set(hour, controller);
    }
    return controller.signal;
  }

  retain(hours: number[]) {
    const keep = new Set(hours);
    for (const [hour, controller] of this.controllers) {
      if (!keep.has(hour)) {
        this.controllers.delete(hour);
        controller.abort();
      }
    }
  }
}

// An aborted fetch must be immediately retryable, even if its rejection
// hasn't run yet. Completed entries remain available for reverse scrubbing.
export function cachePending<T>(cache: Map<string, Promise<T>>, key: string,
  promise: Promise<T>, signal?: AbortSignal) {
  if (signal?.aborted) return;
  cache.set(key, promise);
  if (!signal) return;
  const forget = () => {
    if (cache.get(key) === promise) cache.delete(key);
  };
  signal.addEventListener('abort', forget);
  const done = () => signal.removeEventListener('abort', forget);
  promise.then(done, done);
}
