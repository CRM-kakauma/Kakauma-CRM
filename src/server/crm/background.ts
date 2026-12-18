/**
 * Work that should not hold a webhook's answer. Providers give up after a few seconds
 * (Coexy: 10 s) and a request they drop is cut short on Workers, in the middle of a send:
 * the message is left "interrupted". So the answer goes first and the work runs after it,
 * through Cloudflare's waitUntil (the request carries it; up to 30 s after the answer).
 * Where there is no waitUntil (dev, other hosts) the work is skipped: the cron, every
 * 5 minutes, does it anyway — never risked inside the answer again.
 */
let warned = false;

export function afterResponse(request: Request, label: string, work: () => Promise<unknown>) {
  const waitUntil = (request as Request & { waitUntil?: (p: Promise<unknown>) => void }).waitUntil;
  if (typeof waitUntil !== "function") {
    if (!warned) console.warn("[crm] background: no waitUntil here, the cron does the work");
    warned = true;
    return false;
  }
  waitUntil.call(
    request,
    work().catch((e) => console.error(`[crm] ${label}`, e)),
  );
  return true;
}
