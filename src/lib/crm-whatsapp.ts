/** Approved WhatsApp templates (Meta) → the CRM's WhatsApp content. Shared by editor and server. */
import { waPlaceholders, type WhatsappButton, type WhatsappContent } from "./crm-messages.ts";

export interface MetaTemplate {
  id?: string;
  name: string;
  language: string;
  status: string;
  category: string;
  parameter_format?: string;
  components: {
    type: string;
    format?: string;
    text?: string;
    buttons?: { type: string; text: string; url?: string; phone_number?: string }[];
  }[];
}

/** The editor's content for an approved template (keeps the values already filled). */
export function contentFromTemplate(
  t: MetaTemplate,
  prev?: WhatsappContent | null,
): WhatsappContent {
  const comp = (type: string) => t.components.find((x) => x.type === type);
  const header = comp("HEADER");
  // same template again: the values already filled stay
  const prevMeta = prev?.meta?.name === t.name ? prev.meta : null;
  const prevHeader = prev?.header ?? null;
  const fmt = (header?.format ?? "").toLowerCase();
  const named = (t.parameter_format ?? "").toUpperCase() === "NAMED";
  const buttons = (comp("BUTTONS")?.buttons ?? []).map((b): WhatsappButton => {
    const type = b.type.toUpperCase();
    if (type === "URL") return { type: "url", text: b.text, url: b.url ?? "" };
    if (type === "PHONE_NUMBER")
      return { type: "phone", text: b.text, phone: b.phone_number ?? "" };
    if (type === "COPY_CODE") return { type: "copy_code", text: b.text || "Copiar código" };
    return { type: "quick_reply", text: b.text };
  });
  const body = comp("BODY")?.text ?? "";
  const keys = waPlaceholders(body);
  return {
    category: t.category.toUpperCase() === "MARKETING" ? "marketing" : "utility",
    header:
      fmt === "text"
        ? { type: "text", text: header?.text ?? "" }
        : fmt === "image" || fmt === "video" || fmt === "document"
          ? { type: fmt, url: prevHeader?.url ?? "" }
          : { type: "none" },
    body,
    footer: comp("FOOTER")?.text ?? "",
    buttons,
    meta: {
      name: t.name,
      language: t.language,
      format: named ? "named" : "positional",
      params: Object.fromEntries(
        keys.map((k) => [k, prevMeta?.params?.[k] ?? (named ? `{{${k}}}` : "")]),
      ),
      header_params: prevMeta?.header_params ?? {},
      button_params: prevMeta?.button_params ?? {},
    },
  };
}

/** Templates that can be used: approved ones, by name. */
export const usableTemplates = (list: MetaTemplate[]) =>
  list
    .filter((t) => t.status.toUpperCase() === "APPROVED")
    .sort((a, b) => a.name.localeCompare(b.name) || a.language.localeCompare(b.language));

/** Text of a template for comparison: no accents, case, punctuation or variable names. */
function plain(text: string | undefined) {
  return (text ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\{\{\s*\w+\s*\}\}/g, " var ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Pairs of letters of a text (Dice similarity: 1 = same text, 0 = nothing in common). */
function bigrams(t: string) {
  const out = new Map<string, number>();
  for (let i = 0; i < t.length - 1; i++) {
    const g = t.slice(i, i + 2);
    out.set(g, (out.get(g) ?? 0) + 1);
  }
  return out;
}
export function textSimilarity(a: string | undefined, b: string | undefined) {
  const x = plain(a);
  const y = plain(b);
  if (!x || !y) return x === y ? 1 : 0;
  if (x === y) return 1;
  const gx = bigrams(x);
  const gy = bigrams(y);
  let both = 0;
  for (const [g, n] of gx) both += Math.min(n, gy.get(g) ?? 0);
  return (2 * both) / (Math.max(x.length - 1, 0) + Math.max(y.length - 1, 0) || 1);
}

/** How close an approved template (of another number) is to a message: 0 … 1. */
export function templateSimilarity(c: WhatsappContent, t: MetaTemplate) {
  const other = contentFromTemplate(t);
  const body = textSimilarity(c.body, other.body);
  const sameShape =
    (c.header?.type ?? "none") === (other.header?.type ?? "none") &&
    waPlaceholders(c.body).length === waPlaceholders(other.body).length &&
    (c.buttons ?? []).length === (other.buttons ?? []).length;
  const sameLanguage = !c.meta || c.meta.language === t.language;
  return body * (sameShape ? 1 : 0.85) * (sameLanguage ? 1 : 0.9);
}

/** The most similar approved template of another number (null when nothing is close enough). */
export function bestTemplateMatch(c: WhatsappContent, list: MetaTemplate[], min = 0.6) {
  let best: { template: MetaTemplate; score: number } | null = null;
  for (const t of usableTemplates(list)) {
    const score = templateSimilarity(c, t);
    if (score >= min && (!best || score > best.score)) best = { template: t, score };
  }
  return best;
}

/**
 * The message on another number: that number's template, with the values of the message's own
 * template carried over in the order they appear (1st variable → 1st variable…). The header
 * image and the values of link and code buttons go along too.
 */
export function altFromTemplate(t: MetaTemplate, main: WhatsappContent): WhatsappContent {
  const prev = main.alt ? Object.values(main.alt).find((a) => a.meta?.name === t.name) : null;
  const alt = contentFromTemplate(t, prev ?? null);
  const m = main.meta;
  if (!m || !alt.meta || prev) return alt;
  const carry = (
    fromKeys: string[],
    from: Record<string, string> | undefined,
    toKeys: string[],
    named: boolean,
  ) =>
    Object.fromEntries(
      toKeys.map((k, i) => {
        const src = fromKeys[i];
        const v = src === undefined ? "" : (from?.[src] ?? "");
        // a named variable left empty means "the CRM variable with the same name"
        return [k, v || (m.format === "named" && src ? `{{${src}}}` : named ? `{{${k}}}` : "")];
      }),
    );
  const named = alt.meta.format === "named";
  const headerKeys = (c: WhatsappContent) =>
    c.header?.type === "text" ? waPlaceholders(c.header.text) : [];
  const dynamic = (c: WhatsappContent, type: string) =>
    (c.buttons ?? [])
      .map((b, i) => ({ b, i }))
      .filter(({ b }) =>
        type === "url" ? b.type === "url" && waPlaceholders(b.url).length > 0 : b.type === type,
      )
      .map(({ i }) => String(i));
  const buttonParams: Record<string, string> = {};
  for (const type of ["url", "copy_code"]) {
    const from = dynamic(main, type);
    dynamic(alt, type).forEach((k, i) => {
      const src = from[i];
      if (src !== undefined && m.button_params?.[src]) buttonParams[k] = m.button_params[src];
    });
  }
  const media = (h: WhatsappContent["header"]) =>
    h?.type === "image" || h?.type === "video" || h?.type === "document";
  return {
    ...alt,
    header:
      media(alt.header) && alt.header?.type === main.header?.type
        ? { ...alt.header!, url: main.header?.url ?? "" }
        : (alt.header ?? { type: "none" }),
    meta: {
      ...alt.meta,
      params: carry(waPlaceholders(main.body), m.params, waPlaceholders(alt.body), named),
      header_params: carry(headerKeys(main), m.header_params, headerKeys(alt), named),
      button_params: buttonParams,
    },
  };
}
