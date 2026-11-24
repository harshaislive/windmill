import * as wmill from "windmill-client";
import { sql, v, cw, getOrder, orderPhone, firstName, conversationFor, approvedTemplates, sendTemplate, trackSig, alertHarsha, CW_BASE, CW_INBOX } from "./lib";

// Sends Bewild order WhatsApp messages from stored Shopify webhooks (f/bewild_shopify/webhook), through Chatwoot
// inbox 2 so they show in the team inbox. Replaces Interakt's Shopify app (gone since 29 Oct 2026). Harsha, 2026-11-24.
//   orders/create        -> order_confirmation           ("Hello {{1}}, ... Your Order ID {{2}} has been successfully confirmed.")
//   fulfillments/create  -> bewild_order_dispatched_v1   (same text as dispatch_message; "Track order" -> f/bewild_shopify/track)
// One message per order per kind (bewild_shopify_wa_log). Old events (> 2 days) are skipped, never sent late.
// f/bewild_shopify/wa_mode: "off" = log only, "test" = only numbers in f/bewild_shopify/wa_test_allowlist, "live" = everyone.
// Problems email Harsha (at most every 6 h per kind); customers never get error messages.

const KINDS: Record<string, { kind: string; template: string }> = {
  "orders/create": { kind: "confirmation", template: "order_confirmation" },
  "fulfillments/create": { kind: "dispatch", template: "bewild_order_dispatched_v1" },
};

