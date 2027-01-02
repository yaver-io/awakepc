import qrcode from "qrcode-generator";

/** The QR code as one SVG path, and the side length of its field with the white edge. */
export function qrPath(text: string): { side: number; d: string } {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const edge = 4; // scanners need this much white around it
  let d = "";
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.isDark(y, x)) d += `M${x + edge} ${y + edge}h1v1h-1z`;
  return { side: n + 2 * edge, d };
}
