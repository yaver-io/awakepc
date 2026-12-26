/**
 * boxRemote.test.ts — `node --experimental-strip-types --test src/lib/boxRemote.test.ts`
 *
 * The app's side of reaching a box from anywhere. The service, the gate and the
 * box here are stand-ins that follow signin/server.go, cloudflare/box-gate and
 * desktop/agent/box_grant.go; the fixed numbers are the same as in
 * box_grant_test.go (TestBoxRemoteNumbersSharedWithTheApp).
 */
import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import { fromBase64, mac32, requestProof, toBase64 } from "./boxDirect.ts";
import { RemoteBoxWay, RemoteError, addBoxRemote, remoteKeys, type RemoteCrypto, type RemoteKeys } from "./boxRemote.ts";

const der = (head: string, raw: Uint8Array) => Buffer.concat([Buffer.from(head, "hex"), raw]);
const secretOf = (raw: Uint8Array) => crypto.createPrivateKey({ key: der("302e020100300506032b656e04220420", raw), format: "der", type: "pkcs8" });
const publicOf = (secret: Uint8Array) => new Uint8Array(crypto.createPublicKey(secretOf(secret)).export({ format: "der", type: "spki" }).subarray(12));
// Node has no NaCl secretbox. The stand-in is authenticated too, so a changed answer does not open.
const c: RemoteCrypto = {
  random: (n) => new Uint8Array(crypto.randomBytes(n)),
  sha512: (data) => new Uint8Array(crypto.createHash("sha512").update(data).digest()),
  x25519: (secret, theirs) => new Uint8Array(crypto.diffieHellman({
    privateKey: secretOf(secret), publicKey: crypto.createPublicKey({ key: der("302a300506032b656e032100", theirs), format: "der", type: "spki" }),
  })),
  seal: (key, nonce, plain) => {
    const a = crypto.createCipheriv("aes-256-gcm", key, nonce.subarray(0, 12));
    const out = Buffer.concat([a.update(plain), a.final()]);
    return new Uint8Array(Buffer.concat([a.getAuthTag(), out]));
  },
  unseal: (key, nonce, sealed) => {
    const a = crypto.createDecipheriv("aes-256-gcm", key, nonce.subarray(0, 12));
    a.setAuthTag(sealed.subarray(0, 16));
    try { return new Uint8Array(Buffer.concat([a.update(sealed.subarray(16)), a.final()])); } catch { return null; }
  },
};
const text = (raw: Uint8Array) => new TextDecoder().decode(raw);
const bytes = (s: string) => new TextEncoder().encode(s);
const HOST = "0123456789abcdef0123456789abcdef.boxes.example.invalid";
const JPEG = new Uint8Array([0xff, 0xd8, 0, 200, 255, 0x7c, 10, 0xd9]);

