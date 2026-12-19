import { createFileRoute } from "@tanstack/react-router";

/**
 * Imports the B4you webhooks already stored by the legacy analytics project
 * (public.events.metadata.raw_payload) into the CRM, one page per call.
 * Idempotent: re-importing the same payload is a no-op. Runs as history
 * (backfill): the facts never start flows or automations, so no customer gets
 * a message, and each event keeps the time it originally arrived.
 */
const PAGE = 200;
/** stop well before the platform's request limit; the next call resumes from next_offset */
const TIME_BUDGET_MS = 20_000;

export const Route = createFileRoute("/api/crm/admin/import-legacy")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { getSession, json } = await import("@/server/crm/auth.server");
        const { crmRpc, legacyConfig, keyHeaders } = await import("@/server/crm/supabase.server");
        const { importBackfill } = await import("@/server/crm/backfill");
        try {
          const session = await getSession(request);
          if (!session) return json({ error: "unauthenticated" }, 401);
          if (session.role !== "admin")
            return json({ error: "forbidden" }, 403, session.setCookies);
          const { demoMode } = await import("@/server/crm/supabase.server");
          if (demoMode()) {
            return json(
              {
                error: "demo_mode",
                message:
                  "Modo demonstração (dados fictícios): configure o Supabase do CRM no .env para importar dados reais.",
              },
              400,
              session.setCookies,
            );
          }
          const legacy = legacyConfig();
          if (!legacy) {
            return json(
              {
                error: "legacy_not_configured",
                message:
                  "Configure VITE_SUPABASE_URL e VITE_SUPABASE_PUBLISHABLE_KEY (Supabase do analytics) nas variáveis do Cloudflare.",
              },
              400,
              session.setCookies,
            );
          }
          const { offset = 0 } = (await request.json().catch(() => ({}))) as { offset?: number };
          const url =
            `${legacy.url}/rest/v1/events?select=timestamp,metadata&metadata->>provider=eq.b4you` +
            `&order=timestamp.asc,id.asc&limit=${PAGE}&offset=${Math.max(0, Number(offset) || 0)}`;
          const res = await fetch(url, { headers: keyHeaders(legacy.key) });
          if (!res.ok) {
            return json(
              { error: "legacy_read_failed", message: `HTTP ${res.status}: ${await res.text()}` },
              502,
              session.setCookies,
            );
          }
          const rows = (await res.json()) as {
            timestamp?: string | null;
            metadata: { raw_payload?: unknown } | null;
          }[];
          const start = Math.max(0, Number(offset) || 0);
          const counts: Record<string, number> = {};
          const errors: { line: number; error: string }[] = [];
          const started = Date.now();
          let i = 0;
          for (; i < rows.length && Date.now() - started < TIME_BUDGET_MS; i++) {
            const payload = rows[i]!.metadata?.raw_payload;
            if (!payload || typeof payload !== "object") {
              counts["sem_payload"] = (counts["sem_payload"] ?? 0) + 1;
              continue;
            }
            const r = await importBackfill(
              crmRpc,
              "b4you",
              [{ payload, received_at: rows[i]!.timestamp ?? null }],
              start + i + 1,
            );
            for (const [k, v] of Object.entries(r.counts)) counts[k] = (counts[k] ?? 0) + v;
            errors.push(...r.errors);
          }
          return json(
            {
              read: i,
              counts,
              errors: errors.slice(0, 50),
              next_offset: start + i,
              done: i === rows.length && rows.length < PAGE,
            },
            200,
            session.setCookies,
          );
        } catch (e) {
          return json({ error: "server_error", message: (e as Error).message }, 500);
        }
      },
    },
  },
});
