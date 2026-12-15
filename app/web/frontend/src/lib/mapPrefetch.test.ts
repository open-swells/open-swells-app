import { describe, expect, it } from 'vitest';
import { cachePending, FrameRequests, prefetchIndices } from './mapPrefetch';

describe('forecast prefetch', () => {
  it('expands the window only for interaction and playback', () => {
    const window = (activity: Parameters<typeof prefetchIndices>[2], saveData = false) =>
      prefetchIndices(10, 209, activity, saveData, true, 8);
    expect(window('initial')).toEqual([11, 12]);
    expect(window('idle')).toEqual([11, 9, 12, 13]);
    expect(window('scrub')).toEqual([11, 9, 12, 8, 13, 14, 15, 16]);
    expect(window('play')).toHaveLength(30);
    expect(window('play', true)).toEqual([11]);
  });

  it('reserves a contour slot for the current frame and wraps short runs once', () => {
    expect(prefetchIndices(208, 209, 'play', false, false, 4)).toEqual([0, 1, 2]);
    expect(prefetchIndices(0, 209, 'play', false, false, 8)).toHaveLength(6);
    expect(prefetchIndices(2, 3, 'play', false, true, 8)).toEqual([0, 1]);
    expect(prefetchIndices(0, 1, 'idle', false, true, 8)).toEqual([]);
  });

  it('keeps promoted requests, cancels obsolete work and permits immediate retries', async () => {
    const requests = new FrameRequests();
    const cache = new Map<string, Promise<number>>();
    const pending = new Promise<number>(() => {});
    const old = requests.signal(0);
    const next = requests.signal(1);
    cachePending(cache, 'old', pending, old);
    cachePending(cache, 'next', pending, next);
    cachePending(cache, 'done', Promise.resolve(1), old);
    await Promise.resolve();
    requests.retain([1, 2]);
    expect(requests.signal(1)).toBe(next);
    expect(next.aborted).toBe(false);
    expect(old.aborted).toBe(true);
    expect(cache.has('old')).toBe(false);
    expect(cache.has('done')).toBe(true);
    expect(cache.get('next')).toBe(pending);
    expect(requests.signal(0).aborted).toBe(false);
    requests.retain([]);
    expect(next.aborted).toBe(true);
  });
});
