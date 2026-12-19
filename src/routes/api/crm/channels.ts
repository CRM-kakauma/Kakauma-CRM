import { createFileRoute } from "@tanstack/react-router";

/**
 * GET: which sending channels are connected (no secrets), plus the Pushfy balance and the
 * WhatsApp number (which also checks the Meta token).
 * POST: full opt-out sync from Pushfy (admin).
 */
export const Route = createFileRoute("/api/crm/channels")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { getSession, json } = await import("@/server/crm/auth.server");
        const { env } = await import("@/server/crm/supabase.server");
        const {
          evolutionConfig,
          linkTracking,
          pushfyConfig,
          resendConfig,
          whatsappConfig,
          whatsappNumbers,
        } = await import("@/server/crm/pipeline.server");
        const { evolutionStatus } = await import("@/server/crm/evolution");
        const { whatsappNumber } = await import("@/server/crm/whatsapp");
        const { pushfyBalance } = await import("@/server/crm/pushfy");
        const session = await getSession(request);
        if (!session) return json({ error: "unauthenticated" }, 401);
        if (session.role === "x1") return json({ error: "forbidden" }, 403, session.setCookies);
        const cfg = pushfyConfig();
        let balance: unknown = null;
        let balanceError: string | null = null;
        if (cfg) {
          try {
            const b = await pushfyBalance(cfg);
            if (b.ok) balance = b.body;
            else
              balanceError =
                b.status === 401 ? "Token da Pushfy inválido" : `Pushfy respondeu ${b.status}`;
          } catch (e) {
            balanceError = (e as Error).message;
          }
        }
        const evo = evolutionConfig();
        let evoStatus: Awaited<ReturnType<typeof evolutionStatus>> | null = null;
        if (evo) {
          try {
            evoStatus = await evolutionStatus(evo);
          } catch (e) {
            evoStatus = { ok: false, error: (e as Error).message };
          }
        }
        const wa = evo ? undefined : whatsappConfig();
        let waNumber: Record<string, unknown> | null = null;
        let waError: string | null = null;
        if (wa) {
          try {
            const n = await whatsappNumber(wa);
            if (n.ok) waNumber = n.number;
            else waError = n.error;
          } catch (e) {
            waError = (e as Error).message;
          }
        }
        // the other official numbers (Coexy channels) that share the flows
        const extra = await Promise.all(
          Object.entries((!evo && whatsappNumbers()) || {})
            .filter(([k]) => k !== "1")
            .map(async ([key, c]) => {
              try {
                const n = await whatsappNumber(c);
                return {
                  key,
                  templates: !!c.wabaId,
                  display: n.ok ? (n.number["display_phone_number"] ?? null) : null,
                  name: n.ok ? (n.number["verified_name"] ?? null) : null,
                  quality: n.ok ? (n.number["quality_rating"] ?? null) : null,
                  error: n.ok ? null : n.error,
                };
              } catch (e) {
                return { key, templates: !!c.wabaId, error: (e as Error).message };
              }
            }),
        );
        return json(
          {
            whatsapp: evo
              ? {
                  configured: true,
                  provider: "evolution",
                  live: evo.live,
                  instance: evo.instance,
                  webhook: !!env("EVOLUTION_WEBHOOK_TOKEN"),
                  state: evoStatus?.ok ? evoStatus.state : null,
                  number: evoStatus?.ok
                    ? { display: evoStatus.number, name: evoStatus.name }
                    : null,
                  error: evoStatus && !evoStatus.ok ? evoStatus.error : null,
                }
              : wa
                ? {
                    provider: "meta",
                    // the official API through Coexy's proxy
                    via: wa.coexy ? "coexy" : "meta",
                    configured: true,
                    live: wa.live,
                    templates: !!wa.wabaId,
                    webhook: wa.coexy
                      ? !!env("COEXY_HMAC_SECRET")
                      : !!env("WHATSAPP_APP_SECRET") && !!env("WHATSAPP_VERIFY_TOKEN"),
                    number: waNumber
                      ? {
                          display: waNumber["display_phone_number"] ?? null,
                          name: waNumber["verified_name"] ?? null,
                          quality: waNumber["quality_rating"] ?? null,
                          tier: waNumber["messaging_limit_tier"] ?? null,
                        }
                      : null,
                    error: waError,
                    others: extra,
                  }
                : { configured: false },
            pushfy: cfg
              ? {
                  configured: true,
                  live: cfg.live,
                  sms_from: cfg.smsFrom ?? null,
                  balance,
                  balance_error: balanceError,
                }
              : { configured: false },
            email: (() => {
              const r = resendConfig();
              return r
                ? { configured: true, provider: "resend", live: r.live, from: r.from }
                : { configured: false };
            })(),
            webhook: { configured: !!env("CRM_AUTOMATION_WEBHOOK_URL") },
            link_tracking: linkTracking() ?? null,
          },
          200,
          session.setCookies,
        );
      },
      POST: async ({ request }) => {
        const { getSession, json } = await import("@/server/crm/auth.server");
        const { syncPushfyOptouts } = await import("@/server/crm/pipeline.server");
        try {
          const session = await getSession(request);
          if (!session) return json({ error: "unauthenticated" }, 401);
          if (session.role !== "admin")
            return json({ error: "forbidden" }, 403, session.setCookies);
          const r = await syncPushfyOptouts(true);
          if (!r)
            return json(
              { error: "not_configured", message: "Configure PUSHFY_API_TOKEN." },
              400,
              session.setCookies,
            );
          return json({ ok: true, ...r }, 200, session.setCookies);
        } catch (e) {
          return json({ error: "server_error", message: (e as Error).message }, 500);
        }
      },
    },
  },
});
