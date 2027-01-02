// The firmware's own logic against the real other side: the phone's code from
// mobile/src/lib (not a copy made for this test), the real relay program, the
// keyboard table of desktop/agent and the vectors of signin/.
// Run by ../fw.sh test, which builds the programs and sets the paths.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import crypto from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";

const { BOXD, RELAY, PHONE, REPO, NACL } = process.env as Record<string, string>;
const nacl = createRequire(import.meta.url)(NACL);
const { DirectBoxWay, toBase64, fromBase64, requestProof, sealBody, sessionKeys } = await import(`${PHONE}/boxDirect.ts`);
const { RemoteBoxWay } = await import(`${PHONE}/boxRemote.ts`);

const c = {
  random: (n: number) => new Uint8Array(crypto.randomBytes(n)),
  sha512: (d: Uint8Array) => new Uint8Array(crypto.createHash("sha512").update(d).digest()),
  x25519: (s: Uint8Array, p: Uint8Array) => nacl.scalarMult(s, p),
  seal: (k: Uint8Array, n: Uint8Array, p: Uint8Array) => nacl.secretbox(p, n, k),
  unseal: (k: Uint8Array, n: Uint8Array, s: Uint8Array) => nacl.secretbox.open(s, n, k),
};
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const b64u = (b: Uint8Array | string) => Buffer.from(b).toString("base64url");
const children: ChildProcess[] = [];
after(() => children.forEach((p) => p.kill()));

class Box {
  id: string; secret = c.random(32); seed = c.random(32); signin = nacl.sign.keyPair();
  events: any[] = []; last: any; private p: ChildProcess; private waiting: ((v: any) => void)[] = [];
  onSend?: (text: string) => void; onRelay?: (what: string) => void;
  constructor(id = "box-example-0001") {
    this.id = id;
    this.p = spawn(BOXD, { stdio: ["pipe", "pipe", "inherit"] });
    children.push(this.p);
    createInterface({ input: this.p.stdout! }).on("line", (l) => this.waiting.shift()!(JSON.parse(l)));
  }
  async do(cmd: object): Promise<any> {
    const r = await new Promise<any>((ok) => { this.waiting.push(ok); this.p.stdin!.write(JSON.stringify(cmd) + "\n"); });
    this.last = r;
    for (const e of r.events) {
      if (e.send !== undefined) this.onSend?.(e.send);
      else if (String(e).startsWith("relay ")) this.onRelay?.(e);
      this.events.push(e);
    }
    return r;
  }
  start(more: object = {}) { return this.do({ do: "start", id: this.id, secret: hex(this.secret), seed: hex(this.seed), signin: [hex(this.signin.publicKey)], unix: NOW, ...more }); }
  async ask(method: string, target: string, o: any = {}) {
    const r = await this.do({ do: "ask", method, target, ...o });
    const body = Buffer.from(r.body, "base64");
    return { status: r.status, type: r.type, body, json: () => JSON.parse(body.toString()), events: r.events };
  }
  fetch = async (url: string, init: any = {}) => {
    const at = new URL(url), h = init.headers ?? {};
    const r = await this.ask(init.method ?? "GET", at.pathname + at.search, { auth: h.Authorization, grant: h["X-Yaver-Box-Grant"], sealed: h["X-Yaver-Box-Sealed"] === "1", body: init.body, outside: !!h["X-Yaver-Box-Grant"] });
    return new Response(r.body, { status: r.status, headers: { "Content-Type": r.type } });
  };
  get publicKey() { return toBase64(nacl.scalarMult.base(this.secret)); }
  grant(clientKey: string, more: any = {}, key = this.signin.secretKey) {
    const payload = b64u(JSON.stringify({ boxId: this.id, label: "0".repeat(32), userId: "user-1", role: "owner", shareId: "", clientKey, issuedAt: NOW - 1, expiresAt: NOW + 290, ...more }));
    return `v1.${payload}.${b64u(nacl.sign.detached(Buffer.from(`yaver-box-grant-v1.${payload}`), key))}`;
  }
  end() { this.p.kill(); }
}
const NOW = 1798000010;
const OWNER = "owner-session-token";

