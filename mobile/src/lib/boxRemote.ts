// The way to a box from anywhere: through the box's own tunnel, with a grant.
//
// The app asks the coordination service (signin/) for a grant: a signed, five
// minute permission for one box. The grant opens the gate and the box; every
// request is then proven and sealed with a key only this app and the box can
// make, so the carrier in between reads nothing and can change nothing.
// The wire: top of desktop/agent/box_grant.go. My sign-in goes to the
// coordination service only, never to the box and never into an address.
// No phone libraries in here, so the tests run this in plain Node.
import type { BoxWay } from "./boxAccess";
import { fromBase64, mac32, requestProof, sealBody, toBase64, type DirectCrypto, type SessionKeys } from "./boxDirect.ts";

export interface RemoteCrypto extends DirectCrypto {
  /** NaCl secretbox.open; null when it does not open. */
  unseal(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array): Uint8Array | null;
}

export type RemoteCode = "SIGNED_OUT" | "NO_ACCESS" | "OFFLINE" | "BOX_AWAY" | "NOT_THE_BOX" | "BUSY" | "ALREADY_ADDED" | "NOT_ADDED";
const SAID: Record<RemoteCode, string> = {
  SIGNED_OUT: "Sign in again.",
  NO_ACCESS: "You no longer have access to this box.",
  OFFLINE: "No connection. Check the phone's internet and try again.",
  BOX_AWAY: "The box did not answer. Check its power and its internet.",
  NOT_THE_BOX: "Something other than your box answered. Nothing was sent to it.",
  BUSY: "Too many tries. Wait a minute and try again.",
  ALREADY_ADDED: "This box is already set up to be reached from outside.",
  NOT_ADDED: "The box could not be set up to be reached from outside. Try again on the box's own network.",
};
export class RemoteError extends Error {
  readonly code: RemoteCode;
  constructor(code: RemoteCode) { super(SAID[code]); this.code = code; }
}

const LABEL = "yaver-box-remote-v1";
const BASE_POINT = new Uint8Array(32); BASE_POINT[0] = 9;
const RENEW_BEFORE_S = 60; // a grant is asked for again this long before its end
const QUIET_MS = 60_000;   // after this much silence, check the session before sending a key press

export interface RemoteKeys extends SessionKeys { answer: Uint8Array }
export function remoteKeys(c: DirectCrypto, shared: Uint8Array, boxId: string, clientKey: string, nonce: string, boxNonce: string): RemoteKeys {
  const about = `|${boxId}|${clientKey}|${nonce}|${boxNonce}`;
  return {
    mac: mac32(c, shared, `${LABEL}|mac${about}`), seal: mac32(c, shared, `${LABEL}|seal${about}`), answer: mac32(c, shared, `${LABEL}|answer${about}`),
  };
}

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
export interface RemoteOptions {
  /** The coordination service, https, no trailing slash. */
  service: string;
  boxId: string;
  token: () => string | null;
  /** The box's public key as this app already knows it. When given, no other key is accepted. */
  boxPublicKey?: string;
  fetch?: Fetcher;
  now?: () => number;
}

async function timed(f: Fetcher, url: string, init: RequestInit, timeoutMs: number): Promise<{ status: number; text: string }> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), timeoutMs);
  // The body is read inside the time limit too.
  try { const res = await f(url, { ...init, signal: stop.signal }); return { status: res.status, text: await res.text() }; } finally { clearTimeout(timer); }
}
function parse(text: string): any { try { return JSON.parse(text); } catch { return null; } }

/** One signed-in question to the coordination service. */
async function askService(o: Pick<RemoteOptions, "service" | "token" | "fetch">, path: string, body: object): Promise<{ status: number; reply: any }> {
  const token = o.token();
  if (!token) throw new RemoteError("SIGNED_OUT");
  let res;
  try {
    res = await timed(o.fetch ?? fetch, `${o.service}${path}`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
    }, 15000);
  } catch { throw new RemoteError("OFFLINE"); }
  if (res.status === 401) throw new RemoteError("SIGNED_OUT");
  if (res.status === 429) throw new RemoteError("BUSY");
  return { status: res.status, reply: parse(res.text) };
}

/** Adds my box to my account at the coordination service. `home` is the way the
 *  phone already has to its own box; the box itself must say it may be added. */
