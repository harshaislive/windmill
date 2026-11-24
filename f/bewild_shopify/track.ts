import { getOrder, trackSig } from "./lib";
import { timingSafeEqual } from "node:crypto";

// "Track order" button of the Bewild dispatch WhatsApp (bewild_order_dispatched_v1):
// GET https://flows.ops.beforest.co/api/r/bewild/track/<orderId>-<sig>  ->  302 to the courier tracking link
// (Delhivery etc.), or to the Shopify order status page when the fulfilment has no tracking URL. Harsha, 2026-11-24.

const FALLBACK = "https://bewild.life/";
const go = (url: string) => ({ windmill_status_code: 302, windmill_headers: { Location: url, "Cache-Control": "no-store" }, windmill_content_type: "text/plain", result: "" });

export async function preprocessor(event: any) {
  return { key: String(event?.params?.key ?? event?.query?.key ?? "") };
}

export async function main(key = "") {
  const m = /^(\d{5,20})-([a-f0-9]{12})$/.exec(key.trim());
  if (!m) return go(FALLBACK);
  const want = await trackSig(m[1]);
  if (!timingSafeEqual(Buffer.from(want), Buffer.from(m[2]))) return go(FALLBACK);
  try {
    const o = await getOrder(m[1]);
    const url = (o?.fulfillments ?? []).map((f: any) => f?.trackingInfo?.[0]?.url).find((u: any) => /^https:\/\//.test(String(u ?? "")));
    return go(url || o?.statusPageUrl || FALLBACK);
  } catch {
    return go(FALLBACK);
  }
}