/** A box that is claimed and knows one phone; the phone uses the app's own code. */
async function home() {
  const box = new Box(), secret = c.random(32);
  await box.start({ code: "482913" });
  assert.equal((await box.ask("POST", "/auth/pair/submit?code=482913", { body: JSON.stringify({ token: OWNER, userId: "user-1" }) })).status, 200);
  const phone = { id: "phone-0001", secretKey: toBase64(secret), publicKey: toBase64(nacl.scalarMult.base(secret)) };
  const add = await box.ask("POST", "/box/direct/phones", { auth: `Bearer ${OWNER}`, body: JSON.stringify({ id: phone.id, name: "My phone", publicKey: phone.publicKey }) });
  assert.equal(add.status, 200);
  assert.equal(add.json().boxPublicKey, box.publicKey);
  const way = new DirectBoxWay({ id: box.id, name: "Box", publicKey: box.publicKey, addresses: ["192.168.1.9:18080"] }, phone, c, { fetch: box.fetch, keepAliveMs: 0 });
  return { box, phone, way };
}
/** The app's own code for the way from outside, with a sign-in service made here. */
function far(box: Box, more: any = {}, carry: any = box.fetch, state = { refuse: 0 }) {
  const way = new RemoteBoxWay(c, {
    service: "https://signin.test", boxId: box.id, boxPublicKey: box.publicKey, token: () => "my-sign-in", now: () => NOW * 1000,
    fetch: async (url: string, init: any) => {
      if (!url.startsWith("https://signin.test/")) return carry(url, init);
      if (state.refuse) return new Response("{}", { status: state.refuse });
      return new Response(JSON.stringify({ name: `${"0".repeat(32)}.box.test`, boxPublicKey: box.publicKey, expiresAt: NOW + 290, grant: box.grant(JSON.parse(init.body).clientKey, more) }));
    },
  });
  return way;
}
const post = (way: any, path: string, body: object = {}) => way.request(path, { method: "POST", body: JSON.stringify(body) });

test("grants: every vector of signin/testdata is judged as written there", async () => {
  const v = JSON.parse(readFileSync(`${REPO}/signin/testdata/grant_vectors.json`, "utf8"));
  const box = new Box();
  let good = 0;
  for (const x of v.vectors) {
    await box.start({ unix: x.now, signin: v.publicKeys.map((k: string) => hex(Buffer.from(k, "base64url"))) });
    // A grant that is taken gets one step further: "now prove that you hold its key".
    const code = (await box.ask("GET", "/kvm/status", { outside: true, grant: x.token })).json().code;
    if (x.valid) { good++; assert.equal(code, "BOX_GRANT_PROOF", x.name); } else assert.match(code, /^BOX_GRANT_(REFUSED|EXPIRED|MISSING)$/, x.name);
  }
  assert.ok(good > 0 && v.vectors.length > good);
  box.end();
});

test("a valid grant opens; the same grant changed in any one way does not", async () => {
  const box = new Box(); await box.start();
  const key = b64u(nacl.scalarMult.base(c.random(32))), body = JSON.stringify({ nonce: "AAAAAAAAAAAAAAAA" });
  const open = async (grant: string) => { const r = await box.ask("POST", "/box/direct/grant-open", { outside: true, grant, body }); return r.status === 200 ? "open" : r.json().code; };
  assert.equal(await open(box.grant(key)), "open");
  for (const [more, want] of [
    [{ boxId: "box-example-0002" }, "BOX_GRANT_REFUSED"], [{ role: "admin" }, "BOX_GRANT_REFUSED"], [{ shareId: "x1" }, "BOX_GRANT_REFUSED"],
    [{ role: "guest" }, "BOX_GRANT_REFUSED"], [{ expiresAt: NOW + 600 }, "BOX_GRANT_REFUSED"], [{ issuedAt: NOW - 100, expiresAt: NOW }, "BOX_GRANT_EXPIRED"],
    [{ issuedAt: NOW + 31, expiresAt: NOW + 200 }, "BOX_GRANT_EXPIRED"], [{ userId: "" }, "BOX_GRANT_REFUSED"],
  ] as const) assert.equal(await open(box.grant(key, more)), want, JSON.stringify(more));
  assert.equal(await open(box.grant(key, {}, nacl.sign.keyPair().secretKey)), "BOX_GRANT_REFUSED");
  assert.equal(await open(""), "BOX_GRANT_MISSING");
  await box.do({ do: "unix", t: 0 });
  box.end();
});

