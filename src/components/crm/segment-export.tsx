import { useState } from "react";
import { toast } from "sonner";
import { Download, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { crmCall } from "@/lib/crm-api";
import { buildXlsx } from "@/lib/xlsx-write";
import { segmentRows, type SegmentMember } from "@/lib/crm-segment-export";
import { downloadBlob, fileSlug } from "@/lib/export-png";

/** "Exportar": everyone in the segment as an Excel file of its own. */
export function SegmentExportButton({ segment }: { segment: { key: string; name: string } }) {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const members = await crmCall<SegmentMember[]>("crm_segment_export", {
        p_segment: segment.key,
      });
      if (!members.length) {
        toast.info("Segmento vazio", { description: "Não há ninguém neste segmento agora." });
        return;
      }
      const xlsx = buildXlsx(segment.name, segmentRows(members));
      const date = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
      downloadBlob(
        new Blob([xlsx as BlobPart], {
          type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        }),
        `${fileSlug(segment.name)}-${date}.xlsx`,
      );
      const noPhone = members.filter((m) => !m.whatsapp && !m.telefone).length;
      toast.success(`${members.length.toLocaleString("pt-BR")} contato(s) exportados`, {
        description: noPhone
          ? `${noPhone.toLocaleString("pt-BR")} sem telefone (só e-mail).`
          : undefined,
      });
    } catch (e) {
      const msg = (e as Error).message;
      toast.error("Não foi possível exportar", {
        description: msg.includes("crm_segment_export")
          ? "Rode a atualização do Supabase (0059) para exportar segmentos."
          : msg,
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button
      size="icon"
      variant="ghost"
      className="size-8"
      onClick={() => void run()}
      disabled={busy}
      title="Exportar planilha (Excel) com nome, WhatsApp e e-mail"
      aria-label={`Exportar ${segment.name} para planilha`}
    >
      {busy ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
    </Button>
  );
}