export async function main(dry_run = false, limit = 25) {
  const db = sql();
  await db`CREATE TABLE IF NOT EXISTS bewild_shopify_wa_log (order_id text NOT NULL, kind text NOT NULL, order_name text, phone text,
    template text, status text NOT NULL, detail text, chatwoot_conversation_id bigint, chatwoot_message_id bigint, wamid text,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (order_id, kind))`.execute();
  await db`CREATE TABLE IF NOT EXISTS bewild_shopify_events (event_key text PRIMARY KEY, topic text NOT NULL, shop text,
    resource_id text, payload jsonb NOT NULL, received_at timestamptz NOT NULL DEFAULT now(), processed_at timestamptz, note text)`.execute();

  const mode = (await v("f/bewild_shopify/wa_mode", "off")).toLowerCase();
  const allow = (await v("f/bewild_shopify/wa_test_allowlist")).split(/[,\s]+/).map((x) => x.replace(/\D/g, "")).filter(Boolean);
  const events = await db`SELECT event_key, topic, payload, received_at FROM bewild_shopify_events
    WHERE processed_at IS NULL AND received_at > now() - interval '3 days' ORDER BY received_at LIMIT ${limit}`.fetch() as any[];

  let token = "", templates: Awaited<ReturnType<typeof approvedTemplates>> | null = null, synced = false;
  const done = async (key: string, note: string) => { if (!dry_run) await db`UPDATE bewild_shopify_events SET processed_at = now(), note = ${note} WHERE event_key = ${key}`.execute(); };
  const out: any[] = [];

  for (const ev of events) {
    const spec = KINDS[ev.topic];
    if (!spec) { await done(ev.event_key, `ignored topic ${ev.topic}`); continue; }
    const p = typeof ev.payload === "string" ? JSON.parse(ev.payload) : ev.payload;
    const orderId = String(spec.kind === "dispatch" ? p.order_id : p.id);
    try {
      if (spec.kind === "dispatch" && p.status && p.status !== "success") { await done(ev.event_key, `fulfillment status ${p.status}`); continue; }
      const order = await getOrder(orderId);
      if (!order) { await done(ev.event_key, "order not found"); continue; }
      const ageH = (Date.now() - Date.parse(spec.kind === "dispatch" ? (p.created_at ?? ev.received_at) : order.createdAt)) / 3.6e6;
      if (ageH > 48) { await done(ev.event_key, `too old (${Math.round(ageH)} h)`); continue; }
      if (spec.kind === "confirmation" && order.cancelledAt) { await done(ev.event_key, "cancelled"); continue; }
      const wa = orderPhone(order);
      if (!wa) { await done(ev.event_key, "no usable phone"); out.push({ order: order.name, kind: spec.kind, status: "no_phone" }); continue; }
      if (mode === "off" || (mode !== "live" && !allow.includes(wa))) {
        await done(ev.event_key, `not sent: mode ${mode}`); out.push({ order: order.name, kind: spec.kind, status: `skipped_${mode}` }); continue;
      }
      if (!token) { token = await v("f/sales_tracker/chatwoot_api_token"); templates = await approvedTemplates(token); }
      let tpl = templates![spec.template];
      if (!tpl && !synced) {
        // Newly approved templates only reach Chatwoot after a sync; ask for one, then look again.
        synced = true;
        await cw(token, "POST", `/inboxes/${CW_INBOX}/sync_templates`).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 4000));
        templates = await approvedTemplates(token);
        tpl = templates[spec.template];
      }
      if (!tpl) {
        // Template not approved/synced yet: leave the event unprocessed so the next run retries (until it is 2 days old).
        await alertHarsha(`tpl:${spec.template}`, `Bewild order WhatsApp waiting: ${spec.template} not approved`,
          `${order.name}: the ${spec.kind} message is waiting because template ${spec.template} is not approved/synced in Chatwoot inbox 2.\n` +
          `It will go out automatically once it is (events older than 2 days are dropped).`).catch(() => undefined);
        out.push({ order: order.name, kind: spec.kind, status: "waiting_template" }); continue;
      }
      // Claim (order, kind) first, so retries and parallel runs never send twice.
      if (dry_run) { out.push({ order: order.name, kind: spec.kind, to: wa, template: spec.template, status: "dry_run" }); continue; }
      const claim: any = await db`INSERT INTO bewild_shopify_wa_log (order_id, kind, order_name, phone, template, status)
        VALUES (${orderId}, ${spec.kind}, ${order.name}, ${wa}, ${spec.template}, 'sending') ON CONFLICT DO NOTHING RETURNING order_id`.fetchOne();
      if (!claim) { await done(ev.event_key, "already sent for this order"); continue; }

      const name = firstName(order);
      const convId = await conversationFor(token, wa, [order.shippingAddress?.firstName, order.shippingAddress?.lastName].filter(Boolean).join(" ") || name);
      const button = spec.kind === "dispatch" ? `${orderId}-${await trackSig(orderId)}` : undefined;
      const res = await sendTemplate(token, convId!, { name: spec.template, ...tpl }, [name, order.name], button);
      await db`UPDATE bewild_shopify_wa_log SET status = ${res.ok ? "sent" : "failed"}, detail = ${res.ok ? null : res.error},
        chatwoot_conversation_id = ${convId}, chatwoot_message_id = ${res.message_id}, wamid = ${res.wamid ?? null}, updated_at = now()
        WHERE order_id = ${orderId} AND kind = ${spec.kind}`.execute();
      await done(ev.event_key, res.ok ? "sent" : `failed: ${res.error}`);
      out.push({ order: order.name, kind: spec.kind, status: res.ok ? "sent" : "failed", error: res.ok ? undefined : res.error,
        chat: `${CW_BASE}/app/accounts/2/conversations/${convId}` });
    } catch (e: any) {
      const msg = String(e?.message ?? e).slice(0, 400);
      out.push({ event: ev.event_key, kind: spec.kind, status: "error", error: msg });
      // Leave unprocessed for a retry; tell Harsha once per 6 h.
      await alertHarsha(`err:${spec.kind}`, "Bewild order WhatsApp is failing",
        `f/bewild_shopify/process_events could not handle a ${ev.topic} event (order ${orderId}).\n\n${msg}\n\nIt retries every 5 minutes; customers are not told.`).catch(() => undefined);
    }
  }
  return { mode, events: events.length, results: out };
}