test("the box's pairing proof verifies with another library", async () => {
  const { box } = await home();
  const p = (await box.ask("POST", "/box/pair-proof", { auth: `Bearer ${OWNER}` })).json();
  const text = ["yaver-box-pair-v1", p.boxId, p.publicKey, p.signKey, p.proof.time, p.proof.nonce].join("\n");
  assert.ok(nacl.sign.detached.verify(Buffer.from(text), Buffer.from(p.proof.signature, "base64url"), Buffer.from(p.signKey, "base64")));
  const v = JSON.parse(readFileSync(`${REPO}/signin/testdata/pair_vector.json`, "utf8")).request; // same text, same shape
  assert.deepEqual([Object.keys(p).sort(), Object.keys(p.proof).sort(), p.proof.nonce.length], [Object.keys(v).sort(), Object.keys(v.proof).sort(), v.proof.nonce.length]);
  assert.ok(nacl.sign.detached.verify(Buffer.from(["yaver-box-pair-v1", v.boxId, v.publicKey, v.signKey, v.proof.time, v.proof.nonce].join("\n")), Buffer.from(v.proof.signature, "base64url"), Buffer.from(v.signKey, "base64")));
  box.end();
});

test("direct way with the phone's own code: control, picture, and a stranger", async () => {
  const { box, way } = await home();
  const s = await (await way.request("/kvm/status")).json();
  assert.equal(s.controlReady, true);
  const { sessionId } = await (await post(way, "/kvm/session/open")).json();
  const a = await post(way, "/kvm/action", { sessionId, kind: "key", key: "ctrl+alt+del" });
  assert.deepEqual(await a.json(), { ok: true, sequence: 1 });
  assert.ok(box.events.includes("keys 05 4c0000000000"));
  const pic = await box.fetch(way.frameUrl());
  assert.equal(pic.headers.get("Content-Type"), "image/jpeg");
  assert.equal((await box.fetch(way.frameUrl().replace("/capture/frame.jpg", "/kvm/status"))).status, 403);
  assert.equal((await box.ask("GET", "/kvm/status")).status, 401);
  assert.equal((await box.ask("GET", "/kvm/status", { auth: "Bearer wrong" })).status, 403);
  assert.equal((await box.ask("POST", "/box/direct/open", { body: JSON.stringify({ phone: "phone-0002", nonce: "AAAAAAAAAAAA" }) })).json().code, "BOX_PHONE_UNKNOWN");
  assert.equal((await box.ask("GET", "/tasks", { auth: `Bearer ${OWNER}` })).json().code, "BOX_NOT_SERVED");
  for (const p of ["/kvm/../auth/status", "/kvm//status", "/%6bvm/status", "/kvm/./status"]) assert.equal((await box.ask("GET", p, { auth: `Bearer ${OWNER}` })).status, 404, p);
  box.end();
});

test("direct way: replayed, changed and unsealed requests type nothing", async () => {
  const { box, phone } = await home();
  const open = (await box.ask("POST", "/box/direct/open", { body: JSON.stringify({ phone: phone.id, nonce: "AAAAAAAAAAAAAAAA" }) })).json();
  const keys = sessionKeys(c, c.x25519(fromBase64(phone.secretKey), fromBase64(box.publicKey)), box.id, phone.id, "AAAAAAAAAAAAAAAA", open.nonce);
  const send = (n: number, text: string, change: any = {}) => {
    const body = change.plain ? text : sealBody(c, keys, text);
    const auth = `YaverBox ${requestProof(c, keys, open.sid, n, "POST", "/kvm/session/open", body)}`;
    return box.ask("POST", "/kvm/session/open", { auth, body, sealed: !change.plain, ...change.with });
  };
  const first = await send(1, "{}");
  assert.equal(first.status, 200);
  assert.equal((await send(1, "{}")).json().code, "BOX_DIRECT_REPLAY");
  assert.equal((await send(70, "{}")).status, 200);
  assert.equal((await send(7, "{}")).status, 200, "63 back is inside the window");
  assert.equal((await send(7, "{}")).json().code, "BOX_DIRECT_REPLAY");
  assert.equal((await send(6, "{}")).json().code, "BOX_DIRECT_REPLAY", "64 back is outside");
  assert.equal((await send(0, "{}")).json().code, "BOX_DIRECT_REPLAY");
  assert.equal((await send(71, "{}", { plain: true })).json().code, "BOX_DIRECT_UNSEALED");
  assert.equal((await send(72, "{}", { with: { body: sealBody(c, keys, "{}") } })).json().code, "BOX_DIRECT_REFUSED");
  await box.do({ do: "run", ms: 181000 });
  assert.equal((await send(73, "{}")).json().code, "BOX_DIRECT_SESSION", "three quiet minutes end it");
  box.end();
});

