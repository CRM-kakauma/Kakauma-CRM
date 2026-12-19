/** The same message on another official number: its own approved template, chosen by the text. */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { renderMessage, type WhatsappContent } from "../../src/lib/crm-messages.ts";
import {
  altFromTemplate,
  bestTemplateMatch,
  contentFromTemplate,
  type MetaTemplate,
} from "../../src/lib/crm-whatsapp.ts";
import { mapRenderedLinks } from "../../src/lib/crm-utm.ts";
import { whatsappPayload } from "../../src/server/crm/whatsapp.ts";

const tpl = (name: string, body: string, extra: Partial<MetaTemplate> = {}): MetaTemplate => ({
  name,
  language: "pt_BR",
  status: "APPROVED",
  category: "MARKETING",
  components: [
    { type: "BODY", text: body },
    {
      type: "BUTTONS",
      buttons: [{ type: "URL", text: "Finalizar", url: "https://kakauma.com.br/{{1}}" }],
    },
  ],
  ...extra,
});

const main = (): WhatsappContent => {
  const c = contentFromTemplate(
    tpl("carrinho_v3", "Oi {{1}}, seu {{2}} ficou no carrinho. Finalize agora!"),
  );
  c.meta!.params = { "1": "{{first_name}}", "2": "{{product_name}}" };
  c.meta!.button_params = { "0": "checkout/{{order_number}}" };
  return c;
};

const number2 = [
  tpl("promo_natal", "Feliz Natal! Aproveite {{1}}% de desconto em toda a loja."),
  tpl("carrinho_k2", "Olá {{1}}, seu {{2}} ficou no carrinho. Finalize agora mesmo!"),
  tpl("rascunho", "Oi {{1}}, seu {{2}} ficou no carrinho.", { status: "PENDING" }),
];

describe("WhatsApp on another number", () => {
  test("the most similar approved template is suggested", () => {
    const m = bestTemplateMatch(main(), number2);
    assert.equal(m?.template.name, "carrinho_k2");
    assert.ok(m!.score > 0.8, String(m!.score));
    assert.equal(bestTemplateMatch(main(), [number2[0]!]), null, "nothing close: no suggestion");
  });

  test("variables and button values go along, in order", () => {
    const a = altFromTemplate(number2[1]!, main());
    assert.equal(a.meta!.name, "carrinho_k2");
    assert.deepEqual(a.meta!.params, { "1": "{{first_name}}", "2": "{{product_name}}" });
    assert.deepEqual(a.meta!.button_params, { "0": "checkout/{{order_number}}" });
  });

  test("the send of number 2 uses its template; number 1 keeps its own", () => {
    const c = main();
    c.alt = { "2": altFromTemplate(number2[1]!, c) };
    const vars = { first_name: "Ana", product_name: "Sleep Drink", order_number: "B4-9" };
    const r = renderMessage("whatsapp", c, vars) as {
      meta: { name: string };
      alt: Record<string, unknown>;
    };
    assert.equal(r.meta.name, "carrinho_v3");
    const p1 = whatsappPayload("5511999", r) as { template: { name: string } };
    const p2 = whatsappPayload("5511999", r.alt["2"]) as {
      template: { name: string; components: { type: string; parameters: { text: string }[] }[] };
    };
    assert.equal(p1.template.name, "carrinho_v3");
    assert.equal(p2.template.name, "carrinho_k2");
    const body = p2.template.components.find((x) => x.type === "body")!;
    assert.deepEqual(
      body.parameters.map((x) => x.text),
      ["Ana", "Sleep Drink"],
    );
  });

  test("links of number 2's template also get tracked", () => {
    const c = main();
    c.alt = { "2": altFromTemplate(number2[1]!, c) };
    const r = renderMessage("whatsapp", c, { order_number: "B4-9" });
    const seen: string[] = [];
    mapRenderedLinks("whatsapp", r, (u) => (seen.push(u), u));
    assert.equal(seen.filter((u) => u.includes("checkout/B4-9")).length, 2, "both numbers");
  });
});
