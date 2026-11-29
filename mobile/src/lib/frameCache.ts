import { Directory, File, Paths } from 'expo-file-system';

// Forecast frames (heatmap_XXX.webp, nwps_*_XXX.png) downloaded to the
// cache directory, so the map's image sources load from disk and playback
// can wait for a frame to be ready before stepping (the web map does the
// same with object URLs; see loadImageFrame/decodeAhead in map.html).
//
// One directory per run; older runs are deleted when a new one starts.

const MAX_FILES = 60;

const root = new Directory(Paths.cache, 'forecast-frames');

type Entry = Promise<string | null>;

export class FrameCache {
  private dir: Directory;
  private entries = new Map<string, Entry>(); // name -> file:// uri (LRU order)

  constructor(readonly run: string) {
    this.dir = new Directory(root, run.replace(/[^\w-]/g, ''));
    try {
      if (!root.exists) root.create({ intermediates: true, idempotent: true });
      for (const item of root.list()) {
        if (item instanceof Directory && item.name !== this.dir.name) item.delete();
      }
      if (!this.dir.exists) this.dir.create({ idempotent: true });
    } catch (error) {
      console.warn('Frame cache unavailable', error);
    }
  }

  /** file:// URI for a frame, downloading it if needed; null on failure. */
  get(url: string, name: string): Entry {
    const existing = this.entries.get(name);
    if (existing) {
      // refresh LRU position
      this.entries.delete(name);
      this.entries.set(name, existing);
      return existing;
    }
    const file = new File(this.dir, name);
    const entry: Entry = (async () => {
      try {
        if (file.exists) return file.uri;
        const downloaded = await File.downloadFileAsync(url, file, { idempotent: true });
        return downloaded.uri;
      } catch {
        // Missing hour or network blip: forget it so a later call retries.
        this.entries.delete(name);
        return null;
      }
    })();
    this.entries.set(name, entry);
    this.evict();
    return entry;
  }

  /** Whether a frame is on disk already (without waiting). */
  has(name: string): boolean {
    return this.entries.has(name);
  }

  private evict() {
    while (this.entries.size > MAX_FILES) {
      const oldest = this.entries.keys().next().value as string;
      const entry = this.entries.get(oldest);
      this.entries.delete(oldest);
      entry?.then((uri) => {
        if (!uri) return;
        try {
          new File(uri).delete();
        } catch {}
      });
    }
  }
}

let current: FrameCache | null = null;

/**
 * The cache for a run. Idempotent per run, so it can be read while
 * rendering; a new run replaces (and clears out) the previous one.
 */
export function frameCacheFor(run: string): FrameCache {
  if (!current || current.run !== run) current = new FrameCache(run);
  return current;
}
