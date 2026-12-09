// Sharing a link: the system share sheet where the browser has one (phones,
// Safari, Edge), else the clipboard.

export type ShareResult = 'shared' | 'copied' | 'cancelled' | 'failed';

function copyWithTextarea(text: string): boolean {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the textarea */
  }
  return copyWithTextarea(text);
}

export function canNativeShare(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.share === 'function';
}

export async function shareOrCopy(url: string, title?: string): Promise<ShareResult> {
  if (canNativeShare()) {
    try {
      await navigator.share(title ? { title, url } : { url });
      return 'shared';
    } catch (err) {
      // Dismissing the sheet is not a failure; anything else (no
      // permission, unsupported data) falls back to copying.
      if ((err as DOMException)?.name === 'AbortError') return 'cancelled';
    }
  }
  return (await copyText(url)) ? 'copied' : 'failed';
}

// A page URL with the viewer's model and day kept, so the link opens what
// they are looking at. The default model ("noaa") and an empty day are left
// out.
export function withViewParams(url: string, opts: { model?: string | null; day?: string | null }): string {
  const u = new URL(url, typeof window !== 'undefined' ? window.location.origin : 'https://openswells.com');
  if (opts.model && opts.model !== 'noaa') u.searchParams.set('model', opts.model);
  else u.searchParams.delete('model');
  if (opts.day && /^\d{4}-\d{2}-\d{2}$/.test(opts.day)) u.searchParams.set('day', opts.day);
  else u.searchParams.delete('day');
  return u.toString();
}
