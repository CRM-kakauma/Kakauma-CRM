import { createFileRoute } from "@tanstack/react-router";

/**
 * GET: the WhatsApp templates of the Meta account (approved and not), for the message editor.
 * ?number=2 (3…): the templates of another official number (WHATSAPP_WABA_ID_2…).
 */
export const Route = createFileRoute("/api/crm/whatsapp/templates")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { atLeast, getSession, json } = await import("@/server/crm/auth.server");
        const { whatsappConfig, whatsappNumbers } = await import("@/server/crm/pipeline.server");
        const { whatsappTemplates } = await import("@/server/crm/whatsapp");
        const session = await getSession(request);
        if (!session) return json({ error: "unauthenticated" }, 401);
        if (!atLeast(session.role, "operator"))
          return json({ error: "forbidden" }, 403, session.setCookies);
        const number = new URL(request.url).searchParams.get("number") ?? "1";
        const cfg = number === "1" ? whatsappConfig() : whatsappNumbers()?.[number];
        if (number !== "1" && cfg && !cfg.wabaId)
          return json(
            {
              error: "not_configured",
              message: `Coloque WHATSAPP_WABA_ID_${number} no Cloudflare para listar os modelos do número ${number}.`,
            },
            400,
            session.setCookies,
          );
        if (!cfg)
          return json(
            {
              error: "not_configured",
              message:
                number === "1"
                  ? "Configure WHATSAPP_TOKEN e WHATSAPP_PHONE_NUMBER_ID no Cloudflare."
                  : `Configure WHATSAPP_TOKEN_${number} e WHATSAPP_PHONE_NUMBER_ID_${number} no Cloudflare.`,
            },
            400,
            session.setCookies,
          );
        try {
          return json({ templates: await whatsappTemplates(cfg) }, 200, session.setCookies);
        } catch (e) {
          return json(
            { error: "meta_error", message: (e as Error).message },
            502,
            session.setCookies,
          );
        }
      },
    },
  },
});
