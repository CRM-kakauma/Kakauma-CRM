import * as core from "./pipeline.ts";
import { runAutomations as runAutomationsCore } from "./automation.ts";
import { runFlows as runFlowsCore, syncPushfyOptouts as syncOptoutsCore } from "./messages.ts";
import { crmRpc as rpc, env } from "./supabase.server.ts";
import { syncResendStatus as syncResendCore } from "./resend-sync.ts";

/** On/off switches (…_LIVE): "true", "True", " true ", "\"true\"", "1", "sim" all turn it on. */
export const isOn = (name: string) =>
  ["true", "1", "sim", "yes", "on"].includes(
    (env(name) ?? "")
      .trim()
      .replace(/^(['"])(.*)\1$/, "$2")
      .trim()
      .toLowerCase(),
  );

// Everything runs against the CRM's own Supabase project (CRM_SUPABASE_* in .env).
/**
 * Disparos due now (scheduled flows for a segment): everyone in the segment enters the flow.
 * Before the database update that creates them, nothing to do.
 */
export async function runBroadcasts(): Promise<unknown[]> {
  const r = await rpc("crm_run_due_broadcasts", {});
  if (r.error) {
    if (/crm_run_due_broadcasts/.test(r.error.message)) return [];
    throw new Error(r.error.message);
  }
  return (r.data ?? []) as unknown[];
}

export const ingestWebhook = (source: string, rawBody: string, opts: { backfill?: boolean } = {}) =>
  core.ingestWebhook(rpc, source, rawBody, opts);
export const processPending = (opts: { limit?: number; id?: string } = {}) =>
  core.processPending(rpc, opts);
export const backfillFromLegacy = (limit = 5000) => core.backfillFromLegacy(rpc, limit);
export const refreshCustomers = (limit = 500) => core.refreshCustomers(rpc, limit);
export const runAutomations = (limit = 100) =>
  runAutomationsCore(rpc, {
    limit,
    webhookUrl: env("CRM_AUTOMATION_WEBHOOK_URL"),
    webhookSecret: env("CRM_AUTOMATION_WEBHOOK_SECRET"),
  });
/** Pushfy (SMS / RCS) when PUSHFY_API_TOKEN is set; real sends only with PUSHFY_LIVE=true. */
export function pushfyConfig() {
  const token = env("PUSHFY_API_TOKEN");
  if (!token) return undefined;
  return {
    token,
    baseUrl: env("PUSHFY_BASE_URL"),
    smsFrom: env("PUSHFY_SMS_FROM"),
    // RCS Basic only with credits for it (PUSHFY_RCS_BASIC=true); otherwise all RCS as Single
    rcsBasic: isOn("PUSHFY_RCS_BASIC"),
    rcsDefaultUrl: env("PUSHFY_RCS_DEFAULT_URL"),
    live: isOn("PUSHFY_LIVE"),
  };
}
/**
 * Click tracking base. CRM_LINK_BASE (a domain of the brand, e.g. https://k.kakauma.com.br,
 * pointing to this project) turns it on for every channel; without it, the CRM's own address
 * (CRM_APP_URL, or the Vercel production URL) is used for SMS/RCS/WhatsApp only (an unknown
 * domain in e-mails hurts delivery).
 * CRM_LINK_TRACKING=false turns it off.
 */
export function linkTracking() {
  if (env("CRM_LINK_TRACKING") === "false") return undefined;
  const own = env("CRM_LINK_BASE")?.replace(/\/+$/, "");
  if (own) return { base: own, email: true };
  // the CRM's own address: CRM_APP_URL (any host, e.g. Cloudflare), or Vercel's production URL
  const app = env("CRM_APP_URL") ?? env("VERCEL_PROJECT_PRODUCTION_URL");
  return app
    ? { base: `https://${app.replace(/^https?:\/\//, "").replace(/\/+$/, "")}`, email: false }
    : undefined;
}

export function resendConfig() {
  const apiKey = env("RESEND_API_KEY");
  const from = env("EMAIL_FROM");
  if (!apiKey || !from) return undefined;
  return {
    apiKey,
    from,
    replyTo: env("EMAIL_REPLY_TO"),
    live: isOn("EMAIL_LIVE"),
  };
}
/** WHATSAPP_PROVIDER=coexy: the official API through Coexy sends the flows (not Evolution). */
export const whatsappViaCoexy = () => env("WHATSAPP_PROVIDER")?.trim().toLowerCase() === "coexy";
const COEXY_PROXY = "https://api.coexy.com.br/functions/v1/meta-proxy";

/**
 * WhatsApp Cloud API (Meta) when WHATSAPP_TOKEN + WHATSAPP_PHONE_NUMBER_ID are set; real sends
 * only with WHATSAPP_LIVE=true. WHATSAPP_WABA_ID lists the approved templates.
 * Through Coexy (WHATSAPP_PROVIDER=coexy): WHATSAPP_TOKEN is the channel's channel_token and
 * the calls go to Coexy's meta-proxy (same API as Meta's).
 */
export function whatsappConfig() {
  const coexy = whatsappViaCoexy();
  const token = env("WHATSAPP_TOKEN") ?? (coexy ? env("COEXY_CHANNEL_TOKEN") : undefined);
  const phoneNumberId = env("WHATSAPP_PHONE_NUMBER_ID");
  if (!token || !phoneNumberId) return undefined;
  return {
    token,
    phoneNumberId,
    wabaId: env("WHATSAPP_WABA_ID"),
    apiVersion: env("WHATSAPP_API_VERSION"),
    baseUrl: env("WHATSAPP_BASE_URL") ?? (coexy ? COEXY_PROXY : undefined),
    coexy,
    live: isOn("WHATSAPP_LIVE"),
  };
}
/**
 * More official numbers (other Coexy channels) sharing the flows, each with its own daily limit:
 * WHATSAPP_TOKEN_2 + WHATSAPP_PHONE_NUMBER_ID_2 (and _3 … _5; WHATSAPP_WABA_ID_n optional).
 * Number 1 is the one in whatsappConfig(). Undefined when there is only one.
 */
export function whatsappNumbers() {
  const main = whatsappConfig();
  if (!main) return undefined;
  const all: Record<string, NonNullable<ReturnType<typeof whatsappConfig>>> = { "1": main };
  for (let n = 2; n <= 5; n++) {
    const token = env(`WHATSAPP_TOKEN_${n}`);
    const phoneNumberId = env(`WHATSAPP_PHONE_NUMBER_ID_${n}`);
    if (token && phoneNumberId)
      all[String(n)] = { ...main, token, phoneNumberId, wabaId: env(`WHATSAPP_WABA_ID_${n}`) };
  }
  return Object.keys(all).length > 1 ? all : undefined;
}
/**
 * WhatsApp through Evolution API (unofficial) when EVOLUTION_API_URL + EVOLUTION_API_KEY +
 * EVOLUTION_INSTANCE are set — it takes the place of the official API. Real sends from flows
 * only with WHATSAPP_LIVE=true (tests go out before). EVOLUTION_DELAY_MS: "digitando…" before
 * each message.
 */
export function evolutionConfig() {
  // the official API through Coexy took its place in the flows (the X1 inbox has its own config)
  if (whatsappViaCoexy() && whatsappConfig()) return undefined;
  const baseUrl = env("EVOLUTION_API_URL");
  const apiKey = env("EVOLUTION_API_KEY");
  const instance = env("EVOLUTION_INSTANCE");
  if (!baseUrl || !apiKey || !instance) return undefined;
  const delay = Number(env("EVOLUTION_DELAY_MS") ?? "");
  return {
    baseUrl,
    apiKey,
    instance,
    delayMs: Number.isFinite(delay) && delay > 0 ? Math.min(delay, 10_000) : undefined,
    live: isOn("WHATSAPP_LIVE"),
  };
}
/**
 * Flow tick + sends. `budgetMs`: stop sending after that long (webhooks: their caller gives up
 * after a few seconds; what is left goes back to the queue for the cron).
 */
export const runFlows = (limit = 100, budgetMs?: number) =>
  runFlowsCore(rpc, {
    limit,
    deadline: budgetMs === undefined ? undefined : Date.now() + budgetMs,
    pushfy: pushfyConfig(),
    resend: resendConfig(),
    whatsapp: whatsappConfig(),
    whatsappNumbers: whatsappNumbers(),
    evolution: evolutionConfig(),
    links: linkTracking(),
    webhookUrl: env("CRM_AUTOMATION_WEBHOOK_URL"),
    webhookSecret: env("CRM_AUTOMATION_WEBHOOK_SECRET"),
  });
/** Opt-outs of today and yesterday (Brasília), or everything with full=true. */
export async function syncPushfyOptouts(full = false) {
  const cfg = pushfyConfig();
  if (!cfg) return null;
  if (full) return syncOptoutsCore(rpc, cfg);
  const day = (offset: number) =>
    new Date(Date.now() - offset * 86_400_000).toLocaleDateString("sv-SE", {
      timeZone: "America/Sao_Paulo",
    });
  const a = await syncOptoutsCore(rpc, cfg, day(0));
  const b = await syncOptoutsCore(rpc, cfg, day(1));
  return {
    received: a.received + b.received,
    customers: a.customers + b.customers,
    added: a.added + b.added,
  };
}

/** E-mail opens/clicks/deliveries the webhook did not bring, from the Resend API (a few per run). */
export const syncResendStatus = (limit = 20) => syncResendCore(rpc, resendConfig(), limit);