function world() {
  const secret = c.random(32);
  const w = {
    now: 1_798_000_000_000, grants: 0, allowed: true, got: [] as string[], urls: [] as string[], bearers: [] as string[], sent: [] as string[],
    sessions: new Map<string, { keys: RemoteKeys; seen: Set<string> }>(),
    boxSecret: secret, publicKey: toBase64(publicOf(secret)),
    /** What the carrier does with an answer of the box. */
    carrier: (_path: string, res: Response): Response | Promise<Response> => res,
  };
  const say = (status: number, body: object) => new Response(JSON.stringify(body), { status });
  const grantOf = new Map<string, { clientKey: string; until: number }>();
  const box = (at: URL, init: RequestInit): Response => {
    const h = init.headers as Record<string, string>;
    const g = grantOf.get(h["X-Yaver-Box-Grant"]);
    if (!g || w.now / 1000 >= g.until) return say(404, { error: "not_found" });
    const method = init.method ?? "GET", body = String(init.body ?? "");
    if (at.pathname === "/box/direct/grant-open") {
      const { nonce } = JSON.parse(body);
      const sid = toBase64(c.random(12), true), boxNonce = toBase64(c.random(16), true);
      const keys = remoteKeys(c, c.x25519(w.boxSecret, fromBase64(g.clientKey)), "box-example-0001", g.clientKey, nonce, boxNonce);
      w.sessions.set(sid, { keys, seen: new Set() });
      return say(200, { ok: true, sid, nonce: boxNonce, proof: toBase64(mac32(c, keys.mac, `box|${sid}`), true) });
    }
    const [sid, n] = h.Authorization.replace("YaverGrant ", "").split(".");
    const s = w.sessions.get(sid);
    if (!s) return say(401, { ok: false, code: "BOX_GRANT_OPEN_AGAIN" });
    if (h.Authorization !== `YaverGrant ${requestProof(c, s.keys, sid, Number(n), method, at.pathname + at.search, body)}` || s.seen.has(n)) return say(401, { ok: false, code: "BOX_GRANT_PROOF" });
    s.seen.add(n);
    let plain = "";
    if (body) {
      if (h["X-Yaver-Box-Sealed"] !== "1") return say(400, { ok: false, code: "BOX_GRANT_UNSEALED" });
      const raw = fromBase64(body);
      plain = text(c.unseal(s.keys.seal, raw.subarray(0, 24), raw.subarray(24))!);
    }
    w.got.push(`${method} ${at.pathname}${at.search} ${plain}`.trim());
    const picture = at.pathname === "/capture/frame.jpg";
    const answer = picture ? Buffer.concat([bytes(`${n}|200|image/jpeg\n`), JPEG]) : bytes(`${n}|${at.pathname === "/kvm/none" ? 409 : 200}|application/json\n{"ok":true,"said":"şifre"}`);
    const nonce = c.random(24);
    return new Response(toBase64(new Uint8Array(Buffer.concat([nonce, c.seal(s.keys.answer, nonce, new Uint8Array(answer))]))), { status: 200 });
  };
  const fetcher = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const at = new URL(url), h = init.headers as Record<string, string>;
    w.urls.push(url);
    if (at.host === "signin.example.invalid") {
      w.bearers.push(h.Authorization);
      const body = JSON.parse(String(init.body));
      if (at.pathname === "/boxes") { w.sent.push(JSON.stringify(body)); return say(w.sent.length > 1 ? 409 : 201, w.sent.length > 1 ? { error: "already_paired" } : {}); }
      if (!w.allowed) return say(404, { error: "not_found" });
      const grant = `v1.grant-${++w.grants}.sig`, until = Math.floor(w.now / 1000) + 300;
      grantOf.set(grant, { clientKey: body.clientKey, until });
      return say(200, { name: HOST, boxPublicKey: w.publicKey, grant, expiresAt: until });
    }
    assert.equal(at.host, HOST);
    assert.ok(!/bearer/i.test(h.Authorization ?? ""), "a sign-in went to the box");
    w.sent.push(String(init.body ?? ""));
    return w.carrier(at.pathname, box(at, init));
  };
  const options = { service: "https://signin.example.invalid", boxId: "box-example-0001", token: () => "my-session", fetch: fetcher, now: () => w.now };
  return { w, options, way: (over = {}) => new RemoteBoxWay(c, { ...options, ...over }) };
}
const code = (want: string) => (e: unknown) => e instanceof RemoteError && e.code === want;

test("app and box make the same keys (numbers shared with box_grant_test.go)", () => {
  const app = new Uint8Array(32).fill(2), box = new Uint8Array(32).fill(1);
  const clientKey = toBase64(publicOf(app), true);
  assert.equal(clientKey, toBase64(c.x25519(app, new Uint8Array([9, ...new Array(31).fill(0)])), true));
  const k = remoteKeys(c, c.x25519(app, publicOf(box)), "box-example-0001", clientKey, "AAAAAAAAAAAAAAAAAAAAAA", "BBBBBBBBBBBBBBBBBBBBBB");
  assert.deepEqual([k.mac, k.seal, k.answer].map((x) => toBase64(x, true)), ["0plbiASrUm96hNj7svWsfce67VLUiCU95xkBdpBiWvg", "pb4kYkb6k9ZaVS0o3BoLT4KgWvL-o_k-h4_18SUu1Fs", "_yQf8dr0M__pfos3aKhyuQYvUbObUY0fB4PoWWFGd_Y"]);
});

test("a request reaches the box sealed and its answer comes back opened", async () => {
  const { w, way } = world();
  const a = way();
  const res = await a.request("/kvm/action?x=1", { method: "POST", body: '{"text":"şifre 123"}' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, said: "şifre" });
  assert.deepEqual(w.got, ['POST /kvm/action?x=1 {"text":"şifre 123"}']);
  assert.ok(!w.sent.some((s) => s.includes("123")), "typed text crossed the carrier in the clear");
  assert.ok(!w.urls.some((u) => /grant-\d|my-session/.test(u)), "a credential is in an address");
  assert.deepEqual(w.bearers, ["Bearer my-session"]);
  assert.equal((await a.request("/kvm/none")).status, 409, "the box's own status, not the carrier's");
  assert.equal(await a.frame(), `data:image/jpeg;base64,${toBase64(JPEG)}`);
  assert.deepEqual(new Uint8Array(await (await a.request("/capture/frame.jpg")).arrayBuffer()), JPEG);
  assert.equal(w.grants, 1);
  assert.equal(w.sessions.size, 1);
});

