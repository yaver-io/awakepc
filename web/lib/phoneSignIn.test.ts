import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { inDesktopApp, phoneAnswer, phoneApproveUrl, thisComputer, userCodeOf } from "./phoneSignIn.ts";

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ";

test("the phone is told which program and computer asks", () => {
  assert.equal(thisComputer(`${MAC}Chrome/143.0 Safari/537.36`), "Chrome on Mac");
  assert.equal(thisComputer(`${MAC}AwakePC/1.2 Chrome/143.0 Electron/39.1 Safari/537.36`), "AwakePC on Mac");
  assert.equal(thisComputer("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/143.0 Safari/537.36 Edg/143.0"), "Edge on Windows");
  assert.equal(thisComputer("Mozilla/5.0 (Linux; Android 15) Chrome/143.0"), "Chrome on Android");
  assert.equal(thisComputer(""), "A browser on a computer");
  assert.equal(inDesktopApp(MAC), false);
});

test("only a real sign-in signs in", () => {
  assert.deepEqual(phoneAnswer({ status: "authorized", token: "t" }, 10, 5), { kind: "signed-in", token: "t" });
  assert.deepEqual(phoneAnswer({ status: "authorized" }, 10, 5), { kind: "expired" });
  assert.deepEqual(phoneAnswer({ status: "expired" }, 10, 5), { kind: "expired" });
  assert.deepEqual(phoneAnswer({ status: "pending", token: "t" }, 10, 5), { kind: "waiting" });
  assert.deepEqual(phoneAnswer(null, 10, 5), { kind: "waiting" }, "no internet for a moment is not the end");
  assert.deepEqual(phoneAnswer(null, 10, 10), { kind: "expired" });
});

test("the picture has the address the phone app accepts", () => {
  assert.equal(phoneApproveUrl("ABCD-1234"), "https://awakepc.com/auth/device?code=ABCD-1234");
});

test("only a code of the server's own shape becomes a picture", () => {
  assert.equal(userCodeOf("ABCD-1234"), "ABCD-1234");
  for (const bad of ["abcd-1234", "ABCD1234", "ABCD-1234\"><script>", null, 5]) assert.equal(userCodeOf(bad), "");
});

test("the half that fetches the sign-in is never in the picture", () => {
  const page = readFileSync(new URL("../components/PhoneSignIn.tsx", import.meta.url), "utf8");
  assert.match(page, /qrPath\(phoneApproveUrl\(code\.userCode\)\)/);
  assert.doesNotMatch(page, /qrPath\([^)]*deviceCode/);
});
