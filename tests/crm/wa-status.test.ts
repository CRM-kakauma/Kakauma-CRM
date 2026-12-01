/** WhatsApp inbox: statuses that arrive before their message, and statuses brought by history. */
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
  return data as Record<string, unknown>;
};
const JID = "5511977776666@s.whatsapp.net";
const msg = (id: string, status: string | null, at: string) => ({
  wa_id: id,
  remote_jid: JID,
  phone: "5511977776666",
  from_me: true,
  type: "text",
  body: "Oi, mais um dia repetindo o mesmo ciclo?",
  status,
  at,
});
const ingest = (messages: unknown[], statuses: unknown[] = [], history = false) =>
  call("crm_wa_ingest", {
    p_instance: "st_inst",
    p_messages: messages,
    p_statuses: statuses,
    p_history: history,
  });
const statusOf = async (id: string) =>
  (
    await sql!`select status from crm.wa_messages where instance = 'st_inst' and wa_id = ${id}`
  )[0]?.["status"];
const chatStatus = async () =>
  (
    await sql!`select last_status from crm.wa_chats where instance = 'st_inst' and remote_jid = ${JID}`
  )[0]?.["last_status"];

describe(
  "status das mensagens do atendimento",
  { skip: !sql && "CRM_TEST_DATABASE_URL not set" },
  () => {
    before(async () => {
      await resetCrm(sql!);
      await sql!`delete from crm.wa_chats where instance = 'st_inst'`;
      await sql!`delete from crm.wa_status_backlog where instance = 'st_inst'`;
    });
    after(async () => {
      await sql?.end();
    });

    test("status que chega antes da mensagem é aplicado quando ela chega", async () => {
      const r = await ingest([], [{ wa_id: "ST1", status: "sent" }]);
      assert.equal(r["statuses_waiting"], 1);
      await ingest([], [{ wa_id: "ST1", status: "delivered" }]);
      await ingest([msg("ST1", "pending", "2026-12-01T10:00:00Z")]);
      assert.equal(await statusOf("ST1"), "delivered");
      assert.equal(await chatStatus(), "delivered");
      const [n] =
        await sql!`select count(*)::int as n from crm.wa_status_backlog where instance = 'st_inst'`;
      assert.equal(n!["n"], 0);
    });

    test("status depois da mensagem continua funcionando e não volta atrás", async () => {
      await ingest([msg("ST2", "pending", "2026-12-01T11:00:00Z")]);
      assert.equal(await chatStatus(), "pending");
      const r = await ingest([], [{ wa_id: "ST2", status: "read" }]);
      assert.equal(r["statuses_matched"], 1);
      await ingest([], [{ wa_id: "ST2", status: "delivered" }]);
      assert.equal(await statusOf("ST2"), "read");
      assert.equal(await chatStatus(), "read");
    });

    test("buscar de novo na Evolution atualiza o status de mensagem presa no relógio", async () => {
      await ingest([msg("ST3", "pending", "2026-12-01T12:00:00Z")]);
      assert.equal(await chatStatus(), "pending");
      await ingest([msg("ST3", "delivered", "2026-12-01T12:00:00Z")], [], true);
      assert.equal(await statusOf("ST3"), "delivered");
      assert.equal(await chatStatus(), "delivered");
      // and never backwards
      await ingest([msg("ST3", "sent", "2026-12-01T12:00:00Z")], [], true);
      assert.equal(await statusOf("ST3"), "delivered");
    });
  },
);
