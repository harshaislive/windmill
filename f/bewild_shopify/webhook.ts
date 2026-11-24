import * as wmill from "windmill-client";
import { createHash } from "node:crypto";
import { sql, v, shopifyHmacOk } from "./lib";

// Shopify webhooks for the "Bewild Chatwoot" app (orders/create, fulfillments/create) -> stored once, then
// f/bewild_shopify/process_events sends the WhatsApp message. Shopify wants a 200 within 5 s and retries otherwise,
// so this only verifies the HMAC, stores the event and queues the worker. Harsha, 2026-11-24.

const reply = (status: number, result: string) => ({ windmill_status_code: status, windmill_content_type: "text/plain", result });

export async function preprocessor(event: any) {
  const h: Record<string, string> = {};
  for (const [k, val] of Object.entries(event?.headers ?? {})) h[k.toLowerCase()] = String(val);
  return {
    raw: typeof event?.raw_string === "string" ? event.raw_string : typeof event?.body === "string" ? event.body : JSON.stringify(event?.body ?? {}),
    hmac: h["x-shopify-hmac-sha256"] ?? "", topic: h["x-shopify-topic"] ?? "", webhook_id: h["x-shopify-webhook-id"] ?? h["x-shopify-event-id"] ?? "",
    shop: h["x-shopify-shop-domain"] ?? "",
  };
}

export async function main(raw = "", hmac = "", topic = "", webhook_id = "", shop = "") {
  if (Buffer.byteLength(raw) > 2_000_000) return reply(413, "too large");
  const secret = await v("f/bewild_shopify/app_client_secret");
  if (!secret) return reply(503, "not configured");
  if (!shopifyHmacOk(raw, hmac, secret)) return reply(401, "bad signature");
  let body: any; try { body = JSON.parse(raw); } catch { return reply(400, "bad json"); }

  const db = sql();
  await db`CREATE TABLE IF NOT EXISTS bewild_shopify_events (event_key text PRIMARY KEY, topic text NOT NULL, shop text,
    resource_id text, payload jsonb NOT NULL, received_at timestamptz NOT NULL DEFAULT now(), processed_at timestamptz, note text)`.execute();
  const key = webhook_id || createHash("sha256").update(raw).digest("hex");
  await db`INSERT INTO bewild_shopify_events (event_key, topic, shop, resource_id, payload)
    VALUES (${key}, ${topic}, ${shop}, ${String(body?.id ?? "")}, ${raw}::jsonb) ON CONFLICT DO NOTHING`.execute();
  await wmill.runScriptByPathAsync("f/bewild_shopify/process_events", {}).catch(() => undefined);
  return reply(200, "ok");
}
