/** Most reasoning AICC stores for one answer; more is cut once, with a note in the steps. */
export const THINKING_LIMIT = 200_000;

/** The part of a reasoning piece that still fits, given how much this run already stored. */
export function keepThinking(used: number, message: string): { keep: string; cut: boolean } {
  const room = Math.max(0, THINKING_LIMIT - used);
  if (message.length <= room) return { keep: message, cut: false };
  return { keep: message.slice(0, room), cut: room > 0 };
}
