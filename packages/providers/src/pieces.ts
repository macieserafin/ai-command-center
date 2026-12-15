/** Longest text in one worker message; the runner refuses messages over 4096 characters. */
export const PIECE_CHARS = 2000;

/** Splits text into pieces the runner accepts, never inside a surrogate pair. */
export function pieces(text: string, size = PIECE_CHARS): string[] {
  const result: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + size, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    result.push(text.slice(start, end));
    start = end;
  }
  return result;
}
