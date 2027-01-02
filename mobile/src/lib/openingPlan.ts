// Timing of the opening, in milliseconds. Kept apart from the component so it can be tested.
export const OPENING = {
  /** The first frame equals the system launch screen, then the sun goes down. */
  set: 160,
  /** The sun comes up; rays and waves of light start near the top. */
  rise: 420,
  rays: 380,
  rayStep: 60,
  wave: 720,
  name: 320,
  /** Earliest moment the app may be shown. */
  shown: 1150,
  leave: 340,
  /** With "Reduce Motion" on: a still logo and a short fade. */
  stillShown: 500,
  stillLeave: 200,
  /** Never hold the app longer than this, whatever the account check does. */
  limit: 6000,
} as const;

/** How long to wait from now before leaving. null = the app is not ready yet, keep waiting. */
export function leaveDelay(elapsed: number, ready: boolean, still: boolean): number | null {
  const shown = still ? OPENING.stillShown : OPENING.shown;
  if (ready) return Math.max(0, shown - elapsed);
  return elapsed >= OPENING.limit ? 0 : null;
}
