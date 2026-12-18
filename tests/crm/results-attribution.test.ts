/**
 * "Resultados": a test flow that reuses a big campaign's message (and its short link)
 * must not take that campaign's clicks and sales; clicks are once per person, without
 * link previews; a sale with the CRM's UTMs counts for a flow only if the buyer got it.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import postgres from "postgres";
import { ingestWebhook, type Rpc } from "../../src/server/crm/pipeline.ts";
import { b4 } from "./fixtures.ts";
import { makeRpc, resetCrm, TEST_DB_URL } from "./db.ts";

const sql = TEST_DB_URL ? postgres(TEST_DB_URL, { max: 1, onnotice: () => {} }) : null;
const rpc: Rpc = sql
  ? makeRpc(sql)
  : async () => ({ data: null, error: { message: "no database" } });
const call = async <T = unknown>(fn: string, args: Record<string, unknown> = {}) => {
  const { data, error } = await rpc(fn, args);
  assert.equal(error, null, error?.message);
  return data as T;
};
const iso = (hoursAgo = 0) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
const dani = {
  id: "cus_ra1",
  full_name: "Dani Natal",
  email: "dani.ra@example.com",
  whatsapp: "11966661111",
};
const carla = {
  id: "cus_ra2",
  full_name: "Carla Fora",
  email: "carla.ra@example.com",
  whatsapp: "11966662222",
};

interface Row {
  campaign: string;
  sent: number;
  clicks: number;
  utm_orders: number;
  utm_revenue: number;
}

const flowGraph = (tpl: string) => ({
  nodes: [
    { id: "start", type: "trigger", config: {} },
    { id: "m", type: "send", config: { template_key: tpl } },
  ],
  edges: [{ source: "start", target: "m", handle: "next" }],
});

describe(
  "Resultados: crédito do fluxo certo",
  { skip: !sql && "CRM_TEST_DATABASE_URL not set" },
  () => {
    let code = "";

    before(async () => {
      await resetCrm(sql!);
      await sql!`delete from crm.short_links`;
      await sql!`delete from crm.flow_versions where flow_id in (select flow_id from crm.flows where key like 'ra_%')`;
      await sql!`delete from crm.flows where key like 'ra_%'`;
      await sql!`update crm.flows set status = 'ARCHIVED' where status <> 'ARCHIVED'`;

      const made = await call<{ code: string }>("crm_create_short_link", {
        p_url:
          "https://kakauma.com.br/natal?utm_source=sms&utm_medium=crm&utm_campaign=nome_do_fluxo",
      });
      code = made.code;
      await call("crm_upsert_template", {
        p_key: "ra_sms",
        p_name: "Oferta de Natal",
        p_channel: "sms",
        p_purpose: "marketing",
        p_content: { text: `Kakauma: Natal https://kakauma-crm.vercel.app/l/${code}` },
      });
      // the big campaign, then a test flow made later with the same message
      await call("crm_save_flow", {
        p_key: "ra_natal",
        p_name: "Natal Grande",
        p_trigger_fact: "CHECKOUT_ABANDONED",
        p_graph: flowGraph("ra_sms"),
      });
      await call("crm_save_flow", {
        p_key: "ra_teste",
        p_name: "teste001",
        p_trigger_fact: "CHECKOUT_ABANDONED",
        p_graph: flowGraph("ra_sms"),
      });
      await sql!`update crm.flows set status = 'ACTIVE', updated_at = now() + interval '1 minute' where key = 'ra_teste'`;
      await sql!`update crm.flows set status = 'ACTIVE' where key = 'ra_natal'`;

      // Dani is a real customer; 10 more get the campaign, 3 test contacts get teste001
      await ingestWebhook(
        rpc,
        "b4you",
        JSON.stringify(
          b4("abandoned-cart", { customer: dani, created_at: iso(5), updated_at: iso(5) }),
        ),
      );
      const [d] = await sql!`select customer_id from crm.customers where email = ${dani.email}`;
      const others =
        await sql!`insert into crm.customers (full_name) select 'ra ' || g from generate_series(1, 10) g returning customer_id`;
      const tests =
        await sql!`insert into crm.customers (full_name) select 'ra teste ' || g from generate_series(1, 3) g returning customer_id`;
      const sendTo = async (flowKey: string, ids: unknown[]) => {
        await sql!`
        insert into crm.messages (customer_id, channel, template_id, template_key, flow_id, status, executed_at)
        select c::uuid, 'sms', t.template_id, t.key, f.flow_id, 'SENT', now() - interval '4 hours'
          from unnest(${ids as string[]}::uuid[]) c,
               crm.message_templates t, crm.flows f
         where t.key = 'ra_sms' and f.key = ${flowKey}`;
      };
      await sendTo("ra_natal", [d!["customer_id"], ...others.map((r) => r["customer_id"])]);
      await sendTo(
        "ra_teste",
        tests.map((r) => r["customer_id"]),
      );
    });

    after(async () => {
      await sql!`update crm.flows set status = 'ARCHIVED' where key like 'ra_%'`;
      await sql?.end();
    });

    test("the redirect carries the UTMs of the flow that sent the message", async () => {
      const url = await call<string>("crm_open_short_link", { p_code: code, p_visitor: "v0" });
      assert.match(url, /utm_campaign=natal_grande/);
      // 11 more people, one of them twice, and two link previews
      for (let i = 1; i <= 11; i++)
        await call("crm_open_short_link", { p_code: code, p_visitor: `v${i}` });
      await call("crm_open_short_link", { p_code: code, p_visitor: "v3" });
      for (let i = 0; i < 2; i++) {
        const prev = await call<string>("crm_open_short_link", {
          p_code: code,
          p_visitor: "wa",
          p_bot: true,
        });
        assert.match(prev, /utm_campaign=natal_grande/); // previews are still redirected
      }
      const [l] = await sql!`select clicks from crm.short_links where code = ${code}`;
      assert.equal(Number(l!["clicks"]), 13); // the raw counter leaves previews out
    });

    test("clicks and sales go to the campaign, not to the test flow", async () => {
      const buy = (c: typeof dani, sale: string, amount: number, campaign: string) =>
        ingestWebhook(
          rpc,
          "b4you",
          JSON.stringify(
            b4("approved-payment", {
              customer: c,
              sale_id: sale,
              payment_method: "pix",
              created_at: iso(),
              updated_at: iso(),
              paid_at: iso(),
              charges: [{ id: `C${sale}`, amount }],
              utm: { utm_source: "sms", utm_medium: "crm", utm_campaign: campaign },
            }),
          ),
        );
      await buy(dani, "RA-1", 200, "natal_grande"); // got the campaign: counts
      await buy(carla, "RA-2", 249.64, "teste001"); // never got teste001: not the test flow's sale

      const r = await call<{ by_flow: Row[]; totals: Row }>("crm_results", {
        p_from: iso(48),
        p_to: new Date(Date.now() + 60_000).toISOString(),
        p_window_days: 7,
      });
      const byFlow = (c: string) => r.by_flow.find((f) => f.campaign === c);
      const natal = byFlow("natal_grande");
      const teste = byFlow("teste001");
      assert.ok(natal && teste, JSON.stringify(r.by_flow));
      // 12 people clicked (the repeat and the previews do not count) + Dani's sale proves her click
      assert.deepEqual(
        [natal.sent, natal.clicks, natal.utm_orders, Number(natal.utm_revenue)],
        [11, 13, 1, 200],
      );
      assert.deepEqual(
        [teste.sent, teste.clicks, teste.utm_orders, Number(teste.utm_revenue)],
        [3, 0, 0, 0],
      );
      const loose = byFlow("sem_envio_do_fluxo");
      assert.deepEqual([loose?.utm_orders, Number(loose?.utm_revenue)], [1, 249.64]);
      assert.equal(Number(r.totals.utm_revenue), 449.64); // nothing lost from the total
    });

    test("test contacts are left out of the numbers", async () => {
      await sql!`update crm.customers set is_test = true where full_name like 'ra teste %'`;
      const r = await call<{ by_flow: Row[] }>("crm_results", {
        p_from: iso(48),
        p_to: new Date(Date.now() + 60_000).toISOString(),
        p_window_days: 7,
      });
      assert.equal(
        r.by_flow.find((f) => f.campaign === "teste001"),
        undefined,
      );
    });
  },
);