test("every character arrives as the key of desktop/agent's US table", async () => {
  const go = readFileSync(`${REPO}/desktop/agent/box_keys.go`, "utf8");
  const block = go.slice(go.indexOf('boxLayout("us"'), go.indexOf("),", go.indexOf('boxLayout("us"')));
  const strings = [...block.slice(block.indexOf("\n")).matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`));
  const usages = go.slice(go.indexOf("boxKeyUsages = "), go.indexOf("}", go.indexOf("boxKeyUsages = "))).match(/0x[0-9A-Fa-f]{2}/g)!.map(Number);
  const rows = strings.join(""), plain = rows.slice(0, usages.length), shift = rows.slice(usages.length, 2 * usages.length);
  const want = new Map<string, string>([[" ", "00 2c"], ["\n", "00 28"], ["\t", "00 2b"]]);
  const h = (n: number) => n.toString(16).padStart(2, "0");
  usages.forEach((u, i) => { if (plain[i] !== " ") want.set(plain[i], `00 ${h(u)}`); if (shift[i] !== " ") want.set(shift[i], `02 ${h(u)}`); });
  const text = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join("") + "\n\t";
  const { box, way } = await home();
  const { sessionId } = await (await post(way, "/kvm/session/open")).json();
  await box.do({ do: "set", leds: 2 }); // Caps Lock is on at the PC
  box.events = [];
  assert.equal((await post(way, "/kvm/action", { sessionId, kind: "text", text })).status, 200);
  const pressed = box.events.filter((e) => /^keys .. (?!00)/.test(e)).map((e) => e.slice(5, 10));
  assert.deepEqual([pressed[0], pressed.at(-1)], ["00 39", "00 39"], "Caps Lock off before, on again after");
  assert.deepEqual(pressed.slice(1, -1), [...text].map((ch) => want.get(ch)));
  for (const bad of ["", "x".repeat(257), "ğ", "\u0007"]) { box.events = []; assert.equal((await post(way, "/kvm/action", { sessionId, kind: "text", text: bad })).status, 409); assert.deepEqual(box.events, []); }
  box.end();
});

test("actions: limits are checked before anything is pressed", async () => {
  const { box, way } = await home();
  const { sessionId } = await (await post(way, "/kvm/session/open")).json();
  const act = async (a: object) => { box.events = []; const r = await post(way, "/kvm/action", { sessionId, ...a }); const j = await r.json(); return j.ok ? box.events : String(j.error).split(":")[0]; };
  assert.deepEqual(await act({ kind: "tap", x: 1919, y: 0, width: 1920, height: 1080 }), ["abs 0 32767 0", "abs 1 32767 0", "abs 0 32767 0"]);
  assert.equal(await act({ kind: "tap", x: 1920, y: 0, width: 1920, height: 1080 }), "KVM_COORDINATES_INVALID");
  const drag = await act({ kind: "drag", x1: 0, y1: 0, x2: 100, y2: 50, width: 101, height: 51, durationMs: 99999 }) as string[];
  assert.ok(drag.length <= 130 && drag.at(-1) === "abs 0 32767 32767" && drag.at(-2) === "abs 1 32767 32767");
  assert.equal(await act({ kind: "strokes", strokes: [[4, 0], [300, 0]] }), "KVM_TEXT_BOUNDS");
  assert.equal(await act({ kind: "strokes", strokes: Array(65).fill([4, 0]) }), "KVM_TEXT_BOUNDS");
  assert.ok((await act({ kind: "strokes", strokes: [[0x14, 0x40]] })).includes("keys 40 140000000000"));
  assert.equal(await act({ kind: "key", key: "ctrl+nokey" }), "KVM_KEY_UNSUPPORTED");
  assert.equal(await act({ kind: "fly" }), "KVM_ACTION_UNSUPPORTED");
  assert.deepEqual(await act({ kind: "move", dx: 500, dy: -500 }), ["rel 0 127 -127 0"]);
  assert.deepEqual(await act({ kind: "button", button: "left", down: true }), ["rel 1 0 0 0"]);
  assert.deepEqual(await act({ kind: "move", dx: 1, dy: 1 }), ["rel 1 1 1 0"], "dragging keeps the button");
  box.end();
});

test("a lost link lets every key and button go within 10 seconds", async () => {
  const { box, way } = await home();
  const { sessionId } = await (await post(way, "/kvm/session/open")).json();
  await post(way, "/kvm/action", { sessionId, kind: "button", button: "left", down: true });
  box.events = [];
  await box.do({ do: "run", ms: 9000 });
  assert.deepEqual(box.events, []);
  await box.do({ do: "run", ms: 1200 });
  assert.deepEqual(box.events, ["keys 00 000000000000", "rel 0 0 0 0"]);
  assert.match((await (await post(way, "/kvm/action", { sessionId, kind: "key", key: "a" })).json()).error, /^KVM_LEASE_REQUIRED/);
  // The start-up key goes on without a link (that is its purpose) but ends by itself.
  const two = (await (await post(way, "/kvm/session/open")).json()).sessionId;
  await post(way, "/kvm/action", { sessionId: two, kind: "key_repeat", key: "f2", durationMs: 2000 });
  await box.do({ do: "run", ms: 3000 });
  box.events = [];
  await box.do({ do: "run", ms: 5000 });
  assert.ok(!box.events.some((e) => /^keys 00 3b/.test(e)));
  box.end();
});

test("two people: the second takes over, the first is told so", async () => {
  const { box, way } = await home();
  const one = (await (await post(way, "/kvm/session/open")).json()).sessionId, other = far(box);
  const two = (await (await post(other, "/kvm/session/open")).json()).sessionId;
  assert.notEqual(one, two);
  assert.match((await (await post(way, "/kvm/action", { sessionId: one, kind: "key", key: "a" })).json()).error, /^KVM_TAKEN_OVER/);
  assert.equal((await (await post(other, "/kvm/action", { sessionId: two, kind: "key", key: "a" })).json()).ok, true);
  box.end();
});

test("the lock button: 2 seconds lock, the app cannot unlock, a restart keeps it", async () => {
  const { box, way } = await home();
  const { sessionId } = await (await post(way, "/kvm/session/open")).json();
  await box.do({ do: "set", button: true }); await box.do({ do: "run", ms: 1900 });
  assert.equal(box.last.locked, false);
  box.events = [];
  await box.do({ do: "run", ms: 300 });
  assert.equal(box.last.locked, true);
  assert.ok(box.events.includes("endlive ") && box.events.includes("keys 00 000000000000"));
  await box.do({ do: "run", ms: 5000 });
  assert.equal(box.last.locked, true, "a button that is still held does not unlock again");
  await box.do({ do: "set", button: false }); await box.do({ do: "run", ms: 100 });
  for (const [p, b] of [["/kvm/session/open", {}], ["/kvm/action", { sessionId, kind: "key", key: "a" }], ["/kvm/view", {}], ["/kvm/power", { do: "force_off" }], ["/kvm/live", { offer: "x" }]] as const)
    assert.match((await (await post(way, p, b)).json()).error, /KVM_LOCKED/, p);
  assert.equal((await box.fetch(way.frameUrl())).status, 503);
  await box.start();
  assert.equal(box.last.locked, true);
  box.end();
});

test("pairing: ten wrong codes stop it, and a claimed box cannot be claimed again", async () => {
  const box = new Box(); await box.start({ code: "482913" });
  const claim = (code: string) => box.ask("POST", `/auth/pair/submit?code=${code}`, { body: JSON.stringify({ token: "t" }) });
  for (let i = 0; i < 10; i++) assert.equal((await claim("000000")).status, 403);
  assert.equal((await claim("482913")).status, 429);
  await box.do({ do: "run", ms: 300100 });
  assert.equal((await claim("482913")).status, 200);
  assert.equal((await claim("482913")).status, 404);
  assert.ok(!JSON.stringify((await box.ask("GET", "/health")).json()).includes("482913"));
  box.end();
});

test("power: a PC that is on is never switched off by 'on'; restart waits for off", async () => {
  const { box, way } = await home();
  const go = async (what: string) => { box.events = []; const j = await (await post(way, "/kvm/power", { do: what })).json(); return j.ok ? box.events : j.code; };
  assert.equal(await go("on"), "KVM_POWER_ALREADY_ON");
  assert.equal(await go("force_off"), "KVM_POWER_NO_CABLE");
  assert.equal(await go("restart"), "KVM_POWER_NO_WAY_ON");
  assert.equal((await post(way, "/kvm/power/setup", { cable: true, mac: "zz" })).status, 400);
  assert.equal((await post(way, "/kvm/power/setup", { cable: true, mac: "" })).status, 200);
  assert.deepEqual(await go("restart"), ["button 500"]);
  assert.equal(await go("force_off"), "KVM_POWER_BUSY");
  box.events = [];
  await box.do({ do: "run", ms: 20000 });
  assert.deepEqual(box.events, [], "still on: no second press, it would be a second 'off'");
  await box.do({ do: "set", usb: false }); await box.do({ do: "run", ms: 4900 });
  assert.deepEqual(box.events, []);
  await box.do({ do: "run", ms: 400 });
  assert.deepEqual(box.events, ["button 500"]);
  await box.do({ do: "set", usb: true });
  await go("restart"); box.events = []; await box.do({ do: "run", ms: 91000 });
  assert.match((await (await way.request("/kvm/power")).json()).problem, /KVM_POWER_STILL_ON/);
  box.end();
});

test("from outside with the phone's own code: sealed both ways, picture included", async () => {
  const { box } = await home();
  const seen: string[] = [];
  const way = far(box, {}, async (url: string, init: any) => { const r = await box.fetch(url, init); const t = await r.text(); seen.push(`${init.body ?? ""}${t}`); return new Response(t, { status: r.status, headers: r.headers }); });
  const { sessionId } = await (await post(way, "/kvm/session/open")).json();
  assert.equal((await post(way, "/kvm/action", { sessionId, kind: "text", text: "my secret" })).status, 200);
  const pic = await way.frame();
  assert.equal(pic.length, 23 + Math.ceil(250000 / 3) * 4);
  assert.ok(seen.every((t) => !t.includes("my secret") && !t.includes(sessionId)), "the carrier sees nothing");
  for (const auth of [`Bearer ${OWNER}`, `bearer ${OWNER}`]) assert.equal((await box.ask("GET", "/kvm/status", { outside: true, auth })).json().code, "BOX_REMOTE_SIGN_IN_REFUSED");
  for (const p of ["/health", "/auth/status", "/auth/pair/info", "/kvm/status"]) assert.equal((await box.ask("GET", p, { outside: true })).json().code, "BOX_GRANT_MISSING", p);
  box.end();
});

test("a guest: only the guest's screens, and out within 30 seconds of the end", async () => {
  const { box } = await home();
  const way = far(box, { role: "guest", shareId: "share-1", userId: "user-2" });
  assert.equal((await way.request("/kvm/status")).status, 200);
  await post(way, "/kvm/live", { offer: "sdp" });
  assert.ok(box.events.includes("live sdp share=share-1"));
  await assert.rejects(post(way, "/kvm/power/setup", { cable: true }));
  await assert.rejects(way.request("/box/direct/phones"));
  await box.do({ do: "set", share: 0 });
  await box.do({ do: "run", ms: 31000 });
  box.events = [];
  await assert.rejects(way.request("/kvm/status"), /no longer have access/);
  assert.ok(box.events.includes("endlive share-1"));
  const two = new Box(); await two.start(); // server unreachable: 60 s after the last yes, no longer
  const w2 = far(two, { role: "guest", shareId: "share-1" });
  assert.equal((await w2.request("/kvm/status")).status, 200);
  await two.do({ do: "set", share: -1 }); await two.do({ do: "run", ms: 45000 });
  assert.equal((await w2.request("/kvm/status")).status, 200);
  await two.do({ do: "run", ms: 20000 });
  await assert.rejects(w2.request("/kvm/status"));
  box.end(); two.end();
});

test("relay line: tries again slower and slower, never faster than it may", async () => {
  const box = new Box(); await box.start();
  await box.do({ do: "set", line: false });
  const at: number[] = [];
  box.onRelay = (w) => { if (w === "relay connect") at.push(box.last.ms); };
  await box.do({ do: "relay", device: box.id, token: OWNER });
  for (let i = 0; i < 6000; i++) await box.do({ do: "run", ms: 100 });
  const gaps = at.slice(1).map((t, i) => t - at[i]);
  assert.ok(gaps[0] >= 700 && gaps[0] <= 1400 && Math.max(...gaps) <= 75200 && Math.min(...gaps.slice(6)) >= 44900, gaps.join());
  assert.ok(at.length < 22, `${at.length} tries in ten minutes`);
  box.end();
});

test("relay line: a dead line is noticed without any sign from the network", async () => {
  const box = new Box(); await box.start();
  const said: string[] = [];
  box.onRelay = (w) => said.push(w); box.onSend = (t) => said.push(JSON.parse(t).type);
  await box.do({ do: "relay", device: box.id, token: OWNER }); await box.do({ do: "run", ms: 100 });
  await box.do({ do: "relay_up" }); await box.do({ do: "relay_text", text: '{"type":"registered","ok":true}' });
  await box.do({ do: "run", ms: 26000 }); assert.ok(said.includes("ping"));
  await box.do({ do: "relay_text", text: '{"type":"pong"}' });
  await box.do({ do: "run", ms: 59000 }); assert.ok(!said.includes("relay hangup"));
  await box.do({ do: "run", ms: 2000 }); assert.ok(said.includes("relay hangup"));
  for (const junk of ["", "{", "[]", '{"type":7}', '{"type":"request"}', '{"type":"request","request":{"id":"1"}}', "\u0000"]) await box.do({ do: "relay_text", text: junk });
  box.end();
});

test("the real relay program: phone → relay → box, through a relay that is killed", { timeout: 60000 }, async () => {
  const { box } = await home();
  const http = 21000 + Math.floor(Math.random() * 20000), pw = "test-relay-password";
  const run = async () => {
    const p = spawn(RELAY, ["serve", "--http-port", String(http), "--quic-port", String(http + 1), "--password", pw, "--convex-url", ""], { stdio: "ignore", env: { PATH: process.env.PATH!, HOME: "/nonexistent" } });
    children.push(p);
    for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${http}/health`)).ok) return p; } catch { /* not yet */ } await new Promise((ok) => setTimeout(ok, 50)); }
    throw new Error("the relay did not start");
  };
  let relay = await run(), ws: any = null;
  // This test carries the bytes; what is said and when is decided by the firmware's code.
  box.onRelay = (w) => {
    if (w === "relay hangup") { ws?.close(); return; }
    const line: any = new (WebSocket as any)(`ws://127.0.0.1:${http}/agent/tunnel/ws`, { headers: { Origin: "http://box" } });
    ws = line;
    line.onopen = () => box.do({ do: "relay_up" });
    line.onmessage = (m: any) => box.do({ do: "relay_text", text: String(m.data) });
    line.onclose = () => { if (ws === line) { ws = null; void box.do({ do: "relay_down" }); } };
    line.onerror = () => {};
  };
  box.onSend = (t) => ws?.send(t);
  await box.do({ do: "relay", device: box.id, token: OWNER, password: pw });
  const clock = setInterval(() => void box.do({ do: "run", ms: 500 }), 50); // ten times real speed
  const ready = async () => { for (let i = 0; i < 300; i++) { if (box.last.relay === 3) return; await new Promise((ok) => setTimeout(ok, 50)); } assert.fail(`not ready: ${box.last.refused}`); };
  try {
    await ready();
    // The password stands for the relay's own door; see BOARD_P4.md, "what the server needs".
    const carry = (url: string, init: any) => fetch(`http://127.0.0.1:${http}/d/${box.id}${new URL(url).pathname}`, { ...init, headers: { ...init.headers, "X-Relay-Password": pw } });
    const way = far(box, {}, carry);
    const { sessionId } = await (await post(way, "/kvm/session/open")).json();
    assert.match(sessionId, /^kvm-/);
    assert.equal((await way.frame()).length, 23 + Math.ceil(250000 / 3) * 4);
    relay.kill("SIGKILL");
    for (let i = 0; i < 100 && box.last.relay === 3; i++) await new Promise((ok) => setTimeout(ok, 50));
    assert.notEqual(box.last.relay, 3);
    await assert.rejects(way.request("/kvm/status"));
    relay = await run();
    await ready();
    assert.equal((await way.request("/kvm/status")).status, 200);
  } finally { clearInterval(clock); box.onRelay = undefined; relay.kill(); ws?.close(); }
  box.end();
});
