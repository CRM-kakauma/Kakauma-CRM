/** Segmentos → planilha: the rows of the exported spreadsheet. */
import type { Cell } from "./xlsx-write.ts";

export interface SegmentMember {
  nome: string | null;
  email: string | null;
  whatsapp: string | null;
  telefone: string | null;
  pedidos_pagos: number | null;
  ultima_compra: string | null;
  no_segmento_desde: string | null;
}

/** Brazilian number with the country code, as WhatsApp tools expect: 55 + DDD + number. */
export function intlPhone(p: string | null | undefined): string | null {
  const d = (p ?? "").replace(/\D/g, "");
  if (!d) return null;
  if (d.length === 10 || d.length === 11) return `55${d}`;
  if ((d.length === 12 || d.length === 13) && d.startsWith("55")) return d;
  return d;
}

const day = (v: string | null) =>
  v ? new Date(v).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" }) : null;

/** The rows of the spreadsheet: header first. */
export function segmentRows(members: SegmentMember[]): Cell[][] {
  return [
    [
      "Nome",
      "WhatsApp",
      "Telefone",
      "E-mail",
      "Pedidos pagos",
      "Última compra",
      "No segmento desde",
    ],
    ...members.map((m) => [
      m.nome,
      intlPhone(m.whatsapp ?? m.telefone),
      // a second number only when it is not the one already in "WhatsApp"
      m.whatsapp && m.telefone && intlPhone(m.telefone) !== intlPhone(m.whatsapp)
        ? intlPhone(m.telefone)
        : null,
      m.email,
      m.pedidos_pagos ?? 0,
      day(m.ultima_compra),
      day(m.no_segmento_desde),
    ]),
  ];
}
