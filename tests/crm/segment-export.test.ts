/** Segmentos → planilha: the export function and the Excel file it becomes. */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import postgres from "postgres";
import type { Rpc } from "../../src/server/crm/pipeline.ts";
import { buildXlsx } from "../../src/lib/xlsx-write.ts";
import { parseXlsx } from "../../src/lib/crm-list-import.ts";
import { intlPhone, segmentRows } from "../../src/lib/crm-segment-export.ts";
import { makeRpc, resetCrm, TEST_DB_URL } from "./db.ts";

describe("planilha Excel", () => {
  test("abre de volta com os mesmos valores; telefone fica texto", async () => {
    const rows = [
      ["Nome", "WhatsApp", "Pedidos"],
      ["Ana & Cia <teste>", "5579991592167", 3],
      ['Bia "Ç" ação', null, 0],
    ];
    const x = buildXlsx("All base comprou", rows);
    const back = await parseXlsx(
      x.buffer.slice(x.byteOffset, x.byteOffset + x.byteLength) as ArrayBuffer,
    );
    assert.deepEqual(back[0], ["Nome", "WhatsApp", "Pedidos"]);
    assert.deepEqual(back[1], ["Ana & Cia <teste>", "5579991592167", "3"]);
    assert.deepEqual(back[2], ['Bia "Ç" ação', "", "0"]);
    // the phone is an inline string, not a number Excel would round
    const text = new TextDecoder().decode(x);
    assert.match(text, /t="inlineStr"><is><t xml:space="preserve">5579991592167<\/t>/);
  });

  test("telefone sempre com 55 + DDD", () => {
    assert.equal(intlPhone("(79) 99159-2167"), "5579991592167");
    assert.equal(intlPhone("5511912345678"), "5511912345678");
    assert.equal(intlPhone("1134567890"), "551134567890");
    assert.equal(intlPhone(""), null);
  });

  test("linhas: cabeçalho, WhatsApp do cliente (ou o telefone), datas em dd/mm/aaaa", () => {
    const r = segmentRows([
      {
        nome: "Ana",
        email: "a@x.com",
        whatsapp: "79991592167",
        telefone: "79991592167",
        pedidos_pagos: 2,
        ultima_compra: "2026-11-30T15:00:00Z",
        no_segmento_desde: "2026-10-01T12:00:00Z",
      },
      {
        nome: "Bia",
        email: null,
        whatsapp: null,
        telefone: "11912345678",
        pedidos_pagos: null,
        ultima_compra: null,
        no_segmento_desde: null,
      },
    ]);
    assert.equal(r[0]![1], "WhatsApp");
    assert.deepEqual(r[1], [
      "Ana",
      "5579991592167",
      null,
      "a@x.com",
      2,
      "30/11/2026",
      "01/10/2026",
    ]);
    assert.deepEqual(r[2], ["Bia", "5511912345678", null, null, 0, null, null]);
  });
});

const sql = TEST_DB_URL ? postgres(TEST_DB_URL, { max: 1, onnotice: () => {} }) : null;
const rpc: Rpc = sql
  ? makeRpc(sql)
  : async () => ({ data: null, error: { message: "no database" } });

describe("exportar segmento", { skip: !sql && "CRM_TEST_DATABASE_URL not set" }, () => {
  before(async () => {
    await resetCrm(sql!);
    await sql!`delete from crm.segments where key = 'ex_seg'`;
    await sql!`insert into crm.segments (key, name, kind, definition) values ('ex_seg', 'Não comprou ainda', 'manual', '{}')`;
    const ids = (
      await sql!`insert into crm.customers (full_name, email, whatsapp) values
                 ('Carla', 'c@example.com', '79991592167'), ('Bruno', 'b@example.com', null), ('Apagada', 'x@example.com', '11900000000')
                 returning customer_id, full_name`
    ).map((r) => r);
    await sql!`update crm.customers set anonymized_at = now() where full_name = 'Apagada' and email = 'x@example.com'`;
    await sql!`insert into crm.segment_members (segment_id, customer_id)
               select s.segment_id, c.customer_id from crm.segments s, unnest(${ids.map((r) => String(r["customer_id"]))}::uuid[]) c(customer_id)
                where s.key = 'ex_seg'`;
  });
  after(async () => {
    await sql?.end();
  });

  test("todos do segmento, em ordem de nome, sem quem pediu exclusão (LGPD)", async () => {
    const { data, error } = await rpc("crm_segment_export", { p_segment: "ex_seg" });
    assert.equal(error, null, error?.message);
    const rows = data as { nome: string; whatsapp: string | null; email: string }[];
    assert.deepEqual(
      rows.map((r) => r.nome),
      ["Bruno", "Carla"],
    );
    assert.equal(rows[1]!.whatsapp, "79991592167");
    const empty = await rpc("crm_segment_export", { p_segment: "nao_existe" });
    assert.deepEqual(empty.data, []);
  });
});
