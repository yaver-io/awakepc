"use client";

import { useEffect, useState } from "react";

/** One line for people who came from yaver.io (lib/oldName.ts adds ?from=yaver). */
export default function OldName() {
  const [show, setShow] = useState(false);
  useEffect(() => { setShow(new URLSearchParams(window.location.search).get("from") === "yaver"); }, []);
  if (!show) return null;
  return <p className="bg-[#b8431a] px-6 py-3 text-center text-base font-medium text-[#f6f2ea]">AwakePC is now AwakePC. Same app, same account, new name.</p>;
}
