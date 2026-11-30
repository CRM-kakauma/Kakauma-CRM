/** WhatsApp inbox: calls to /api/crm/wa/* and their react-query hooks. */
import { useQuery } from "@tanstack/react-query";

export interface WaInstance {
  name: string;
  label: string;
  color: string;
  number: string | null;
  profile_name: string | null;
  state: string | null;
  unread: number;
  chats: number;
  /** the main number of the flows (EVOLUTION_INSTANCE): always sends them */
  flows?: boolean;
  /** this number also sends the flows' messages ("Usar nos envios dos fluxos") */
  send_flows?: boolean;
  error?: string;
}

export interface WaChat {
  chat_id: string;
  instance: string;
  remote_jid: string;
  phone: string | null;
  name: string | null;
  customer_id: string | null;
  customer_name: string | null;
  last_message_at: string | null;
  last_preview: string | null;
  last_from_me: boolean | null;
  last_status: string | null;
  unread: number;
  archived: boolean;
  temperature?: Temperature;
}

export type Temperature = "quente" | "morno" | "frio";

export interface WaSummary {
  orders: number;
  pots: number;
  spent: number;
  gross: number;
  avg_ticket: number | null;
  first_purchase_at: string | null;
  last_purchase_at: string | null;
  last_product: string | null;
  last_pots: number | null;
  days_since_purchase: number | null;
  refunds: number;
  products: { name: string; pots: number; n: number }[];
}

export interface WaBadges {
  temperature: Temperature;
  temperature_label: string;
  temperature_reason: string;
  tip: string | null;
  summary: Partial<WaSummary>;
  auto: {
    key: string;
    label: string;
    tone: "warning" | "info" | "success" | "danger";
    hint: string;
  }[];
  manual: string[];
}

export interface TemperatureConfig {
  hot_purchase_days: number;
  warm_purchase_days: number;
  hot_signal_days: number;
  warm_signal_days: number;
  quente: { label: string; tip: string };
  morno: { label: string; tip: string };
  frio: { label: string; tip: string };
}

export interface WaHistoryItem {
  at: string;
  kind: string;
  product: string | null;
  amount: number | null;
  pots: number | null;
  order_status: string | null;
  payment_method: string | null;
  carrier: string | null;
  tracking_code: string | null;
}

export const useWaTags = () =>
  useQuery({
    queryKey: ["wa", "tags"],
    queryFn: () =>
      waFetch<{ tags: string[]; temperature: TemperatureConfig | null; can_edit: boolean }>("tags"),
    staleTime: 60_000,
  });

export const useWaHistory = (chat: string | null, enabled: boolean) =>
  useQuery({
    queryKey: ["wa", "history", chat],
    queryFn: () =>
      waFetch<{ history: WaHistoryItem[] }>(`history?${new URLSearchParams({ chat: chat ?? "" })}`),
    enabled: !!chat && enabled,
    staleTime: 30_000,
  });

export interface WaChatDetail extends WaChat {
  badges?: WaBadges;
  customer_email: string | null;
  lifecycle_stage: string | null;
  customer_type: string | null;
  total_net_revenue: number | null;
  total_paid_orders: number | null;
  last_purchase_at: string | null;
  instance_label: string | null;
  instance_color: string | null;
}

export interface WaMessage {
  id: number;
  wa_id: string;
  from_me: boolean;
  type: string;
  body: string | null;
  media: {
    mimetype?: string | null;
    file_name?: string;
    seconds?: number;
    ptt?: boolean;
    quoted?: string;
    lat?: number;
    lng?: number;
    phone?: string;
    size?: number | null;
  } | null;
  status: string | null;
  sent_by: string | null;
  at: string;
}

export class WaError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function waFetch<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/crm/wa/${path}`, {
    method: body === undefined ? "GET" : "POST",
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok)
    throw new WaError(String(data["message"] ?? data["error"] ?? `Erro ${res.status}`), res.status);
  return data as T;
}

export const useWaInstances = () =>
  useQuery({
    queryKey: ["wa", "instances"],
    queryFn: () =>
      waFetch<{ instances: WaInstance[]; can_manage: boolean; can_delete: boolean }>("instances"),
    refetchInterval: 30_000,
    retry: false,
  });

export const useWaChats = (instance: string | null, q: string, filter: string) =>
  useQuery({
    queryKey: ["wa", "chats", instance, q, filter],
    queryFn: () =>
      waFetch<{ chats: WaChat[] }>(
        `chats?${new URLSearchParams({ instance: instance ?? "", q, filter })}`,
      ),
    enabled: !!instance,
    refetchInterval: 4_000,
    placeholderData: (prev) => prev,
  });

export const useWaMessages = (chat: string | null) =>
  useQuery({
    queryKey: ["wa", "messages", chat],
    queryFn: () =>
      waFetch<{ chat: WaChatDetail | null; messages: WaMessage[] }>(
        `messages?${new URLSearchParams({ chat: chat ?? "" })}`,
      ),
    enabled: !!chat,
    refetchInterval: 3_000,
  });

export const mediaUrl = (chat: string, waId: string) =>
  `/api/crm/wa/media?${new URLSearchParams({ chat, id: waId })}`;

/** File → base64 (without the data: prefix). */
export function fileToBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => reject(r.error ?? new Error("Não foi possível ler o arquivo"));
    r.readAsDataURL(file);
  });
}
