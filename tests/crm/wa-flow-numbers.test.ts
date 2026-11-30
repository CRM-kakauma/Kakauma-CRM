/** More than one WhatsApp number sending the flows: who gets which number, and the fallback. */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import postgres from "postgres";
import { ingestWebhook, type Rpc } from "../../src/server/crm/pipeline.ts";
import { numberDown, runFlows } from "../../src/server/crm/messages.ts";
import { b4 } from "./fixtures.ts";
import { makeRpc, resetCrm, TEST_DB_URL } from "./db.ts";

const sql = TEST_DB_URL ? postgres(TEST_DB_URL, { max: 1, onnotice: () => {} }) : null;
const rpc: Rpc = sql
  ? makeRpc(sql)
  : async () => ({ data: null, error: { message: "no database" } });
const call = async (fn: string, args: Record<string, unknown> = {}) => {
  const { data, error } = await rpc(fn, args);
  assert.equal(error, null, error?.message);
  return data;
};
const pool = async (customer: string) =>
  (await call("crm_wa_flow_instances", { p_customer: customer, p_main: "kakauma" })) as string[];

function fakeFetch(responses: { status: number; body: unknown }[] = []) {
  const urls: string[] = [];
  const impl = (async (url: string) => {
    urls.push(url);
    const r = responses.shift() ?? {
      status: 201,
      body: { key: { remoteJid: "x@s.whatsapp.net", fromMe: true, id: `EVO${urls.length}` } },
    };
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  return { urls, impl };
}

describe(
  "números de WhatsApp dos fluxos",
  { skip: !sql && "CRM_TEST_DATABASE_URL not set" },
  () => {
    before(async () => {
      await resetCrm(sql!);
      await sql!`delete from crm.flow_versions where flow_id in (select flow_id from crm.flows where key like 'wf_%')`;
      await sql!`delete from crm.flows where key like 'wf_%'`;
      await sql!`delete from crm.wa_chats where instance in ('kakauma','num2','num3')`;
      await sql!`delete from crm.wa_instances where name in ('kakauma','num2','num3')`;
      await sql!`insert into crm.wa_instances (name, label) values ('kakauma','Kakauma'), ('num2','Número 2'), ('num3','Número 3')`;
    });
    after(async () => {
      await sql?.end();
    });

    test("só o número principal enquanto nenhum outro estiver marcado", async () => {
      const [c] = await sql!`select gen_random_uuid() as id`;
      assert.deepEqual(await pool(String(c!["id"])), ["kakauma"]);
    });

    test("marcado: os clientes se dividem, cada um sempre no mesmo número", async () => {
      await call("crm_wa_set_flows", { p_name: "num2", p_on: true });
      const ids = (
        await sql!`select gen_random_uuid()::text as id from generate_series(1, 60)`
      ).map((r) => String(r["id"]));
      const first = await Promise.all(ids.map(async (id) => (await pool(id))[0]));
      const kk = first.filter((x) => x === "kakauma").length;
      assert.ok(kk > 10 && kk < 50, `divisão: ${kk} de 60 no principal`);
      assert.ok(
        first.every((x) => x === "kakauma" || x === "num2"),
        "num3 não está marcado",
      );
      // same customer, same number; the other one comes next (fallback)
      for (const id of ids.slice(0, 5)) {
        const a = await pool(id);
        assert.deepEqual(await pool(id), a);
        assert.deepEqual([...a].sort(), ["kakauma", "num2"]);
      }
      await call("crm_wa_set_flows", { p_name: "num2", p_on: false });
      assert.deepEqual(await pool(ids[0]!), ["kakauma"]);
      await call("crm_wa_set_flows", { p_name: "num2", p_on: true });
    });

    test("quem já conversa com um número continua nele", async () => {
      const [c] =
        await sql!`insert into crm.customers (full_name) values ('wf conversa') returning customer_id`;
      const id = String(c!["customer_id"]);
      const before = (await pool(id))[0]!;
      const other = before === "kakauma" ? "num2" : "kakauma";
      await sql!`insert into crm.wa_chats (instance, remote_jid, customer_id, last_message_at)
               values (${other}, '5511900000000@s.whatsapp.net', ${id}, now())`;
      assert.equal((await pool(id))[0], other);
    });

    test("o envio sai pelo número do cliente; desconectado, sai pelo outro", async () => {
      await call("crm_upsert_template", {
        p_key: "wf_msg",
        p_name: "Compra WA",
        p_channel: "whatsapp",
        p_purpose: "transactional",
        p_content: {
          category: "utility",
          header: { type: "none" },
          body: "Oi {{first_name}}!",
          footer: "",
          buttons: [],
        },
      });
      await call("crm_save_flow", {
        p_key: "wf_flow",
        p_name: "Compra aprovada WF",
        p_trigger_fact: "PURCHASE_PAID",
        p_graph: {
          nodes: [
            { id: "start", type: "trigger", config: {} },
            { id: "m", type: "send", config: { template_key: "wf_msg" } },
          ],
          edges: [{ source: "start", target: "m", handle: "next" }],
        },
      });
      await call("crm_publish_flow", { p_key: "wf_flow" });
      const now = new Date().toISOString();
      await ingestWebhook(
        rpc,
        "b4you",
        JSON.stringify(
          b4("approved-payment", {
            customer: {
              id: "cus_wf",
              full_name: "Wanda F",
              email: "wf@example.com",
              whatsapp: "(11) 95555-4444",
            },
            sale_id: "WF-1",
            payment_method: "pix",
            created_at: now,
            updated_at: now,
            paid_at: now,
            charges: [{ id: "CWF", amount: 90 }],
          }),
        ),
      );
      const [c] = await sql!`select customer_id from crm.customers where email = 'wf@example.com'`;
      // Wanda talks with num2: her message goes by num2 — which is disconnected (404), so by kakauma
      await sql!`insert into crm.wa_chats (instance, remote_jid, customer_id, last_message_at)
               values ('num2', '5511955554444@s.whatsapp.net', ${c!["customer_id"]}, now())`;
      const f = fakeFetch([{ status: 404, body: { response: { message: ["num2 not found"] } } }]);
      await runFlows(rpc, {
        evolution: {
          baseUrl: "https://evo.test",
          apiKey: "K",
          instance: "kakauma",
          fetchImpl: f.impl,
          live: true,
        },
      });
      assert.equal(f.urls.length, 2);
      assert.match(f.urls[0]!, /\/message\/sendText\/num2$/);
      assert.match(f.urls[1]!, /\/message\/sendText\/kakauma$/);
      const [m] = await sql!`select status, result from crm.messages where template_key = 'wf_msg'`;
      assert.equal(m!["status"], "SENT");
      assert.equal((m!["result"] as { instance: string }).instance, "kakauma");
    });

    test("só troca de número quando o número caiu (não em erro do cliente)", () => {
      assert.equal(numberDown({ httpStatus: 404, error: "x" }), true);
      assert.equal(
        numberDown({
          httpStatus: 400,
          error: "WhatsApp desconectado na Evolution: leia o QR code de novo",
        }),
        true,
      );
      assert.equal(numberDown({ httpStatus: 400, error: "Número sem WhatsApp" }), false);
      assert.equal(numberDown({ httpStatus: null, error: "timeout" }), false);
    });
  },
);
