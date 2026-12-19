import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Link2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useChannels } from "@/components/crm/channels";
import { useWaTemplates } from "@/components/crm/message-editor";
import { crmCall, useCrm } from "@/lib/crm-api";
import { altFromTemplate, bestTemplateMatch, type MetaTemplate } from "@/lib/crm-whatsapp";
import type { WhatsappContent } from "@/lib/crm-messages";

interface Row {
  key: string;
  name: string;
  channel: string;
  purpose: string;
  description: string | null;
  content: WhatsappContent;
  archived: boolean;
}

/**
 * "Ligar ao número 2": each WhatsApp message linked to an approved template of number 1 gets the
 * most similar approved template of the other number (by the text), with its variables carried
 * over in order. Shown for review before saving; messages already linked stay as they are.
 */
export function WaLinkNumbersButton() {
  const { data: ch } = useChannels();
  const others = (ch?.whatsapp?.others ?? []).filter((o) => o.templates && !o.error);
  if (!others.length) return null;
  return (
    <>
      {others.map((o) => (
        <LinkNumber key={o.key} number={o.key} />
      ))}
    </>
  );
}

function LinkNumber({ number }: { number: string }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [skip, setSkip] = useState<Set<string>>(new Set());
  const list = useCrm<Row[]>("crm_list_templates", { p_channel: "whatsapp" }, { enabled: open });
  const tpl = useWaTemplates(open, number);
  const plan = useMemo(() => {
    const rows = (list.data ?? []).filter((r) => !r.archived && r.content?.meta?.name);
    const pending = rows.filter((r) => !r.content.alt?.[number]?.meta?.name);
    const matches: { row: Row; template: MetaTemplate; score: number }[] = [];
    const none: Row[] = [];
    for (const r of pending) {
      const m = tpl.data ? bestTemplateMatch(r.content, tpl.data) : null;
      if (m) matches.push({ row: r, ...m });
      else none.push(r);
    }
    matches.sort((a, b) => a.score - b.score);
    return { linked: rows.length - pending.length, matches, none };
  }, [list.data, tpl.data, number]);
  const chosen = plan.matches.filter((m) => !skip.has(m.row.key));

  const apply = async () => {
    setBusy(true);
    let ok = 0;
    const failed: string[] = [];
    for (const m of chosen) {
      const c = m.row.content;
      const content = { ...c, alt: { ...(c.alt ?? {}), [number]: altFromTemplate(m.template, c) } };
      try {
        await crmCall("crm_upsert_template", {
          p_key: m.row.key,
          p_name: m.row.name,
          p_channel: m.row.channel,
          p_content: content,
          p_purpose: m.row.purpose,
          p_description: m.row.description,
        });
        ok++;
      } catch (e) {
        failed.push(`${m.row.name}: ${(e as Error).message}`);
      }
    }
    setBusy(false);
    void qc.invalidateQueries({ queryKey: ["crm"] });
    if (failed.length)
      toast.error(`${failed.length} mensagem(ns) não salvaram`, { description: failed.join("; ") });
    if (ok)
      toast.success(`${ok} mensagem(ns) ligadas ao número ${number}`, {
        description: "Confira as variáveis em cada uma se quiser; os fluxos já dividem o envio.",
      });
    setOpen(false);
  };

  const loading = list.isLoading || tpl.isLoading;
  return (
    <>
      <Button
        variant="outline"
        onClick={() => {
          setSkip(new Set());
          setOpen(true);
        }}
      >
        <Link2 className="size-4" /> Ligar ao número {number}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>Ligar as mensagens ao WhatsApp número {number}</DialogTitle>
            <DialogDescription>
              Cada número tem os seus modelos aprovados. Para cada mensagem, o CRM achou o modelo do
              número {number} com o texto mais parecido; as variáveis vão na mesma ordem. Desmarque
              o que não estiver certo. Mensagem sem modelo no número {number} continua saindo só
              pelo número 1.
            </DialogDescription>
          </DialogHeader>
          {loading ? (
            <p className="text-sm text-muted-foreground">Comparando os modelos…</p>
          ) : tpl.error ? (
            <p className="text-sm text-destructive">{(tpl.error as Error).message}</p>
          ) : (
            <div className="space-y-4 text-sm">
              {plan.linked > 0 && (
                <p className="text-muted-foreground">
                  {plan.linked} mensagem(ns) já ligadas ao número {number} ficam como estão.
                </p>
              )}
              {plan.matches.length === 0 ? (
                <p className="text-muted-foreground">Nenhuma mensagem nova para ligar.</p>
              ) : (
                <ul className="divide-y divide-border rounded-lg border border-border">
                  {plan.matches.map((m) => {
                    const on = !skip.has(m.row.key);
                    return (
                      <li key={m.row.key} className="flex items-start gap-3 p-3">
                        <input
                          type="checkbox"
                          className="mt-1"
                          checked={on}
                          onChange={() =>
                            setSkip((s) => {
                              const n = new Set(s);
                              if (on) n.add(m.row.key);
                              else n.delete(m.row.key);
                              return n;
                            })
                          }
                          aria-label={`Ligar ${m.row.name}`}
                        />
                        <div className="min-w-0 flex-1">
                          <p className="font-medium">{m.row.name}</p>
                          <p className="text-xs text-muted-foreground">
                            {m.row.content.meta?.name} → <b>{m.template.name}</b> ·{" "}
                            <span className={m.score < 0.8 ? "text-amber-600" : ""}>
                              texto {Math.round(m.score * 100)}% parecido
                            </span>
                          </p>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
              {plan.none.length > 0 && (
                <details className="text-xs text-muted-foreground">
                  <summary className="cursor-pointer">
                    {plan.none.length} sem modelo parecido no número {number} (saem só pelo número
                    1)
                  </summary>
                  <ul className="mt-2 space-y-1">
                    {plan.none.map((r) => (
                      <li key={r.key}>
                        {r.name} <span className="font-mono">({r.content.meta?.name})</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Fechar
            </Button>
            {chosen.length > 0 && (
              <Button onClick={() => void apply()} disabled={busy}>
                {busy ? "Salvando…" : `Ligar ${chosen.length} mensagem(ns)`}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
