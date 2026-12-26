// What the PC next to a box is doing, in words, for My PCs.
//
// The box says it with each heartbeat (desktop/agent/box_status.go). Whether
// the box is still heard is decided from the heartbeat's time, never from the
// state itself: a box that stopped talking must not keep saying "running".
// Pure, so it is tested without a page (lib/boxPcState.test.ts).

const WORDS: Record<string, string> = {
  off: "PC is off",
  no_picture: "PC is on, no picture",
  bios: "PC is in its BIOS or boot menu",
  loading: "PC is starting",
  running: "PC is running",
  stuck: "PC seems stuck",
  updating: "PC is updating",
};

function ago(ms: number): string {
  const min = Math.floor(ms / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.floor(h / 24)} days ago`;
}

/** One line under the box's name. lastHeardMs = the last heartbeat, 0 = never. */
export function boxPcLine(pcState: string | undefined, lastHeardMs: number, online: boolean, now: number): string {
  if (!lastHeardMs) return "Not heard from yet";
  const heard = ago(Math.max(0, now - lastHeardMs));
  if (!online) {
    const last = pcState && WORDS[pcState] ? `. Last said: ${WORDS[pcState]}` : "";
    return `Box not heard from since ${heard}${last}`;
  }
  const words = pcState && WORDS[pcState] ? WORDS[pcState] : "Box online";
  return `${words} · heard ${heard}`;
}
