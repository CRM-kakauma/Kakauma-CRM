/** Disparos (scheduled flows for a segment): settings and how they read in Portuguese. */

export type BroadcastSchedule =
  | { mode: "once"; at: string } // "YYYY-MM-DDTHH:MM", Brasília
  | { mode: "daily"; time: string; days?: number[] } // 0 = domingo
  /** every N WhatsApp messages sent by the flows, one segment of the list, taking turns */
  | { mode: "wa_sent"; every: number; segments: string[] };

export interface BroadcastConfig {
  segment: string;
  schedule: BroadcastSchedule;
  audience: "once_ever" | "once_per_journey" | "every_time";
}

export const BROADCAST_FACT = "BROADCAST";

export const WEEKDAYS = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];

export const AUDIENCE_LABEL: Record<BroadcastConfig["audience"], string> = {
  once_ever: "Uma vez na vida do cliente",
  once_per_journey: "Uma vez durante a jornada",
  every_time: "Toda vez que disparar",
};

export const AUDIENCE_HINT: Record<BroadcastConfig["audience"], string> = {
  once_ever:
    "Cada cliente recebe este disparo uma única vez. Quem entrar no segmento depois recebe no próximo horário.",
  once_per_journey:
    "Cada cliente recebe uma vez por jornada: só recebe de novo depois de começar uma jornada (fluxo) nova.",
  every_time:
    "Recebe em todos os disparos do segmento. Mensagens de marketing seguem com o limite diário por cliente e não repetem o mesmo modelo em 24h.",
};

/** Tomorrow at 10:00 (Brasília), the default of a new disparo. */
export function defaultBroadcast(): BroadcastConfig {
  const d = new Date(Date.now() + 86_400_000);
  const day = d.toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
  return { segment: "", schedule: { mode: "once", at: `${day}T10:00` }, audience: "once_ever" };
}

/** Who receives, in words: the segment, or the segments taking turns. */
export function describeSegments(
  b: BroadcastConfig | null | undefined,
  name: (key: string) => string,
): string {
  if (b?.schedule.mode === "wa_sent")
    return b.schedule.segments.length
      ? b.schedule.segments.map(name).join(", ")
      : "Escolha os segmentos";
  return b?.segment ? name(b.segment) : "Escolha o segmento";
}

export function describeSchedule(s: BroadcastSchedule | null | undefined): string {
  if (!s) return "Sem agenda";
  if (s.mode === "once") {
    const [day, time] = s.at.split("T");
    const [y, m, d] = (day ?? "").split("-");
    return `Uma vez: ${d}/${m}/${y} às ${time ?? "--:--"}`;
  }
  if (s.mode === "wa_sent") return `A cada ${s.every} mensagens de WhatsApp enviadas`;
  const days = (s.days ?? []).slice().sort();
  const when =
    days.length === 0 || days.length === 7
      ? "Todo dia"
      : days.length === 5 && days.join() === "1,2,3,4,5"
        ? "Seg a sex"
        : days.map((x) => WEEKDAYS[x]).join(", ");
  return `${when} às ${s.time}`;
}

export interface BroadcastRun {
  run_id: string;
  ran_at: string;
  scheduled_for: string | null;
  status: "DONE" | "MISSED" | "EMPTY";
  manual: boolean;
  segment_name?: string | null;
  audience: number | null;
  enrolled: number | null;
  already_received: number | null;
  still_in_flow: number | null;
}

export const RUN_STATUS: Record<
  BroadcastRun["status"],
  { label: string; tone: "success" | "warning" | "muted" }
> = {
  DONE: { label: "Disparado", tone: "success" },
  EMPTY: { label: "Segmento vazio", tone: "muted" },
  MISSED: { label: "Perdido", tone: "warning" },
};