export async function addBoxRemote(o: Pick<RemoteOptions, "service" | "token" | "fetch" | "boxId" | "boxPublicKey">, home: BoxWay): Promise<void> {
  const res = await home.request("/box/pair-proof", { method: "POST" }, 8000).catch(() => null);
  const proof = res?.ok ? await res.json().catch(() => null) as { boxId?: string; publicKey?: string } | null : null;
  if (!proof) throw new RemoteError("NOT_ADDED");
  if (proof.boxId !== o.boxId || (o.boxPublicKey && proof.publicKey !== o.boxPublicKey)) throw new RemoteError("NOT_THE_BOX");
  const { status, reply } = await askService(o, "/boxes", proof);
  if (status === 409 && reply?.error === "already_paired") throw new RemoteError("ALREADY_ADDED");
  if (status !== 201 && status !== 200) throw new RemoteError("NOT_ADDED");
}

interface Granted { host: string; grant: string; until: number; boxPublicKey: string }
interface Session { sid: string; keys: RemoteKeys; n: number; used: number }
interface Answer { status: number; type: string; body: Uint8Array }

export class RemoteBoxWay implements BoxWay {
  private granted: Granted | null = null;
  private session: Session | null = null;
  private opening: Promise<void> | null = null;
  private readonly secret: Uint8Array;
  private readonly clientKey: string;
  private readonly o: RemoteOptions;
  private readonly c: RemoteCrypto;
  constructor(c: RemoteCrypto, o: RemoteOptions) {
    this.c = c; this.o = o;
    // A key of this one way. It is never stored and never leaves this object.
    this.secret = c.random(32);
    this.clientKey = toBase64(c.x25519(this.secret, BASE_POINT), true);
  }
  private now() { return (this.o.now ?? Date.now)(); }

  open(): Promise<void> {
    this.opening ??= this.connect().finally(() => { this.opening = null; });
    return this.opening;
  }

  private async renew(): Promise<Granted> {
    const { status, reply } = await askService(this.o, "/box/grant", { boxId: this.o.boxId, clientKey: this.clientKey });
    if (status === 404) { this.granted = null; this.session = null; throw new RemoteError("NO_ACCESS"); }
    if (status !== 200 || typeof reply?.name !== "string" || !/^[0-9a-f]{32}\.[a-z0-9.-]+$/.test(reply.name) || typeof reply.grant !== "string") throw new RemoteError("OFFLINE");
    const same = (a: string, b: string) => toBase64(fromBase64(a)) === toBase64(fromBase64(b));
    if (this.o.boxPublicKey && !same(reply.boxPublicKey, this.o.boxPublicKey)) throw new RemoteError("NOT_THE_BOX");
    this.granted = { host: reply.name, grant: reply.grant, until: Number(reply.expiresAt) || 0, boxPublicKey: reply.boxPublicKey };
    return this.granted;
  }
  private async grant(): Promise<Granted> {
    const g = this.granted;
    return g && g.until - this.now() / 1000 > RENEW_BEFORE_S ? g : this.renew();
  }

