/** "Potes no pedido": purchase and delivery facts carry the pots of their order; a flow can filter on it. */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import postgres from "postgres";
import type { Rpc } from "../../src/server/crm/pipeline.ts";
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

describe("potes no pedido", { skip: !sql && "CRM_TEST_DATABASE_URL not set" }, () => {
  const ids: Record<string, string> = {};
  const customer = async (name: string) =>
    String(
      (
        await sql!`insert into crm.customers (full_name, email) values (${name}, ${name + "@example.com"}) returning customer_id`
      )[0]!["customer_id"],
    );
  const order = (c: string, sale: string, offer: string, paidAgo = "2 days") =>
    sql!`insert into crm.orders (sale_id, customer_id, offer_name, product_name, quantity, status, paid_at)
         values (${sale}, ${c}, ${offer}, 'Kakauma', 1, 'PAID', now() - ${paidAgo}::interval)`;
  const deliver = async (c: string, sale: string | null, key: string) => {
    await sql!`select crm.add_fact(${"fulfillment:" + key + ":DELIVERED"}, 'FULFILLMENT_DELIVERED', ${c}::uuid,
                 ${sql!.json(sale ? { sale_id: sale } : {})}::jsonb, now(), null, '{"carrier":"x"}'::jsonb)`;
    const [r] =
      await sql!`select data from crm.customer_events where dedupe_key = ${"fulfillment:" + key + ":DELIVERED"}`;
    return r!["data"] as Record<string, unknown>;
  };
  const entered = async (c: string) =>
    (
      await sql!`select count(*)::int as n from crm.flow_enrollments e join crm.flows f using (flow_id)
                  where f.key = 'pt_um_pote' and e.customer_id = ${c}`
    )[0]!["n"];

  before(async () => {
    await resetCrm(sql!);
    await sql!`delete from crm.flow_versions where flow_id in (select flow_id from crm.flows where key like 'pt_%')`;
    await sql!`delete from crm.flows where key like 'pt_%'`;
    await call("crm_save_flow", {
      p_key: "pt_um_pote",
      p_name: "Recebeu 1 pote",
      p_trigger_fact: "FULFILLMENT_DELIVERED",
      p_trigger_filter: { pots: 1 },
      p_reentry: "once",
      p_graph: {
        nodes: [
          { id: "start", type: "trigger", config: {} },
          { id: "w", type: "wait", config: { amount: 1, unit: "days" } },
        ],
        edges: [{ source: "start", target: "w", handle: "next" }],
      },
    });
    await call("crm_publish_flow", { p_key: "pt_um_pote" });
    for (const n of ["ana", "bia", "caio"]) ids[n] = await customer(`pt_${n}`);
    await order(ids["ana"]!, "PT-1", "Kakauma 1 pote");
    await order(ids["bia"]!, "PT-3", "Kit 3 potes");
    await order(ids["caio"]!, "PT-OLD", "Kit 3 potes", "40 days");
    await order(ids["caio"]!, "PT-NEW", "1 Pote Kakauma", "3 days");
  });
  after(async () => {
    await sql?.end();
  });

  test("entrega de pedido de 1 pote entra no fluxo; kit de 3 não", async () => {
    const a = await deliver(ids["ana"]!, "PT-1", "pt-a");
    assert.equal(a["pots"], 1);
    assert.equal(a["offer_name"], "Kakauma 1 pote");
    assert.equal(a["carrier"], "x"); // what the fact had stays
    const b = await deliver(ids["bia"]!, "PT-3", "pt-b");
    assert.equal(b["pots"], 3);
    assert.equal(await entered(ids["ana"]!), 1);
    assert.equal(await entered(ids["bia"]!), 0);
  });

  test("entrega sem código da venda: usa o último pedido pago do cliente", async () => {
    const c = await deliver(ids["caio"]!, null, "pt-c");
    assert.equal(c["pots"], 1);
    assert.equal(await entered(ids["caio"]!), 1);
  });

  test("compra aprovada também leva os potes; sem pedido o fato é gravado igual", async () => {
    await sql!`select crm.add_fact('purchase:PT-3', 'PURCHASE_PAID', ${ids["bia"]!}::uuid, '{"sale_id":"PT-3"}'::jsonb,
                                   now(), null, '{"amount": 300}'::jsonb)`;
    const [p] = await sql!`select data from crm.customer_events where dedupe_key = 'purchase:PT-3'`;
    assert.equal((p!["data"] as Record<string, unknown>)["pots"], 3);
    const nobody = await customer("pt_sem_pedido");
    await sql!`select crm.add_fact('purchase:PT-X', 'PURCHASE_PAID', ${nobody}::uuid, '{"sale_id":"PT-X"}'::jsonb,
                                   now(), null, '{"amount": 1}'::jsonb)`;
    const [x] = await sql!`select data from crm.customer_events where dedupe_key = 'purchase:PT-X'`;
    assert.deepEqual(x!["data"], { amount: 1 });
  });
});
