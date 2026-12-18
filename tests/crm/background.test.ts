/** Webhooks answer first; the flows run after the answer (Cloudflare waitUntil). */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { afterResponse } from "../../src/server/crm/background.ts";

describe("trabalho depois da resposta", () => {
  test("com waitUntil: a resposta não espera o trabalho", async () => {
    const pending: Promise<unknown>[] = [];
    const req = Object.assign(new Request("https://crm.test/api/webhooks/whatsapp"), {
      waitUntil: (p: Promise<unknown>) => void pending.push(p),
    });
    let done = false;
    const ran = afterResponse(req, "teste", async () => {
      await new Promise((r) => setTimeout(r, 20));
      done = true;
    });
    assert.equal(ran, true);
    assert.equal(done, false); // the webhook can answer now
    await Promise.all(pending);
    assert.equal(done, true);
  });

  test("um erro no trabalho não derruba nada", async () => {
    const pending: Promise<unknown>[] = [];
    const req = Object.assign(new Request("https://crm.test/x"), {
      waitUntil: (p: Promise<unknown>) => void pending.push(p),
    });
    afterResponse(req, "teste", async () => {
      throw new Error("falhou");
    });
    await assert.doesNotReject(Promise.all(pending));
  });

  test("sem waitUntil: não roda na resposta (o processamento de 5 em 5 min faz)", () => {
    let ran = false;
    const r = afterResponse(new Request("https://crm.test/x"), "teste", async () => {
      ran = true;
    });
    assert.equal(r, false);
    assert.equal(ran, false);
  });
});