  private async connect(): Promise<void> {
    this.session = null;
    const g = await this.grant();
    const nonce = toBase64(this.c.random(16), true);
    const res = await this.carry(g, "/box/direct/grant-open", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ nonce }) }, 10000);
    const reply = parse(res.text);
    if (reply?.code === "KVM_ACCESS_ENDED") throw new RemoteError("NO_ACCESS");
    if (res.status !== 200 || !reply?.sid || !reply.nonce || !reply.proof) { this.granted = null; throw new RemoteError("BOX_AWAY"); }
    const shared = this.c.x25519(this.secret, fromBase64(g.boxPublicKey));
    if (shared.every((b) => b === 0)) throw new RemoteError("NOT_THE_BOX");
    const keys = remoteKeys(this.c, shared, this.o.boxId, this.clientKey, nonce, reply.nonce);
    // Only the box can make this proof. Nothing is sent to anything else.
    if (reply.proof !== toBase64(mac32(this.c, keys.mac, `box|${reply.sid}`), true)) throw new RemoteError("NOT_THE_BOX");
    this.session = { sid: reply.sid, keys, n: 0, used: this.now() };
  }

  async request(path: string, init: RequestInit = {}, timeoutMs = 15000): Promise<Response> {
    const a = await this.ask(path, init, timeoutMs);
    const empty = a.status === 204 || a.status === 205 || a.status === 304;
    // Text goes in as text: some phones cannot make a Response from bytes.
    const body = empty ? null : /^image\//.test(a.type) ? a.body.slice().buffer as ArrayBuffer : new TextDecoder().decode(a.body);
    return new Response(body, { status: a.status, headers: a.type ? { "Content-Type": a.type } : {} });
  }

  private async ask(path: string, init: RequestInit, timeoutMs: number): Promise<Answer> {
    const method = (init.method ?? "GET").toUpperCase();
    if (!this.session) await this.open();
    // A key press is sent once and never again by itself: a carrier that hides
    // the box's answer must not get it typed twice. So a session that may have
    // ended is checked first, with a request that changes nothing.
    else if (method !== "GET" && this.now() - this.session.used > QUIET_MS && !(await this.once("/box/direct/ping", { method: "POST" }, 8000))) await this.open();
    const first = await this.once(path, init, timeoutMs);
    if (first) return first;
    if (method !== "GET") throw new RemoteError("BOX_AWAY");
    await this.open();
    const second = await this.once(path, init, timeoutMs);
    if (!second) throw new RemoteError("BOX_AWAY");
    return second;
  }

  /** One proven request. null: the gate or the box did not take the session or the grant. */
  private async once(path: string, init: RequestInit, timeoutMs: number): Promise<Answer | null> {
    if (init.body != null && typeof init.body !== "string") throw new Error("only text can be sent to the box this way");
    const g = await this.grant();
    const s = this.session;
    if (!s) return null;
    const method = (init.method ?? "GET").toUpperCase();
    const body = init.body ? sealBody(this.c, s.keys, init.body) : "";
    const n = ++s.n;
    const headers: Record<string, string> = { Authorization: `YaverGrant ${requestProof(this.c, s.keys, s.sid, n, method, path, body)}` };
    if (body) { headers["X-Yaver-Box-Sealed"] = "1"; headers["Content-Type"] = "text/plain"; }
    const res = await this.carry(g, path, { method, headers, body: body || undefined }, timeoutMs);
    const opened = this.openAnswer(s, n, res);
    if (opened) { s.used = this.now(); return opened; }
    // Not sealed: said by the gate or by the box before it looked at the request.
    // It is not proven, so it decides nothing except "this did not work".
    if (this.session === s) this.session = null;
    const code = parse(res.text)?.code;
    if (code === "KVM_ACCESS_ENDED") { this.granted = null; throw new RemoteError("NO_ACCESS"); }
    if (res.status === 404) this.granted = null; // the gate's one answer: ask for a new grant
    return null;
  }

  /** Every answer of the box is sealed and names the request it belongs to. */
  private openAnswer(s: Session, n: number, res: { status: number; text: string }): Answer | null {
    let raw: Uint8Array;
    try { raw = fromBase64(res.text.trim()); } catch { return null; }
    if (raw.length < 24 + 16) return null;
    const plain = this.c.unseal(s.keys.answer, raw.subarray(0, 24), raw.subarray(24));
    const end = plain ? plain.indexOf(10) : -1;
    if (!plain || end < 0) return null;
    const head = /^(\d+)\|(\d{3})\|(.*)$/.exec(new TextDecoder().decode(plain.subarray(0, end)));
    if (!head || Number(head[1]) !== n) return null; // an answer to another request
    return { status: Number(head[2]), type: head[3], body: plain.subarray(end + 1) };
  }

  private async carry(g: Granted, path: string, init: RequestInit, timeoutMs: number) {
    try {
      return await timed(this.o.fetch ?? fetch, `https://${g.host}${path}`, {
        ...init, headers: { ...(init.headers as Record<string, string>), "X-Yaver-Box-Grant": g.grant },
      }, timeoutMs);
    } catch { throw new RemoteError("BOX_AWAY"); }
  }

  /** The box's picture, opened, as an address an image view can show. */
  async frame(): Promise<string> {
    const a = await this.ask("/capture/frame.jpg", {}, 15000);
    if (a.status !== 200 || !/^image\//.test(a.type)) throw new RemoteError("BOX_AWAY");
    return `data:${a.type};base64,${toBase64(a.body)}`;
  }
  /** There is no address to load a picture from: it arrives sealed. Use frame(). */
  frameUrl(): string { return ""; }

  close() {
    if (this.session) void this.once("/box/direct/close", { method: "POST" }, 3000).catch(() => {});
    this.session = null;
  }
}
