/** WhatsApp (API oficial): past the daily limit the message waits in the queue, it is never lost. */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import postgres from "postgres";
import { ingestWebhook, type Rpc } from "../../src/server/crm/pipeline.ts";
import { runFlows } from "../../src/server/crm/messages.ts";
import { contentFromTemplate, altFromTemplate } from "../../src/lib/crm-whatsapp.ts";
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
const abandon = async (who: string, phone: string, offer = "off_1") => {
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
        offer: { id: offer, name: offer, quantity: 1, original_price: 100 },
        created_at: now,
        updated_at: now,
      }),
    ),
  );
  assert.ok(r.status < 300, JSON.stringify(r.body));
};
/** Official API (Coexy) double: which number (phone_number_id in the path) sent to whom. */
function official() {
  const sent: { from: string; to: string; template?: string }[] = [];
  const impl = (async (url: string, init: RequestInit = {}) => {
    const from = String(url).split("/").at(-2)!;
    const body = JSON.parse(String(init.body)) as { to: string; template?: { name: string } };
    sent.push({ from, to: String(body.to), template: body.template?.name });
    return new Response(JSON.stringify({ messages: [{ id: `wamid.${sent.length}` }] }), {
      status: 200,
    });
  }) as unknown as typeof fetch;
  const cfg = (id: string) => ({
    token: "T",
    phoneNumberId: id,
    baseUrl: "https://api.coexy.example/functions/v1/meta-proxy",
    coexy: true,
    live: true,
    fetchImpl: impl,
  });
  return {
    sent,
    opts: { whatsapp: cfg("PN1"), whatsappNumbers: { "1": cfg("PN1"), "2": cfg("PN2") } },
  };
}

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

  test("two numbers share the flow, each with its own limit", async () => {
    await sql!`update crm.messages set executed_at = executed_at - interval '25 hours' where status = 'SENT'`;
    await call("crm_update_setting", { p_key: "whatsapp_daily_limit", p_value: 2 });
    const wa = official();
    for (const [i, who] of ["Gabi", "Hugo", "Iara", "Joao", "Kika"].entries())
      await abandon(who, `(11) 97777-000${i}`);
    await runFlows(rpc, wa.opts);
    assert.equal(wa.sent.length, 4, "2 per number");
    assert.equal(wa.sent.filter((s) => s.from === "PN1").length, 2);
    assert.equal(wa.sent.filter((s) => s.from === "PN2").length, 2);
    assert.equal((await message("Kika"))["status"], "QUEUED", "both full: waits");
    const [r] = await sql!`select count(*)::int n from crm.messages
                            where status = 'SENT' and result ->> 'phone_number_id' is not null`;
    assert.equal(r!["n"], 4, "the number is recorded in the result");

    // a day later each person stays on the number they talk to
    const before = new Map(wa.sent.map((s) => [s.to, s.from]));
    await sql!`update crm.messages set executed_at = executed_at - interval '25 hours' where status = 'SENT'`;
    await sql!`delete from crm.messages where status = 'QUEUED'`;
    await call("crm_update_setting", { p_key: "whatsapp_daily_limit", p_value: 0 });
    // a second flow (each flow enrolls a person once)
    await sql!`update crm.flows set status = 'ARCHIVED' where key = 'wl_flow'`;
    await call("crm_save_flow", {
      p_key: "wl_flow2",
      p_name: "Carrinho abandonado 2",
      p_trigger_fact: "CHECKOUT_ABANDONED",
      p_graph: {
        nodes: [
          { id: "start", type: "trigger", config: {} },
          { id: "m", type: "send", config: { template_key: "wl_cart" } },
        ],
        edges: [{ source: "start", target: "m", handle: "next" }],
      },
    });
    assert.equal(await call("crm_publish_flow", { p_key: "wl_flow2" }), 1);
    wa.sent.length = 0;
    for (const [i, who] of ["Gabi", "Hugo", "Iara", "Joao"].entries())
      await abandon(who, `(11) 97777-000${i}`, "off_2");
    await runFlows(rpc, wa.opts);
    assert.equal(wa.sent.length, 4);
    for (const s of wa.sent) assert.equal(s.from, before.get(s.to), `${s.to} stays on its number`);

    // a message queued with a number chosen (a test of number 1) goes by that number
    const onTwo = wa.sent.find((s) => s.from === "PN2")!;
    await sql!`update crm.messages set executed_at = executed_at - interval '25 hours' where status = 'SENT'`;
    await sql!`insert into crm.messages (customer_id, flow_id, channel, template_id, template_key, status, scheduled_for, wa_sender)
      select customer_id, flow_id, channel, template_id, template_key, 'QUEUED', now(), '1'
        from crm.messages where channel = 'whatsapp' and status = 'SENT'
         and right(translate(recipient, '()- +', ''), 8) = right(${onTwo.to}, 8)
       order by executed_at desc limit 1`;
    wa.sent.length = 0;
    await runFlows(rpc, wa.opts);
    assert.deepEqual(
      wa.sent.map((s) => [s.from, s.to]),
      [["PN1", onTwo.to]],
    );
  });

  test("new people are split by each number's share (40% / 60%)", async () => {
    await sql!`update crm.messages set executed_at = executed_at - interval '25 hours' where status = 'SENT'`;
    await call("crm_update_setting", { p_key: "whatsapp_daily_limit", p_value: 0 });
    await sql!`update crm.flows set status = 'ARCHIVED' where key = 'wl_flow2'`;
    await call("crm_save_flow", {
      p_key: "wl_flow_share",
      p_name: "Carrinho divisão",
      p_trigger_fact: "CHECKOUT_ABANDONED",
      p_graph: {
        nodes: [
          { id: "start", type: "trigger", config: {} },
          { id: "m", type: "send", config: { template_key: "wl_cart" } },
        ],
        edges: [{ source: "start", target: "m", handle: "next" }],
      },
    });
    assert.equal(await call("crm_publish_flow", { p_key: "wl_flow_share" }), 1);
    const wa = official();
    for (let i = 0; i < 10; i++) await abandon(`share${i}`, `(31) 96666-10${10 + i}`, "off_share");
    await runFlows(rpc, wa.opts);
    assert.equal(wa.sent.length, 10);
    assert.equal(wa.sent.filter((s) => s.from === "PN1").length, 4);
    assert.equal(wa.sent.filter((s) => s.from === "PN2").length, 6);
    await sql!`update crm.flows set status = 'ARCHIVED' where key = 'wl_flow_share'`;
    await sql!`update crm.flows set status = 'ACTIVE' where key = 'wl_flow2'`;
  });

  test("abandoned cart of someone who just bought is never sent", async () => {
    await call("crm_update_setting", { p_key: "whatsapp_daily_limit", p_value: 0 });
    await sql!`update crm.flows set status = 'ARCHIVED' where key = 'wl_flow2'`;
    await call("crm_save_flow", {
      p_key: "wl_flow_buy",
      p_name: "Carrinho compra",
      p_trigger_fact: "CHECKOUT_ABANDONED",
      p_goal_fact: "PURCHASE_PAID",
      p_graph: {
        nodes: [
          { id: "start", type: "trigger", config: {} },
          { id: "m", type: "send", config: { template_key: "wl_cart" } },
          { id: "w", type: "wait_event", config: { fact: "PURCHASE_PAID", timeout_hours: 24 } },
          { id: "m2", type: "send", config: { template_key: "wl_cart" } },
        ],
        edges: [
          { source: "start", target: "m", handle: "next" },
          { source: "m", target: "w", handle: "next" },
          { source: "w", target: "m2", handle: "timeout" },
        ],
      },
    });
    assert.equal(await call("crm_publish_flow", { p_key: "wl_flow_buy" }), 1);
    // the sale is paid, then the store reports the cart 15 minutes later
    const paidAt = new Date(Date.now() - 20 * 60_000).toISOString();
    const r = await ingestWebhook(
      rpc,
      "b4you",
      JSON.stringify(
        b4("approved-payment", {
          customer: {
            id: "cus_Buyer",
            full_name: "Buyer",
            email: "buyer@example.com",
            whatsapp: "(41) 97777-1234",
          },
          sale_id: "S_BUY",
          payment_method: "pix",
          created_at: paidAt,
          updated_at: paidAt,
          paid_at: paidAt,
          charges: [{ id: "C_BUY", amount: 100 }],
        }),
      ),
    );
    assert.ok(r.status < 300, JSON.stringify(r.body));
    await abandon("Buyer", "(41) 97777-1234", "off_buy");
    const wa = official();
    await runFlows(rpc, wa.opts);
    assert.equal(wa.sent.length, 0, "nothing for someone who bought");
    const [m] = await sql!`select m.status, m.skip_reason, en.status en_status
      from crm.messages m join crm.flow_enrollments en using (enrollment_id) join crm.flows f on f.flow_id = m.flow_id
      where f.key = 'wl_flow_buy'`;
    assert.deepEqual(
      [m!["status"], m!["skip_reason"], m!["en_status"]],
      ["SKIPPED", "already_bought", "GOAL"],
    );

    // a message waiting in the queue when the person reaches the goal is not sent
    await abandon("Waiter", "(41) 97777-5678", "off_buy");
    const [w] =
      await sql!`select en.enrollment_id from crm.flow_enrollments en join crm.customers c using (customer_id)
      where c.external_customer_id = 'cus_Waiter'`;
    if (w) {
      await sql!`update crm.flow_enrollments set status = 'GOAL', exit_reason = 'goal:PURCHASE_PAID' where enrollment_id = ${w["enrollment_id"]}`;
      await sql!`insert into crm.messages (customer_id, flow_id, enrollment_id, channel, template_id, template_key, status, scheduled_for)
        select en.customer_id, en.flow_id, en.enrollment_id, 'whatsapp', t.template_id, t.key, 'QUEUED', now()
          from crm.flow_enrollments en, crm.message_templates t
         where en.enrollment_id = ${w["enrollment_id"]} and t.key = 'wl_cart'`;
      await runFlows(rpc, wa.opts);
      const [g] = await sql!`select status, skip_reason from crm.messages
        where enrollment_id = ${w["enrollment_id"]} order by created_at desc limit 1`;
      assert.deepEqual([g!["status"], g!["skip_reason"]], ["SKIPPED", "goal_reached"]);
    }
    await sql!`update crm.flows set status = 'ARCHIVED' where key = 'wl_flow_buy'`;
    await sql!`update crm.flows set status = 'ACTIVE' where key = 'wl_flow2'`;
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
  test("a message with an approved template only uses number 2 when linked to its template", async () => {
    const meta = (name: string) => ({
      name,
      language: "pt_BR",
      status: "APPROVED",
      category: "MARKETING",
      components: [{ type: "BODY", text: "Oi {{1}}, esqueceu algo?" }],
    });
    const content = contentFromTemplate(meta("carrinho_v3"));
    content.meta!.params = { "1": "{{first_name}}" };
    await call("crm_upsert_template", {
      p_key: "wl_meta",
      p_name: "Carrinho modelo",
      p_channel: "whatsapp",
      p_purpose: "marketing",
      p_content: content,
    });
    await sql!`update crm.flows set status = 'ARCHIVED' where key like 'wl_%'`;
    await call("crm_save_flow", {
      p_key: "wl_flow3",
      p_name: "Carrinho modelo",
      p_trigger_fact: "CHECKOUT_ABANDONED",
      p_graph: {
        nodes: [
          { id: "start", type: "trigger", config: {} },
          { id: "m", type: "send", config: { template_key: "wl_meta" } },
        ],
        edges: [{ source: "start", target: "m", handle: "next" }],
      },
    });
    assert.equal(await call("crm_publish_flow", { p_key: "wl_flow3" }), 1);
    await call("crm_update_setting", { p_key: "whatsapp_daily_limit", p_value: 2 });
    await sql!`update crm.messages set executed_at = executed_at - interval '25 hours' where status = 'SENT'`;

    // not linked: everything by number 1, even past its limit nothing goes by number 2
    const wa = official();
    for (const [i, who] of ["Lia", "Mel", "Nina"].entries())
      await abandon(who, `(21) 98888-000${i}`, "off_3");
    await runFlows(rpc, wa.opts);
    assert.deepEqual(
      wa.sent.map((s) => s.from),
      ["PN1", "PN1"],
    );
    assert.equal((await message("Nina"))["status"], "QUEUED");

    // linked to number 2's template: the waiting one goes by number 2, with that template
    content.alt = { "2": altFromTemplate(meta("carrinho_k2"), content) };
    await call("crm_upsert_template", {
      p_key: "wl_meta",
      p_name: "Carrinho modelo",
      p_channel: "whatsapp",
      p_purpose: "marketing",
      p_content: content,
    });
    await sql!`update crm.messages set scheduled_for = now() where status = 'QUEUED'`;
    await runFlows(rpc, wa.opts);
    assert.equal(wa.sent.length, 3);
    assert.deepEqual(wa.sent[2], { from: "PN2", to: wa.sent[2]!.to, template: "carrinho_k2" });
    assert.equal(wa.sent[0]!.template, "carrinho_v3");
  });
});
