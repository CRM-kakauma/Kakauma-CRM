/** WhatsApp official API through Coexy (meta-proxy): URL, token, idempotency, errors, webhook formats. */
/* eslint-disable @typescript-eslint/no-explicit-any -- request bodies of the fake fetch */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  handleWhatsappWebhook,
  numbersFor,
  verifyMetaSignature,
  whatsappNumberDown,
  whatsappError,
  whatsappSend,
} from "../../src/server/crm/whatsapp.ts";

function fakeFetch(responses: { status: number; body: unknown }[] = []) {
  const calls: { url: string; headers: Record<string, string>; body: any }[] = [];
  const impl = (async (url: string, init: RequestInit = {}) => {
    calls.push({
      url,
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const r = responses.shift() ?? {
      status: 200,
      body: { messaging_product: "whatsapp", messages: [{ id: "wamid.CX1" }] },
    };
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  return { calls, impl };
}
const PROXY = "https://api.coexy.com.br/functions/v1/meta-proxy";
const rendered = {
  body: "Oi Ana",
  meta: { name: "pedido_aprovado", language: "pt_BR", params: [{ key: "1", value: "Ana" }] },
};

describe("WhatsApp pela Coexy", () => {
  test("envio vai ao meta-proxy, sem versão na URL, com o token do canal e chave de idempotência", async () => {
    const f = fakeFetch();
    const r = await whatsappSend(
      {
        token: "CHANNEL_TOKEN",
        phoneNumberId: "PN1",
        baseUrl: PROXY,
        coexy: true,
        fetchImpl: f.impl,
      },
      "5511977776666",
      rendered,
      "msg-123",
    );
    assert.equal(r.ok, true);
    assert.equal(r.id, "wamid.CX1");
    assert.equal(f.calls[0]!.url, `${PROXY}/PN1/messages`);
    assert.equal(f.calls[0]!.headers["authorization"], "Bearer CHANNEL_TOKEN");
    assert.equal(f.calls[0]!.body.idempotency_key, "crm-msg-123");
    assert.equal(f.calls[0]!.body.template.name, "pedido_aprovado");
    assert.equal(f.calls[0]!.body.biz_opaque_callback_data, "msg-123");
  });

  test("direto na Meta continua igual: com versão e sem idempotency_key", async () => {
    const f = fakeFetch();
    await whatsappSend(
      { token: "T", phoneNumberId: "PN1", fetchImpl: f.impl },
      "5511977776666",
      rendered,
      "m1",
    );
    assert.equal(f.calls[0]!.url, "https://graph.facebook.com/v23.0/PN1/messages");
    assert.equal(f.calls[0]!.body.idempotency_key, undefined);
  });

  test("erros da Coexy em português; os passageiros são tentados de novo", () => {
    const expired = whatsappError(401, { error: "Channel token expired", code: "token_expired" });
    assert.match(expired.error, /vencido/);
    assert.equal(expired.permanent, true);
    const rate = whatsappError(429, { error: "Rate limit exceeded" });
    assert.match(rate.error, /100 envios por minuto/);
    assert.equal(rate.permanent, false);
    const off = whatsappError(403, { error: "Channel is not active" });
    assert.match(off.error, /desconectado/);
    assert.equal(off.permanent, false);
    const blocked = whatsappError(402, { error: "subscription_blocked" });
    assert.match(blocked.error, /Assinatura da Coexy/);
    // Meta's own errors come through the proxy unchanged
    const meta = whatsappError(400, { error: { code: 131047, message: "Re-engagement" } });
    assert.match(meta.error, /janela de 24h/);
    assert.equal(meta.permanent, true);
  });

  test("webhook: formato meta e formato coexy; eventos próprios da Coexy são ignorados", async () => {
    const seen: [string, unknown][] = [];
    const rpc = async (fn: string, args: Record<string, unknown>) => {
      seen.push([String(args["p_kind"]), args["p_payload"]]);
      return { data: { message_matched: fn === "crm_whatsapp_event" }, error: null };
    };
    const value = {
      messaging_product: "whatsapp",
      metadata: { phone_number_id: "PN1" },
      statuses: [{ id: "wamid.CX1", status: "delivered" }],
      messages: [{ from: "5511977776666", id: "wamid.in", type: "text", text: { body: "PARAR" } }],
    };
    const meta = await handleWhatsappWebhook(rpc, {
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            { field: "messages", value },
            {
              field: "channel_status_update",
              value: { event: "channel_status_update", status: "active" },
            },
          ],
        },
      ],
    });
    assert.equal(meta.results.length, 2);
    const coexy = await handleWhatsappWebhook(rpc, value);
    assert.equal(coexy.results.length, 2);
    assert.deepEqual(
      seen.map(([k]) => k),
      ["status", "reply", "status", "reply"],
    );
    // a Coexy event in the "coexy" format (no messages/statuses) does nothing
    assert.equal(
      (await handleWhatsappWebhook(rpc, { event: "channel_health_update" })).results.length,
      0,
    );
  });

  test("assinatura da Coexy (hmac_secret) é a mesma conta da Meta", async () => {
    const raw = JSON.stringify({ entry: [] });
    const sig = "sha256=" + createHmac("sha256", "coexy-secret").update(raw).digest("hex");
    assert.equal(await verifyMetaSignature("coexy-secret", sig, raw), true);
    assert.equal(await verifyMetaSignature("outro", sig, raw), false);
  });

  test("dois números: cada cliente sempre no mesmo, os clientes divididos entre eles", () => {
    const pool = ["PN1", "PN2"];
    const first = new Map<string, number>();
    for (let i = 0; i < 200; i++) {
      const id = `0000-cliente-${i}`;
      const order = numbersFor(pool, id);
      assert.deepEqual([...order].sort(), pool); // both, the other one as the backup
      assert.deepEqual(numbersFor(pool, id), order); // always the same for this customer
      first.set(order[0]!, (first.get(order[0]!) ?? 0) + 1);
    }
    assert.ok(first.get("PN1")! > 60 && first.get("PN2")! > 60, JSON.stringify([...first]));
    assert.deepEqual(numbersFor(["PN1"], "x"), ["PN1"]);
  });

  test("só passa para o outro número quando o problema é do número", () => {
    const r = (httpStatus: number | null, body: unknown, error?: string) => ({
      ok: false,
      permanent: false,
      httpStatus,
      body,
      ...(error ? { error } : {}),
    });
    // the number / account cannot send: try the other one
    assert.equal(whatsappNumberDown(r(404, { error: { code: 132001 } })), true); // template missing
    assert.equal(whatsappNumberDown(r(400, { error: { code: 131042 } })), true); // payment
    assert.equal(whatsappNumberDown(r(429, {})), true);
    assert.equal(whatsappNumberDown(r(null, null, "fetch failed")), true);
    assert.equal(
      whatsappNumberDown(r(400, { error: "x" }, "Número desconectado na Coexy: reconecte")),
      true,
    );
    // the customer's own problem: the other number would fail the same way
    assert.equal(whatsappNumberDown(r(400, { error: { code: 131026 } })), false);
    assert.equal(whatsappNumberDown(r(400, { error: { code: 131047 } })), false);
    assert.equal(whatsappNumberDown(r(400, { error: { code: 131050 } })), false);
  });

  test("com WHATSAPP_PROVIDER=coexy os fluxos saem pela Coexy, não pela Evolution", async () => {
    const keep = { ...process.env };
    Object.assign(process.env, {
      WHATSAPP_PROVIDER: "coexy",
      WHATSAPP_TOKEN: "CHANNEL_TOKEN",
      WHATSAPP_PHONE_NUMBER_ID: "PN1",
      EVOLUTION_API_URL: "https://evo.example.com",
      EVOLUTION_API_KEY: "k",
      EVOLUTION_INSTANCE: "kakauma",
    });
    delete process.env["WHATSAPP_BASE_URL"];
    try {
      const { evolutionConfig, whatsappConfig } =
        await import("../../src/server/crm/pipeline.server.ts");
      assert.equal(evolutionConfig(), undefined);
      const wa = whatsappConfig()!;
      assert.equal(wa.baseUrl, PROXY);
      assert.equal(wa.coexy, true);
      assert.deepEqual(wa.extra, []);
      // another number (another Coexy channel / Meta account) shares the sends
      Object.assign(process.env, {
        WHATSAPP_TOKEN_2: "TOKEN_2",
        WHATSAPP_PHONE_NUMBER_ID_2: "PN2",
        WHATSAPP_WABA_ID_2: "WABA2",
      });
      assert.deepEqual(whatsappConfig()!.extra, [
        { token: "TOKEN_2", phoneNumberId: "PN2", wabaId: "WABA2" },
      ]);
      process.env["WHATSAPP_PROVIDER"] = "";
      assert.equal(evolutionConfig()?.instance, "kakauma"); // without the switch: Evolution as before
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k];
      Object.assign(process.env, keep);
    }
  });
});
