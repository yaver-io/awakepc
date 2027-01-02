import { phoneApproveUrl, userCodeOf } from "@/lib/phoneSignIn";
import { qrPath } from "@/lib/qrPath";

/** The QR code of one waiting sign-in as a picture, for apps that cannot draw it (Xbox). */
export function GET(request: Request): Response {
  const code = userCodeOf(new URL(request.url).searchParams.get("code"));
  if (!code) return new Response("No such code", { status: 400 });
  const { side, d } = qrPath(phoneApproveUrl(code));
  return new Response(
    `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="480" viewBox="0 0 ${side} ${side}"><rect width="${side}" height="${side}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`,
    { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "private, max-age=900" } },
  );
}