test("the grant is renewed before it ends, and the session goes on", async () => {
  const { w, way } = world();
  const a = way();
  await a.request("/kvm/status");
  w.now += 250_000;
  await a.request("/kvm/status");
  assert.equal(w.grants, 2);
  assert.equal(w.sessions.size, 1);
});

test("a lost session: reading connects again; a key press is checked first and never sent twice", async () => {
  const { w, way } = world();
  const a = way();
  await a.request("/kvm/status");
  w.sessions.clear();
  assert.equal((await a.request("/kvm/status")).status, 200);

  // Quiet for a while, session gone at the box: found out before the key press.
  w.sessions.clear(); w.got.length = 0; w.now += 120_000;
  assert.equal((await a.request("/kvm/action", { method: "POST", body: "a" })).status, 200);
  assert.deepEqual(w.got, ["POST /kvm/action a"]);

  // A carrier that lets the key press through and then says "connect again".
  w.got.length = 0;
  w.carrier = (path, res) => (path === "/kvm/action" ? new Response('{"ok":false,"code":"BOX_GRANT_OPEN_AGAIN"}', { status: 401 }) : res);
  await assert.rejects(a.request("/kvm/action", { method: "POST", body: "b" }), code("BOX_AWAY"));
  assert.deepEqual(w.got, ["POST /kvm/action b"], "typed twice");
});

test("a carrier cannot change, repeat or invent an answer", async () => {
  const { w, way } = world();
  const a = way();
  let kept = "";
  w.carrier = async (path, res) => { if (path !== "/kvm/status") return res; kept = await res.text(); return new Response(kept); };
  await a.request("/kvm/status");
  const old = kept;
  for (const [name, body] of Object.entries({
    "an older answer": old,
    "a changed answer": "changed",
    "its own answer": '{"ok":true}',
  })) {
    w.carrier = async (path, res) => (path !== "/kvm/status" ? res : new Response(body !== "changed" ? body : (await res.text()).replace(/.{4}$/, "AAAA")));
    await assert.rejects(a.request("/kvm/status"), code("BOX_AWAY"), name);
  }
});

test("nothing is sent to something that is not my box", async () => {
  const { w, way } = world();
  const known = w.publicKey;
  w.boxSecret = c.random(32); // answers at the name, but does not hold the box's key
  await assert.rejects(way().request("/kvm/action", { method: "POST", body: "secret" }), code("NOT_THE_BOX"));
  w.publicKey = toBase64(publicOf(w.boxSecret)); // and the service names that key as the box's
  await assert.rejects(way({ boxPublicKey: known }).request("/kvm/action", { method: "POST", body: "secret" }), code("NOT_THE_BOX"));
  assert.deepEqual(w.got, []);
});

test("why it does not work is said by name", async () => {
  const { w, way } = world();
  await assert.rejects(way({ token: () => null }).open(), code("SIGNED_OUT"));
  await assert.rejects(way({ fetch: async () => { throw new TypeError("no network"); } }).open(), code("OFFLINE"));
  const a = way();
  await a.request("/kvm/status");
  w.allowed = false; w.now += 290_000;
  await assert.rejects(a.request("/kvm/status"), code("NO_ACCESS"));
});

test("a box is added with its own word, at home", async () => {
  const { w, options } = world();
  const proof = { boxId: "box-example-0001", publicKey: w.publicKey, signKey: "k", proof: { time: 1, nonce: "n", signature: "s" } };
  const asked: string[] = [];
  const home = (reply: object, status = 200) => ({ frameUrl: () => "", request: async (p: string, i?: RequestInit) => (asked.push(`${i?.method} ${p}`), new Response(JSON.stringify(reply), { status })) });
  await addBoxRemote({ ...options, boxPublicKey: w.publicKey }, home(proof));
  assert.deepEqual(asked, ["POST /box/pair-proof"]);
  assert.deepEqual(JSON.parse(w.sent[0]), proof, "sent on unchanged");
  await assert.rejects(addBoxRemote(options, home(proof)), code("ALREADY_ADDED"));
  await assert.rejects(addBoxRemote(options, home({ ...proof, boxId: "box-example-0002" })), code("NOT_THE_BOX"));
  await assert.rejects(addBoxRemote(options, home({ ok: false, code: "BOX_REMOTE_OFF" }, 503)), code("NOT_ADDED"));
});
