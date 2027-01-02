"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CONVEX_URL } from "@/lib/constants";
import { ASK_EVERY_MS, inDesktopApp, phoneAnswer, phoneApproveUrl, thisComputer, userCodeOf, type PhoneCode } from "@/lib/phoneSignIn";
import { qrPath } from "@/lib/qrPath";

const NO_CODE = "The code did not load. Check your internet and try again.";

/**
 * "Sign in with your phone". In a browser the code is made when the button is
 * pressed, so visits by robots make none. In the AwakePC program it is there at once.
 */
export default function PhoneSignIn({ onSignedIn, buttonClass }: { onSignedIn: (token: string) => void; buttonClass: string }) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState<PhoneCode | null>(null);
  const [state, setState] = useState<"loading" | "waiting" | "expired" | "done" | "failed">("loading");
  const [text, setText] = useState("");
  const finish = useRef(onSignedIn);
  finish.current = onSignedIn;
  const asked = useRef(false);

  const begin = useCallback(async () => {
    setOpen(true);
    setState("loading");
    try {
      const res = await fetch(`${CONVEX_URL}/auth/device-code`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ machineName: thisComputer(navigator.userAgent), platform: "web", environment: "web" }),
      });
      if (res.status === 429) {
        setText("Too many codes were asked for from here. Wait a few minutes, or sign in another way.");
        setState("failed");
        return;
      }
      const body = res.ok ? await res.json() : null;
      if (!userCodeOf(body?.userCode) || typeof body?.deviceCode !== "string") throw new Error("no code");
      setCode(body as PhoneCode);
      setState("waiting");
    } catch {
      setText(NO_CODE);
      setState("failed");
    }
  }, []);

  useEffect(() => {
    if (asked.current || !inDesktopApp(navigator.userAgent)) return;
    asked.current = true;
    void begin();
  }, [begin]);

  useEffect(() => {
    if (!code || state !== "waiting") return;
    let over = false;
    let timer: ReturnType<typeof setTimeout>;
    const ask = async () => {
      if (!document.hidden || Date.now() >= code.expiresAt) {
        // No answer is not a no: the next question follows.
        const body = await fetch(`${CONVEX_URL}/auth/device-code/poll?device_code=${encodeURIComponent(code.deviceCode)}`, { cache: "no-store" })
          .then((res) => (res.ok ? res.json() : null)).catch(() => null);
        const answer = phoneAnswer(body, code.expiresAt, Date.now());
        // The server hands the sign-in out once, so it is used even if this page is closing.
        if (answer.kind === "signed-in") { setState("done"); finish.current(answer.token); return; }
        if (over) return;
        if (answer.kind === "expired") { setState("expired"); return; }
      }
      if (!over) timer = setTimeout(() => { void ask(); }, ASK_EVERY_MS);
    };
    timer = setTimeout(() => { void ask(); }, ASK_EVERY_MS);
    return () => { over = true; clearTimeout(timer); };
  }, [code, state]);

  if (!open) {
    return (
      <button type="button" onClick={() => { void begin(); }} className={buttonClass}>
        <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden>
          <path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h3v3h-3zM18 18h3v3h-3z" />
        </svg>
        Sign in with your phone
      </button>
    );
  }

  const qr = code && state === "waiting" ? qrPath(phoneApproveUrl(code.userCode)) : null;
  return (
    <div className="pb-3 text-center" role="group" aria-label="Sign in with your phone">
      <div className="mx-auto flex h-52 w-52 items-center justify-center rounded-2xl bg-white p-1 text-sm text-neutral-700">
        {qr ? (
          <svg viewBox={`0 0 ${qr.side} ${qr.side}`} className="h-full w-full" shapeRendering="crispEdges" role="img" aria-label="QR code for the AwakePC app">
            <path d={qr.d} fill="#000" />
          </svg>
        ) : state === "expired" || state === "failed" ? (
          <button type="button" onClick={() => { void begin(); }} className="h-full w-full px-5 font-semibold">
            {state === "expired" ? "This code is over. Show a new one" : "Try again"}
          </button>
        ) : state === "done" ? "Signing you in" : "Getting a code"}
      </div>
      <p className="mt-3 text-sm text-surface-300" aria-live="polite">
        {state === "failed" ? text : "Scan it with your phone's camera or with the AwakePC app, then approve there."}
      </p>
      {qr && code ? <p className="mt-1 font-mono text-sm text-surface-500">{code.userCode}</p> : null}
    </div>
  );
}
