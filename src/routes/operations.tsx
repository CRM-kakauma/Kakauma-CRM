import { useState } from "react";
import { ChannelsSection } from "@/components/crm/channels";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Download, RotateCcw, Truck, Upload } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { ApiErrorBox, Empty, Loading, Pill, RequireAuth, Section, Stat } from "@/components/crm/ui";
import { count, dateTime } from "@/lib/crm-format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { crmCall, useCrm, type Me } from "@/lib/crm-api";

export const Route = createFileRoute("/operations")({
  head: () => ({ meta: [{ title: "Operação — Kakauma CRM" }] }),
  component: () => <RequireAuth>{(me) => <Operations me={me} />}</RequireAuth>,
});

/* eslint-disable @typescript-eslint/no-explicit-any -- operational JSON */
type Ops = Record<string, any>;

const STATUS_PT: Record<string, string> = {
  PROCESSED: "Processados",
  IGNORED: "Ignorados (tipo sem tratamento)",
  RECEIVED: "Na fila",
  PROCESSING: "Processando",
  FAILED: "Com erro (vai tentar de novo)",
  DEAD_LETTER: "Fila de erros",
};

function Operations({ me }: { me: Me }) {
  const qc = useQueryClient();
  const ops = useCrm<Ops>("crm_ops_overview", {}, { refetchInterval: 15_000 });
  const isAdmin = me.role === "admin";
  const refresh = () => qc.invalidateQueries({ queryKey: ["crm"] });

  const requeue = useMutation({
    mutationFn: () => crmCall<number>("crm_requeue_dead_letters", {}),
    onSuccess: (n) => {
      toast.success(`${n} evento(s) devolvidos para a fila`, {
        description: "O worker (cron) reprocessa em seguida.",
      });
      void refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });
  const requeueOne = useMutation({
    mutationFn: (eventId: string) => crmCall<string>("crm_requeue_event", { p_event_id: eventId }),
    onSuccess: (id) => {
      toast.success("Evento devolvido para a fila", { description: id });
      void refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });

  if (ops.error) return <ApiErrorBox error={ops.error} />;
  if (ops.isLoading || !ops.data) return <Loading rows={5} />;
  const d = ops.data;
  const webhook =
    typeof window !== "undefined"
      ? `${window.location.origin}/api/webhooks/b4you`
      : "/api/webhooks/b4you";

  return (
    <>
      <PageHeader
        title="Operação"
        help="operacao"
        description="Saúde da ingestão de eventos, qualidade de dados e importações."
      />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat
          label="Eventos recebidos (24h)"
          value={count(d["events_24h"])}
          hint={`último: ${dateTime(d["last_event_at"])}`}
        />
        <Stat label="Clientes" value={count(d["totals"]["customers"])} />
        <Stat label="Pedidos" value={count(d["totals"]["orders"])} />
        <Stat
          label="Fila de erros"
          value={count(d["dead_letters_open"])}
          tone={Number(d["dead_letters_open"]) > 0 ? "danger" : undefined}
        />
      </div>

      <Section title="Eventos por status">
        <div className="flex flex-wrap gap-2">
          {Object.entries(d["events"]).map(([k, v]) => (
            <Pill
              key={k}
              tone={
                k === "DEAD_LETTER" || k === "FAILED"
                  ? "danger"
                  : k === "PROCESSED"
                    ? "success"
                    : "muted"
              }
            >
              {STATUS_PT[k] ?? k}: {count(v)}
            </Pill>
          ))}
          {!Object.keys(d["events"]).length && (
            <span className="text-sm text-muted-foreground">Nenhum evento ainda.</span>
          )}
        </div>
        <p className="mt-3 text-xs text-muted-foreground">
          Webhook da B4you: <code className="rounded bg-muted px-1.5 py-0.5">{webhook}</code> (com{" "}
          <code>?token=</code> se B4YOU_WEBHOOK_TOKEN estiver definido). Em localhost a B4you não
          alcança seu computador — use a importação do histórico abaixo.
        </p>
      </Section>

      {me.demo ? (
        <Section title="Modo demonstração">
          <p className="surface p-4 text-sm text-muted-foreground">
            O CRM está rodando num banco em memória com <strong>dados fictícios</strong> (recriados
            toda vez que o servidor sobe). Para usar seus dados reais, configure o Supabase do CRM
            no <code>.env</code> (veja docs/crm/LOCAL_SETUP.md) e reinicie o{" "}
            <code>npm run dev</code>: a importação do histórico aparece aqui.
          </p>
        </Section>
      ) : (
        isAdmin && (
          <>
            <PaylogSync onDone={refresh} />
            <ImportFile onDone={refresh} />
            <ImportLegacy onDone={refresh} />
          </>
        )
      )}

      <Section
        title="Fila de erros"
        description="Eventos que não puderam ser processados. O payload original está guardado; dá para reprocessar depois de corrigir a causa."
        action={
          isAdmin && Number(d["dead_letters_open"]) > 0 ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => requeue.mutate()}
              disabled={requeue.isPending}
            >
              <RotateCcw className="size-4" /> Reprocessar todos
            </Button>
          ) : undefined
        }
      >
        {!d["dead_letters"].length ? (
          <Empty>Fila vazia.</Empty>
        ) : (
          <div className="space-y-2">
            {d["dead_letters"].map((x: Ops) => (
              <div key={x["id"]} className="surface p-3 text-sm">
                <div className="flex flex-wrap justify-between gap-2">
                  <span className="font-medium">{x["event_name"] ?? x["reason"]}</span>
                  <span className="text-xs text-muted-foreground">
                    {dateTime(x["created_at"])} · {x["event_id"] ?? "sem evento"}
                  </span>
                </div>
                <div className="mt-1 flex items-start justify-between gap-2">
                  <p className="font-mono text-xs text-danger">{x["error"]}</p>
                  {isAdmin && x["event_id"] ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 shrink-0"
                      onClick={() => requeueOne.mutate(x["event_id"])}
                      disabled={requeueOne.isPending}
                    >
                      <RotateCcw className="size-3.5" /> Reprocessar
                    </Button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        )}
      </Section>

      <Section
        title="Qualidade de dados"
        description="Inconsistências encontradas nos eventos (não bloqueiam o processamento)."
      >
        {!d["data_quality"].length ? (
          <Empty>Nenhum problema registrado.</Empty>
        ) : (
          <div className="flex flex-wrap gap-2">
            {d["data_quality"].map((q: Ops) => (
              <Pill key={q["code"]} tone="warning" title={`último: ${dateTime(q["last_at"])}`}>
                {q["code"]}: {count(q["count"])}
              </Pill>
            ))}
          </div>
        )}
      </Section>

      <ChannelsSection isAdmin={isAdmin} />
      <Costs isAdmin={isAdmin} />
      {isAdmin && <SpendImport rows={d["totals"]["marketing_spend_rows"]} onDone={refresh} />}
      <Settings isAdmin={isAdmin} />
    </>
  );
}

const FILE_BATCH = 25;
const RETRIES = 4;

/**
 * Webhooks from before the CRM, from a .jsonl file (one payload per line, or
 * { received_at, payload }). Sent in parts; customers get no message (backfill).
 */
/** Paylog API → deliveries the CRM missed; frees customers waiting for "Entrega realizada". */
function PaylogSync({ onDone }: { onDone: () => void }) {
  const [info, setInfo] = useState<{
    configured: boolean;
    waiting: number | null;
    waiting_error?: string | null;
  } | null>(null);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{
    page: number;
    lastPage: number;
    read: number;
    counts: Record<string, number>;
    errors: { line: number; error: string }[];
    waitingBefore: number | null;
    waiting: number | null;
  } | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function load() {
    const res = await fetch("/api/crm/admin/paylog-sync", { credentials: "same-origin" });
    const body = (await res.json().catch(() => null)) as typeof info;
    if (res.ok && body) setInfo(body);
    return body;
  }

  async function run() {
    setRunning(true);
    setErr(null);
    const before = (await load().catch(() => null))?.waiting ?? null;
    const total = {
      page: 1,
      lastPage: 1,
      read: 0,
      counts: {} as Record<string, number>,
      errors: [] as { line: number; error: string }[],
      waitingBefore: before,
      waiting: before,
    };
    let page = 1;
    let offset = 0;
    try {
      for (;;) {
        let body: {
          page?: number;
          last_page?: number;
          next_page?: number;
          next_offset?: number;
          orders_in_page?: number;
          done?: boolean;
          counts?: Record<string, number>;
          errors?: { line: number; error: string }[];
          waiting?: number | null;
          message?: string;
          error?: string;
        } = {};
        for (let attempt = 0; ; attempt++) {
          let res: Response | null = null;
          try {
            res = await fetch("/api/crm/admin/paylog-sync", {
              method: "POST",
              headers: { "content-type": "application/json" },
              credentials: "same-origin",
              body: JSON.stringify({ page, offset }),
            });
            body = (await res.json().catch(() => ({}))) as typeof body;
          } catch (e) {
            if (attempt >= RETRIES) throw new Error(`${(e as Error).message} — rode de novo`);
          }
          if (res?.ok) break;
          if (res && res.status < 500)
            throw new Error(body.message ?? body.error ?? `HTTP ${res.status}`);
          if (res && attempt >= RETRIES)
            throw new Error(`${body.message ?? body.error ?? `HTTP ${res.status}`} — rode de novo`);
          await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
        }
        for (const [k, v] of Object.entries(body.counts ?? {}))
          total.counts[k] = (total.counts[k] ?? 0) + v;
        total.read += Object.values(body.counts ?? {}).reduce((a, b) => a + b, 0);
        total.errors.push(...(body.errors ?? []));
        total.page = body.page ?? page;
        total.lastPage = body.last_page ?? total.lastPage;
        if (body.waiting !== undefined) total.waiting = body.waiting;
        setProgress({ ...total, counts: { ...total.counts }, errors: [...total.errors] });
        if (body.done || !body.orders_in_page) break;
        page = body.next_page ?? page + 1;
        offset = body.next_offset ?? 0;
      }
      toast.success("Entregas da Paylog recuperadas", {
        description: `${count(total.counts["importado"] ?? 0)} entregas novas no CRM. Os clientes liberados seguem no fluxo no próximo ciclo (até 5 min).`,
      });
      void load();
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setRunning(false);
    }
  }

  return (
    <Section
      title="Paylog: recuperar entregas"
      description="Busca na API da Paylog todos os pedidos com status Entregue e registra a entrega com a data real. Quem está parado num fluxo em “Aguardar evento: Entrega realizada” segue para a próxima etapa; ninguém entra em fluxo novo e nenhuma automação dispara. Pode rodar de novo: o que já foi recuperado não é duplicado."
      action={
        <Button size="sm" onClick={run} disabled={running}>
          <Truck className="size-4" /> {running ? "Recuperando…" : "Recuperar entregas"}
        </Button>
      }
    >
      <div className="surface flex flex-wrap items-center gap-3 p-3 text-sm">
        {info ? (
          <>
            <span>
              Token da API:{" "}
              {info.configured ? (
                <Pill tone="success">configurado</Pill>
              ) : (
                <Pill tone="danger">falta PAYLOG_API_TOKEN</Pill>
              )}
            </span>
            <span>
              Parados esperando a entrega:{" "}
              <strong>{info.waiting === null ? "—" : count(info.waiting)}</strong>
            </span>
            {info.waiting_error && (
              <span className="text-xs text-muted-foreground">
                (rode a atualização 0042 no Supabase para ver este número)
              </span>
            )}
          </>
        ) : (
          <Button size="sm" variant="outline" onClick={() => void load()} disabled={running}>
            Ver situação
          </Button>
        )}
      </div>
      {progress && (
        <div className="surface mt-2 space-y-2 p-3 text-sm">
          <div className="h-2 overflow-hidden rounded-full bg-muted">
            <div
              className="h-full bg-primary transition-all"
              style={{
                width: `${Math.min(100, (progress.page / Math.max(progress.lastPage, 1)) * 100)}%`,
              }}
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <span>
              página {count(progress.page)} de {count(progress.lastPage)} · {count(progress.read)}{" "}
              pedidos
            </span>
            {Object.entries(progress.counts).map(([k, v]) => (
              <Pill
                key={k}
                tone={
                  k === "importado"
                    ? "success"
                    : k === "erro" || k === "não reconhecido"
                      ? "danger"
                      : "muted"
                }
              >
                {k === "importado" ? "entregas novas" : k}: {count(v)}
              </Pill>
            ))}
          </div>
          {progress.waitingBefore !== null && progress.waiting !== null && (
            <p>
              Parados esperando a entrega: {count(progress.waitingBefore)} →{" "}
              <strong>{count(progress.waiting)}</strong>
            </p>
          )}
          {progress.errors.length > 0 && (
            <details className="text-xs">
              <summary className="cursor-pointer text-muted-foreground">
                {progress.errors.length} pedido(s) com problema (ficam na Fila de erros)
              </summary>
              <ul className="mt-1 space-y-0.5">
                {progress.errors.slice(0, 50).map((e) => (
                  <li key={`${e.line}-${e.error}`}>
                    pedido {e.line}: {e.error}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
      {err && <p className="mt-2 rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger">{err}</p>}
    </Section>
  );
}

function ImportFile({ onDone }: { onDone: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [from, setFrom] = useState("1");
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{
    done: number;
    total: number;
    counts: Record<string, number>;
    errors: { line: number; error: string }[];
  } | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function run() {
    if (!file) return;
    setRunning(true);
    setErr(null);
    const lines = (await file.text()).split(/\r?\n/);
    const total = {
      done: 0,
      total: lines.length,
      counts: {} as Record<string, number>,
      errors: [] as { line: number; error: string }[],
    };
    let start = Math.max(1, Number(from) || 1) - 1;
    total.done = start;
    try {
      while (start < lines.length) {
        const part = lines.slice(start, start + FILE_BATCH);
        if (part.some((l) => l.trim())) {
          // a dropped connection (platform time limit, network) is tried again: importing is idempotent
          let body: {
            processed?: number;
            counts?: Record<string, number>;
            errors?: { line: number; error: string }[];
            message?: string;
            error?: string;
          } = {};
          for (let attempt = 0; ; attempt++) {
            let res: Response | null = null;
            try {
              res = await fetch("/api/crm/admin/import-file", {
                method: "POST",
                headers: { "content-type": "application/json" },
                credentials: "same-origin",
                body: JSON.stringify({ source: "b4you", first_line: start + 1, lines: part }),
              });
              body = (await res.json().catch(() => ({}))) as typeof body;
            } catch (e) {
              if (attempt >= RETRIES)
                throw new Error(`${(e as Error).message} — continue da linha ${start + 1}`);
            }
            if (res?.ok) break;
            // permission, invalid file…: trying again does not help
            if (res && res.status < 500)
              throw new Error(body.message ?? body.error ?? `HTTP ${res.status}`);
            if (res && attempt >= RETRIES)
              throw new Error(
                `${body.message ?? body.error ?? `HTTP ${res.status}`} — continue da linha ${start + 1}`,
              );
            await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
          }
          for (const [k, v] of Object.entries(body.counts ?? {}))
            total.counts[k] = (total.counts[k] ?? 0) + v;
          total.errors.push(...(body.errors ?? []));
          // the server may stop early (time limit): go on from where it got
          const got = Math.max(1, Math.min(part.length, body.processed ?? part.length));
          start += got;
          total.done = start;
          setFrom(String(start + 1));
          setProgress({ ...total, counts: { ...total.counts }, errors: [...total.errors] });
          continue;
        }
        start += part.length;
        total.done = start;
        setFrom(String(start + 1));
        setProgress({ ...total, counts: { ...total.counts }, errors: [...total.errors] });
      }
      setFrom("1");
      toast.success("Arquivo importado", {
        description: `${count(total.counts["importado"] ?? 0)} eventos novos, ${count(total.counts["já existia"] ?? 0)} já existiam.`,
      });
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setRunning(false);
    }
  }

  return (
    <Section
      title="Importar arquivo de webhooks (histórico)"
      description="Para vendas de antes do CRM: um arquivo .jsonl com um webhook da B4you por linha. Cada evento passa pelo mesmo processamento de um webhook ao vivo, mas não dispara fluxos nem automações (ninguém recebe mensagem). Pode importar de novo: o que já existe não é duplicado."
      action={
        <Button size="sm" onClick={run} disabled={running || !file}>
          <Upload className="size-4" /> {running ? "Importando…" : "Importar"}
        </Button>
      }
    >
      <div className="surface flex flex-wrap items-center gap-3 p-3">
        <Input
          type="file"
          accept=".jsonl,.json,.txt"
          className="h-9 max-w-xs"
          disabled={running}
          onChange={(e) => {
            setFile(e.target.files?.[0] ?? null);
            setFrom("1");
            setProgress(null);
            setErr(null);
          }}
        />
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          começar da linha
          <Input
            value={from}
            onChange={(e) => setFrom(e.target.value.replace(/\D/g, ""))}
            className="h-8 w-20"
            inputMode="numeric"
            disabled={running}
          />
        </label>
      </div>
      {progress && (
        <div className="surface mt-2 space-y-2 p-3 text-sm">
          <div className="h-2 overflow-hidden rounded-full bg-muted">
            <div
              className="h-full bg-primary transition-all"
              style={{
                width: `${Math.min(100, (progress.done / Math.max(progress.total, 1)) * 100)}%`,
              }}
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <span>
              {count(progress.done)} de {count(progress.total)} linhas
            </span>
            {Object.entries(progress.counts).map(([k, v]) => (
              <Pill
                key={k}
                tone={
                  k === "importado"
                    ? "success"
                    : k === "erro" || k === "inválido" || k === "não reconhecido"
                      ? "danger"
                      : "muted"
                }
              >
                {k}: {count(v)}
              </Pill>
            ))}
          </div>
          {progress.errors.length > 0 && (
            <details className="text-xs">
              <summary className="cursor-pointer text-muted-foreground">
                {progress.errors.length} linha(s) com problema (ficam na Fila de erros)
              </summary>
              <ul className="mt-1 space-y-0.5">
                {progress.errors.slice(0, 50).map((e) => (
                  <li key={`${e.line}-${e.error}`}>
                    linha {e.line}: {e.error}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
      {err && <p className="mt-2 rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger">{err}</p>}
    </Section>
  );
}

function ImportLegacy({ onDone }: { onDone: () => void }) {
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{ read: number; counts: Record<string, number> } | null>(
    null,
  );
  const [err, setErr] = useState<string | null>(null);

  async function run() {
    setRunning(true);
    setErr(null);
    const total = { read: 0, counts: {} as Record<string, number> };
    let offset = 0;
    try {
      for (;;) {
        const res = await fetch("/api/crm/admin/import-legacy", {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ offset }),
        });
        const body = (await res.json()) as {
          read: number;
          counts: Record<string, number>;
          next_offset: number;
          done: boolean;
          message?: string;
          error?: string;
        };
        if (!res.ok) throw new Error(body.message ?? body.error ?? `HTTP ${res.status}`);
        total.read += body.read;
        for (const [k, v] of Object.entries(body.counts))
          total.counts[k] = (total.counts[k] ?? 0) + v;
        setProgress({ ...total, counts: { ...total.counts } });
        offset = body.next_offset;
        if (body.done) break;
      }
      toast.success("Histórico importado", {
        description: `${total.read} webhook(s) lidos do analytics antigo.`,
      });
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setRunning(false);
    }
  }

  return (
    <Section
      title="Importar histórico do analytics antigo"
      description="Lê as vendas da B4you já guardadas no Supabase do analytics (variáveis VITE_SUPABASE_URL e VITE_SUPABASE_PUBLISHABLE_KEY) e traz as que faltam para o CRM. Pode rodar quantas vezes quiser: nada é duplicado e nenhum cliente recebe mensagem."
      action={
        <Button size="sm" onClick={run} disabled={running}>
          <Download className="size-4" /> {running ? "Importando…" : "Importar"}
        </Button>
      }
    >
      {progress && (
        <div className="surface flex flex-wrap gap-2 p-3 text-sm">
          <span>{count(progress.read)} lidos</span>
          {Object.entries(progress.counts).map(([k, v]) => (
            <Pill key={k} tone={k === "importado" ? "success" : k === "erro" ? "danger" : "muted"}>
              {STATUS_PT[k] ?? k}: {count(v)}
            </Pill>
          ))}
        </div>
      )}
      {err && <p className="mt-2 rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger">{err}</p>}
    </Section>
  );
}

interface CostRow {
  product_id: string | null;
  offer_id: string | null;
  name: string | null;
  product_name: string | null;
  offer_quantity: number | null;
  unit_cost: number | null;
  paid_sales: number;
}

function Costs({ isAdmin }: { isAdmin: boolean }) {
  const qc = useQueryClient();
  const { data, isLoading, error } = useCrm<CostRow[]>("crm_list_product_costs");
  const settings = useCrm<{ key: string; value: unknown }[]>("crm_list_settings");
  const tax = settings.data?.find((s) => s.key === "tax_rate_pct")?.value as
    number | null | undefined;
  const done = (msg: string) => {
    toast.success(msg, { description: "O lucro dos clientes foi recalculado." });
    void qc.invalidateQueries({ queryKey: ["crm"] });
  };
  const setCost = useMutation({
    mutationFn: (r: { product_id: string | null; offer_id: string | null; cost: string }) =>
      crmCall<number>("crm_set_product_cost", {
        p_product_id: r.offer_id ? null : r.product_id,
        p_offer_id: r.offer_id,
        p_unit_cost: r.cost.trim() === "" ? null : Number(r.cost.replace(",", ".")),
      }),
    onSuccess: () => done("Custo salvo"),
    onError: (e) => toast.error((e as Error).message),
  });
  const setTax = useMutation({
    mutationFn: (v: string) =>
      crmCall("crm_update_setting", {
        p_key: "tax_rate_pct",
        p_value: v.trim() === "" ? null : Number(v.replace(",", ".")),
      }),
    onSuccess: () => done("Alíquota salva"),
    onError: (e) => toast.error((e as Error).message),
  });
  const missing = (data ?? []).filter(
    (r) => !r.offer_id && r.unit_cost === null && r.paid_sales > 0,
  );

  return (
    <Section
      title="Custos e impostos"
      description="Custo do produto (CMV) por venda paga e alíquota sobre a receita líquida. Sem esses dados o lucro por cliente fica 'incompleto' — nada é estimado."
    >
      <div className="surface mb-3 grid gap-3 p-4 sm:grid-cols-[1fr_auto] sm:items-center">
        <div>
          <p className="text-sm font-medium">Impostos sobre a receita líquida</p>
          <p className="text-[11px] text-muted-foreground">
            {tax === null || tax === undefined ? "Ainda não definido." : `Atual: ${tax}%`} Ex.:
            Simples Nacional na sua faixa.
          </p>
        </div>
        <CostInput
          key={String(tax)}
          initial={tax ?? null}
          suffix="%"
          disabled={!isAdmin}
          onSave={(v) => setTax.mutate(v)}
        />
      </div>
      <ApiErrorBox error={error} />
      {isLoading ? (
        <Loading rows={3} />
      ) : !data?.length ? (
        <Empty>Nenhum produto recebido ainda.</Empty>
      ) : (
        <>
          {missing.length > 0 && (
            <p className="mb-2 text-xs text-warning">
              {missing.length} produto(s) vendido(s) sem custo: o lucro desses clientes fica
              incompleto.
            </p>
          )}
          <div className="surface divide-y divide-border">
            {data.map((r) => (
              <div
                key={`${r.product_id}:${r.offer_id}`}
                className={`grid gap-2 p-3 sm:grid-cols-[1fr_auto] sm:items-center ${r.offer_id ? "pl-8" : ""}`}
              >
                <div>
                  <p className="text-sm font-medium">
                    {r.offer_id ? `Oferta: ${r.name ?? r.offer_id}` : (r.name ?? r.product_id)}
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    {r.offer_id
                      ? `opcional: substitui o custo do produto${r.offer_quantity ? ` × ${r.offer_quantity} un.` : ""}`
                      : "custo por unidade"}{" "}
                    · {count(r.paid_sales)} venda(s) paga(s)
                  </p>
                </div>
                <CostInput
                  initial={r.unit_cost}
                  prefix="R$"
                  disabled={!isAdmin}
                  onSave={(cost) =>
                    setCost.mutate({ product_id: r.product_id, offer_id: r.offer_id, cost })
                  }
                />
              </div>
            ))}
          </div>
        </>
      )}
    </Section>
  );
}

function CostInput({
  initial,
  prefix,
  suffix,
  disabled,
  onSave,
}: {
  initial: number | null;
  prefix?: string;
  suffix?: string;
  disabled: boolean;
  onSave: (v: string) => void;
}) {
  const start = initial === null ? "" : String(initial);
  const [v, setV] = useState(start);
  return (
    <div className="flex items-center gap-2">
      {prefix && <span className="text-xs text-muted-foreground">{prefix}</span>}
      <Input
        className="h-8 w-28"
        inputMode="decimal"
        value={v}
        placeholder="—"
        disabled={disabled}
        onChange={(e) => setV(e.target.value)}
      />
      {suffix && <span className="text-xs text-muted-foreground">{suffix}</span>}
      {!disabled && (
        <Button
          size="sm"
          variant="outline"
          className="h-8"
          disabled={v === start}
          onClick={() => onSave(v)}
        >
          Salvar
        </Button>
      )}
    </div>
  );
}

function SpendImport({ rows, onDone }: { rows: number; onDone: () => void }) {
  const [csv, setCsv] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => {
      const lines = csv.trim().split(/\r?\n/).filter(Boolean);
      const header =
        lines
          .shift()
          ?.split(/[;,]/)
          .map((h) => h.trim().toLowerCase()) ?? [];
      for (const h of ["date", "source", "spend"])
        if (!header.includes(h)) throw new Error(`Coluna obrigatória ausente: ${h}`);
      const out = lines.map((l, i) => {
        const cells = l.split(/[;,]/).map((c) => c.trim());
        const row = Object.fromEntries(header.map((h, j) => [h, cells[j] ?? ""]));
        if (!/^\d{4}-\d{2}-\d{2}$/.test(row["date"] ?? ""))
          throw new Error(`Linha ${i + 2}: data deve ser AAAA-MM-DD`);
        return {
          date: row["date"],
          source: row["source"],
          campaign: row["campaign"] ?? "",
          creative: row["creative"] ?? "",
          spend: Number(String(row["spend"]).replace(",", ".")),
          clicks: row["clicks"] ? Number(row["clicks"]) : null,
          impressions: row["impressions"] ? Number(row["impressions"]) : null,
        };
      });
      return crmCall<number>("crm_import_marketing_spend", { p_rows: out });
    },
    onSuccess: (n) => {
      toast.success(`${n} linha(s) de investimento importadas`);
      setCsv("");
      onDone();
    },
    onError: (e) => setErr((e as Error).message),
  });
  return (
    <Section
      title="Investimento em mídia"
      description={`Necessário para CAC e LTV/CAC (a B4you não envia custo). ${count(rows)} linha(s) importadas. Reenviar o mesmo dia/origem/campanha/criativo substitui o valor.`}
    >
      <Textarea
        rows={5}
        value={csv}
        onChange={(e) => setCsv(e.target.value)}
        placeholder={
          "date,source,campaign,creative,spend,clicks,impressions\n2026-09-01,facebook,camp_x,criativo_y,150.00,320,12000"
        }
        className="font-mono text-xs"
      />
      {err && <p className="mt-2 rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger">{err}</p>}
      <Button
        size="sm"
        className="mt-2"
        disabled={!csv.trim() || save.isPending}
        onClick={() => {
          setErr(null);
          save.mutate();
        }}
      >
        <Upload className="size-4" /> Importar CSV
      </Button>
    </Section>
  );
}

const SETTING_PT: Record<string, string> = {
  activity_window_days: "Dias sem comprar até risco de churn",
  churn_after_days: "Dias sem comprar até cliente perdido",
  recent_days: "Janela de 'recente' (dias)",
  high_value_net_ltv: "LTV líquido de alto valor (R$)",
  due_grace_days: "Carência de cobrança (dias)",
  max_actions_per_customer_per_day: "Máx. de ações por cliente por dia",
  whatsapp_daily_limit: "WhatsApp oficial: máx. de pessoas por dia",
  whatsapp_share_1: "WhatsApp oficial: % das pessoas novas pelo número 1",
  whatsapp_share_2: "WhatsApp oficial: % das pessoas novas pelo número 2",
  high_frequency_orders_90d: "Pedidos em 90 dias p/ alta frequência",
  default_cycle_days: "Ciclo padrão de assinatura (dias)",
  value_tiers: "Faixas de valor (JSON)",
  quality_weights: "Pesos do score de qualidade (JSON)",
  cx_weights: "Pesos do CX score (JSON)",
  tax_rate_pct: "Impostos sobre a receita líquida (%)",
  report_timezone: "Fuso dos relatórios",
};

function Settings({ isAdmin }: { isAdmin: boolean }) {
  const qc = useQueryClient();
  const { data, isLoading } =
    useCrm<{ key: string; value: unknown; description: string | null }[]>("crm_list_settings");
  const save = useMutation({
    mutationFn: (s: { key: string; value: string }) => {
      let v: unknown;
      try {
        v = JSON.parse(s.value);
      } catch {
        throw new Error("Valor inválido (use número ou JSON).");
      }
      return crmCall("crm_update_setting", { p_key: s.key, p_value: v });
    },
    onSuccess: () => {
      toast.success("Configuração salva", {
        description: "Vale nos próximos cálculos; o worker reavalia os clientes.",
      });
      void qc.invalidateQueries({ queryKey: ["crm"] });
    },
    onError: (e) => toast.error((e as Error).message),
  });
  return (
    <Section
      title="Regras e limites"
      description="Usados por lifecycle, risco, score, segmentos e automações. Toda alteração fica no log de auditoria."
    >
      {isLoading ? (
        <Loading rows={2} />
      ) : (
        <div className="surface divide-y divide-border">
          {(data ?? [])
            .filter((s) => s.key !== "tax_rate_pct") // edited in "Custos e impostos"
            .map((s) => (
              <SettingRow
                key={s.key}
                k={s.key}
                value={s.value}
                desc={s.description}
                disabled={!isAdmin}
                onSave={(value) => save.mutate({ key: s.key, value })}
              />
            ))}
        </div>
      )}
    </Section>
  );
}

function SettingRow({
  k,
  value,
  desc,
  disabled,
  onSave,
}: {
  k: string;
  value: unknown;
  desc: string | null;
  disabled: boolean;
  onSave: (v: string) => void;
}) {
  const initial = JSON.stringify(value);
  const [v, setV] = useState(initial);
  const big = value !== null && typeof value === "object";
  return (
    <div className="grid gap-2 p-3 sm:grid-cols-[1fr_2fr_auto] sm:items-center">
      <div>
        <p className="text-sm font-medium">{SETTING_PT[k] ?? k}</p>
        <p className="text-[11px] text-muted-foreground">{desc}</p>
      </div>
      {big ? (
        <Textarea
          rows={3}
          value={v}
          disabled={disabled}
          onChange={(e) => setV(e.target.value)}
          className="font-mono text-xs"
        />
      ) : (
        <Input
          value={v}
          disabled={disabled}
          onChange={(e) => setV(e.target.value)}
          className="font-mono text-xs"
        />
      )}
      <Button
        size="sm"
        variant="outline"
        disabled={disabled || v === initial}
        onClick={() => onSave(v)}
      >
        Salvar
      </Button>
    </div>
  );
}
