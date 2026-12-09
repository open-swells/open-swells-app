// Search keys ignore case and accents, so "pavones" finds "Pavónes" and
// "Nazaré" is found by "nazare". The server pages (landing, station nav)
// fold the same way inline.
export function foldText(s: string | null | undefined): string {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
}
