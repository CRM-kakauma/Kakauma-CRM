/** WhatsApp (API oficial): past the daily limit the message waits in the queue, it is never lost. */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import postgres from "postgres";
import { ingestWebhook, type Rpc } from "../../src/server/crm/pipeline.ts";
import { runFlows } from "../../src/server/crm/messages.ts";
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

function evolution() {
  const sent: string[] = [];
  const impl = (async (_url: string, init: RequestInit = {}) => {
    sent.push(String(JSON.parse(String(init.body)).number));
    return new Response(JSON.stringify({ key: { id: `EVO${sent.length}` } }), { status: 201 });
  }) as unknown as typeof fetch;
  return {
    sent,
    opts: {
      evolution: {
        baseUrl: "https://evo.example.com",
        apiKey: "K",
        instance: "kakauma",
        fetchImpl: impl,
        live: true,
      },
    },
  };
}

let n = 0;
const abandon = async (who: string, phone: string) => {
  n++;
  const now = new Date(Date.now() - n * 1000).toISOString();
  const r = await ingestWebhook(
    rpc,
    "b4you",
    JSON.stringify(
      b4("abandoned-cart", {
        customer: {
          id: `cus_${who}`,
          full_name: who,
          email: `${who}@example.com`,
          whatsapp: phone,
        },
        offer: { id: "off_1", name: "off_1", quantity: 1, original_price: 100 },
        created_at: now,
        updated_at: now,
      }),
    ),
  );
  assert.ok(r.status < 300, JSON.stringify(r.body));
};
const message = async (who: string) =>
  (
    await sql!`select m.status, m.scheduled_for from crm.messages m join crm.customers c using (customer_id)
                where c.external_customer_id = ${"cus_" + who} order by m.created_at`
  )[0]!;

describe("WhatsApp daily limit", { skip: !sql && "CRM_TEST_DATABASE_URL not set" }, () => {
  before(async () => {
    await resetCrm(sql!);
    await sql!`delete from crm.flow_versions where flow_id in (select flow_id from crm.flows where key like 'wl_%')`;
    await sql!`delete from crm.flows where key like 'wl_%'`;
    await sql!`update crm.flows set status = 'ARCHIVED' where status = 'ACTIVE'`;
    await sql!`update crm.automations set active = false`;
    await sql!`update crm.settings set value = '{"start_hour":0,"end_hour":24}' where key = 'send_window'`;
    await call("crm_upsert_template", {
      p_key: "wl_cart",
      p_name: "Carrinho WA",
      p_channel: "whatsapp",
      p_purpose: "marketing",
      p_content: {
        category: "marketing",
        header: { type: "none" },
        body: "Oi {{first_name}}, esqueceu algo?",
        footer: "",
        buttons: [],
      },
    });
    await call("crm_save_flow", {
      p_key: "wl_flow",
      p_name: "Carrinho abandonado",
      p_trigger_fact: "CHECKOUT_ABANDONED",
      p_graph: {
        nodes: [
          { id: "start", type: "trigger", config: {} },
          { id: "m", type: "send", config: { template_key: "wl_cart" } },
        ],
        edges: [{ source: "start", target: "m", handle: "next" }],
      },
    });
    assert.equal(await call("crm_publish_flow", { p_key: "wl_flow" }), 1);
  });
  after(async () => {
    await sql!`update crm.flows set status = 'ARCHIVED' where key like 'wl_%'`;
    await sql!`update crm.automations set active = true`;
    await sql!`update crm.settings set value = '{"start_hour":8,"end_hour":21}' where key = 'send_window'`;
    await sql!`update crm.settings set value = '250' where key = 'whatsapp_daily_limit'`;
    await sql?.end();
  });

  test("the setting exists with 250 and is editable", async () => {
    const [s] = await sql!`select value from crm.settings where key = 'whatsapp_daily_limit'`;
    assert.equal(Number(s!["value"]), 250);
    await call("crm_update_setting", { p_key: "whatsapp_daily_limit", p_value: 2 });
  });

  test("past the limit the message waits for the 24 h window, then goes out", async () => {
    const evo = evolution();
    await abandon("Ana", "(11) 91111-1111");
    await abandon("Bia", "(11) 92222-2222");
    await abandon("Caio", "(11) 93333-3333");
    await runFlows(rpc, evo.opts);
    assert.equal(evo.sent.length, 2, "only 2 people today");
    const waiting = await message("Caio");
    assert.equal(waiting["status"], "QUEUED", "not failed, not skipped");
    const hours = (new Date(waiting["scheduled_for"]).getTime() - Date.now()) / 3_600_000;
    assert.ok(hours > 23 && hours < 24.5, `waits for the window to free a place (${hours}h)`);

    // running again changes nothing while the window is full
    await sql!`update crm.messages set scheduled_for = now() where status = 'QUEUED'`;
    await runFlows(rpc, evo.opts);
    assert.equal(evo.sent.length, 2);
    assert.equal((await message("Caio"))["status"], "QUEUED");

    // a day later the place is free
    await sql!`update crm.messages set executed_at = executed_at - interval '25 hours' where status = 'SENT'`;
    await sql!`update crm.messages set scheduled_for = now() where status = 'QUEUED'`;
    await runFlows(rpc, evo.opts);
    assert.equal(evo.sent.length, 3);
    assert.equal((await message("Caio"))["status"], "SENT");
  });

  test("0 turns the limit off", async () => {
    await call("crm_update_setting", { p_key: "whatsapp_daily_limit", p_value: 0 });
    const evo = evolution();
    await abandon("Duda", "(11) 94444-4444");
    await abandon("Edu", "(11) 95555-5555");
    await abandon("Fabi", "(11) 96666-6666");
    await runFlows(rpc, evo.opts);
    assert.equal(evo.sent.length, 3);
  });
});
