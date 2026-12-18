import { createFileRoute } from "@tanstack/react-router";

/**
 * Link previews and scanners: WhatsApp / Facebook / Telegram / Slack… fetch the link to
 * show a card, and e-mail security filters open every link of a message. They are
 * redirected like anyone else but are not clicks.
 */
const BOT =
  /bot\b|bot\/|crawl|spider|slurp|preview|facebookexternalhit|facebot|^whatsapp\/|slack-|skypeuripreview|embedly|vkshare|microsoft office|ms-office|proofpoint|mimecast|barracuda|headless|python-requests|curl\/|wget|go-http-client|okhttp|java\/|axios|node-fetch|^$/i;

export const isBotAgent = (ua: string | null) => BOT.test((ua ?? "").trim());

/** Anonymous id of who clicked (hash of IP + browser, never stored in clear). */
async function visitorId(request: Request): Promise<string | null> {
  const ip =
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-real-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "";
  const ua = request.headers.get("user-agent") ?? "";
  if (!ip && !ua) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${ip}|${ua}`));
  return Array.from(new Uint8Array(digest).slice(0, 16), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

/** Short link: /l/<code> → the store link it stands for (with its UTMs). Counts the click. */
export const Route = createFileRoute("/l/$code")({
  server: {
    handlers: {
      GET: async ({ params, request }) => {
        const home = "https://kakauma.com.br/";
        const code = String(params.code ?? "");
        if (!/^[A-Za-z0-9]{4,12}$/.test(code)) return Response.redirect(home, 302);
        try {
          const { crmRpc } = await import("@/server/crm/supabase.server");
          const r = await crmRpc("crm_open_short_link", {
            p_code: code,
            p_visitor: await visitorId(request).catch(() => null),
            p_bot: isBotAgent(request.headers.get("user-agent")),
          });
          const url = typeof r.data === "string" ? r.data : null;
          // only store links are ever stored; anything else goes to the home page
          const to =
            url && /^https:\/\/([a-z0-9-]+\.)*kakauma\.com\.br(\/|\?|#|$)/i.test(url) ? url : home;
          return new Response(null, {
            status: 302,
            headers: {
              location: to,
              "cache-control": "no-store",
              "referrer-policy": "no-referrer-when-downgrade",
            },
          });
        } catch {
          return Response.redirect(home, 302);
        }
      },
    },
  },
});
