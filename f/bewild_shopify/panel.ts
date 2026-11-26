import { createHmac, timingSafeEqual } from "node:crypto";
import { v, sql, gql, waDigits, findContact, cw, CW_BASE, CW_INBOX, SHOP } from "./lib";

// Backend for the "WhatsApp" panel on Shopify customer and order pages (extension whatsapp-chat in the
// "Bewild Chatwoot" app). POST https://flows.ops.beforest.co/api/r/bewild/shopify/panel, text/plain JSON body:
//   { id_token, action: "load" | "send", resource: "customer" | "order", id: "gid://shopify/Customer/…", text? }
// id_token = Shopify admin session token (HS256, signed with the app secret), so only staff inside the
// bewildproduce admin can use it. Reads and sends go through Chatwoot account 2 / inbox 2. Harsha, 2026-11-24.

const json = (status: number, body: unknown) => ({
  windmill_status_code: status, windmill_content_type: "application/json",
  windmill_headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" }, result: body,
});

export async function preprocessor(event: any) {
  return { raw: typeof event?.raw_string === "string" ? event.raw_string : typeof event?.body === "string" ? event.body : JSON.stringify(event?.body ?? {}) };
}

function b64url(s: string) { return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64"); }

async function verifySession(tok: string) {
  const [h, p, s] = String(tok ?? "").split(".");
  if (!h || !p || !s) throw new Error("no session");
  const header = JSON.parse(b64url(h).toString());
  if (header.alg !== "HS256") throw new Error("bad alg");
  const want = createHmac("sha256", await v("f/bewild_shopify/app_client_secret")).update(`${h}.${p}`).digest();
  const got = b64url(s);
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw new Error("bad signature");
  const c = JSON.parse(b64url(p).toString());
  const now = Date.now() / 1000;
  if (!(c.exp > now - 10) || (c.nbf && c.nbf > now + 10)) throw new Error("expired");
  if (c.aud !== (await v("f/bewild_shopify/app_client_id"))) throw new Error("wrong app");
  if (String(c.dest ?? "").replace(/^https:\/\//, "") !== SHOP) throw new Error("wrong shop");
  return c;
}

// Order fields the timeline needs.
const TL = `legacyResourceId name createdAt cancelledAt displayFulfillmentStatus
  fulfillments(first: 3) { createdAt displayStatus deliveredAt inTransitAt trackingInfo(first: 1) { company number url } }`;

// Phone numbers Shopify has for this customer/order, best first, plus a display name and recent orders.
async function phonesFor(resource: string, id: string) {
  if (resource === "order") {
    if (!/^gid:\/\/shopify\/Order\/\d+$/.test(id)) throw new Error("bad id");
    const d = await gql(`query($id: ID!) { order(id: $id) { ${TL} phone shippingAddress { firstName lastName phone } billingAddress { phone }
      customer { firstName lastName defaultPhoneNumber { phoneNumber } } } }`, { id });
    const o = d?.order ?? {};
    const name = [o.shippingAddress?.firstName, o.shippingAddress?.lastName].filter(Boolean).join(" ") || [o.customer?.firstName, o.customer?.lastName].filter(Boolean).join(" ");
    return { name, phones: [o.shippingAddress?.phone, o.billingAddress?.phone, o.phone, o.customer?.defaultPhoneNumber?.phoneNumber],
      orders: o.legacyResourceId ? [o] : [] };
  }
  if (!/^gid:\/\/shopify\/Customer\/\d+$/.test(id)) throw new Error("bad id");
  const d = await gql(`query($id: ID!) { customer(id: $id) { firstName lastName defaultPhoneNumber { phoneNumber } defaultAddress { phone }
    addresses(first: 5) { phone } orders(first: 3, reverse: true) { nodes { ${TL} shippingAddress { phone } } } } }`, { id });
  const c = d?.customer ?? {};
  return { name: [c.firstName, c.lastName].filter(Boolean).join(" "),
    phones: [c.defaultPhoneNumber?.phoneNumber, c.defaultAddress?.phone, ...(c.addresses ?? []).map((a: any) => a?.phone),
      ...(c.orders?.nodes ?? []).map((o: any) => o?.shippingAddress?.phone)], orders: c.orders?.nodes ?? [] };
}

async function locate(token: string, resource: string, id: string) {
  const { name, phones, orders } = await phonesFor(resource, id);
  const was = [...new Set(phones.map(waDigits).filter(Boolean) as string[])];
  for (const wa of was) {
    const contact = await findContact(token, wa);
    if (!contact) continue;
    const convs = await cw(token, "GET", `/contacts/${contact.id}/conversations`);
    const conv = (convs.payload ?? []).filter((c: any) => c.inbox_id === CW_INBOX).sort((a: any, b: any) => b.id - a.id)[0];
    if (conv) return { name, wa, conversation_id: conv.id as number, phones: was, orders };
  }
  return { name, wa: was[0] ?? null, conversation_id: null as number | null, phones: was, orders };
}

// One row per order: Ordered -> Confirmation WhatsApp -> Dispatched -> Dispatch WhatsApp -> Delivered.
// WhatsApp steps come from bewild_shopify_wa_log (sends since 24 Nov 2026) with the live status from Chatwoot;
// older messages are matched by order number in the chat; skipped sends show the reason from bewild_shopify_events.
type Step = { key: string; label: string; state: "done" | "pending" | "skipped" | "failed"; at: string | null; detail: string };
async function timeline(o: any, msgs: any[]) {
  const id = String(o.legacyResourceId);
  const db = sql();
  const log = await db`SELECT kind, status, detail, chatwoot_message_id, created_at FROM bewild_shopify_wa_log WHERE order_id = ${id}`.fetch().catch(() => []) as any[];
  const evs = await db`SELECT topic, note, received_at FROM bewild_shopify_events
    WHERE (topic = 'orders/create' AND resource_id = ${id}) OR (topic = 'fulfillments/create' AND payload->>'order_id' = ${id})
    ORDER BY received_at DESC`.fetch().catch(() => []) as any[];
  const byId = new Map(msgs.map((m) => [m.id, m]));
  const iso = (t: any) => (t == null ? null : typeof t === "number" ? new Date(t * 1000).toISOString() : new Date(t).toISOString());
  const ful = (o.fulfillments ?? []).filter(Boolean).sort((a: any, b: any) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const f0 = ful[0], ti = f0?.trackingInfo?.[0];

  const msgStep = (kind: "confirmation" | "dispatch", label: string, prereq: boolean): Step => {
    const row = log.find((r) => r.kind === kind);
    if (row) {
      const m = row.chatwoot_message_id ? byId.get(Number(row.chatwoot_message_id)) : null;
      const status = String(m?.status ?? row.status ?? "");
      const failed = status === "failed";
      return { key: kind, label, state: failed ? "failed" : row.status === "sending" ? "pending" : "done", at: iso(row.created_at),
        detail: failed ? `Failed${row.detail || m?.content_attributes?.external_error ? `: ${String(row.detail ?? m?.content_attributes?.external_error).slice(0, 80)}` : ""}` : status };
    }
    const re = kind === "confirmation" ? /confirm/i : /dispatch|shipped/i;
    const old = msgs.filter((m) => m.message_type === 1 && String(m.content ?? "").includes(o.name) && re.test(String(m.content ?? ""))).pop();
    if (old) return { key: kind, label, state: old.status === "failed" ? "failed" : "done", at: iso(old.created_at), detail: String(old.status ?? "sent") };
    const ev = evs.find((e) => e.topic === (kind === "confirmation" ? "orders/create" : "fulfillments/create"));
    if (ev && !ev.note) return { key: kind, label, state: "pending", at: null, detail: "Queued" };
    if (ev?.note) return { key: kind, label, state: "skipped", at: iso(ev.received_at), detail: `Not sent: ${String(ev.note).replace(/^not sent: /, "")}` };
    if (!prereq) return { key: kind, label, state: "pending", at: null, detail: "" };
    return { key: kind, label, state: "skipped", at: null, detail: Date.parse(o.createdAt) < Date.parse("2026-11-24") ? "No record (before 24 Nov 2026)" : "Not sent" };
  };

  // Three order steps; each carries the WhatsApp message tied to it (or says there is none).
  const conf = msgStep("confirmation", "Order confirmation", true);
  const disp = msgStep("dispatch", "Dispatch update", !!f0);
  const deliveredAt = ful.map((f: any) => f.deliveredAt).find(Boolean);
  const steps = [
    { key: "ordered", label: "Ordered", state: "done", at: o.createdAt, detail: o.name, wa: conf },
    f0 ? { key: "dispatched", label: "Dispatched", state: "done", at: f0.createdAt, detail: [ti?.company, ti?.number].filter(Boolean).join(" ") || "Fulfilled", wa: disp }
       : { key: "dispatched", label: "Dispatched", state: o.cancelledAt ? "skipped" : "pending", at: null, detail: o.cancelledAt ? "Cancelled" : "Not yet", wa: disp },
    deliveredAt || ful.some((f: any) => f.displayStatus === "DELIVERED")
      ? { key: "delivered", label: "Delivered", state: "done", at: deliveredAt ?? null, detail: "", wa: null }
      : { key: "delivered", label: "Delivered", state: "pending", at: null, wa: null,
          detail: f0 ? (f0.displayStatus && f0.displayStatus !== "FULFILLED" ? String(f0.displayStatus).toLowerCase().replace(/_/g, " ") : "Courier hasn't reported it to Shopify") : "" },
  ];
  return { name: o.name, cancelled: !!o.cancelledAt, tracking_url: ti?.url ?? null, steps };
}

function shape(m: any, auto: Set<number> = new Set()) {
  const who = m.message_type === 0 ? "customer" : m.message_type === 1 ? (auto.has(m.id) ? "auto"
    : /bot/i.test(m.sender_type ?? m.sender?.type ?? "") ? "assistant" : (m.sender?.name ?? "Bewild")) : null;
  if (!who || m.private) return null;
  const att = (m.attachments ?? []).map((a: any) => `[${a.file_type ?? "file"}]`).join(" ");
  return { id: m.id, who, text: [String(m.content ?? "").trim(), att].filter(Boolean).join(" "), at: m.created_at,
    status: m.message_type === 1 ? (m.status ?? "") : "" };
}

export async function main(raw = "") {
  let body: any;
  try { body = JSON.parse(raw || "{}"); } catch { return json(400, { error: "bad json" }); }
  try { await verifySession(body.id_token); } catch (e: any) { return json(401, { error: `not allowed (${e.message})` }); }
  const resource = body.resource === "order" ? "order" : "customer";
  const token = await v("f/sales_tracker/chatwoot_api_token");
  try {
    const loc = await locate(token, resource, String(body.id ?? ""));
    const base = { name: loc.name, phone: loc.wa ? `+${loc.wa}` : null, other_phones: loc.phones.slice(1).map((p) => `+${p}`) };
    const timelines = async (msgs: any[]) => Promise.all(loc.orders.filter((o: any) => o?.legacyResourceId).map((o: any) => timeline(o, msgs)));
    if (!loc.wa) return json(200, { ...base, state: "no_phone", messages: [], orders: await timelines([]) });

    if (body.action === "send") {
      const text = String(body.text ?? "").trim();
      if (!text || text.length > 4000) return json(400, { error: "empty or too long" });
      if (!loc.conversation_id) return json(409, { error: "This customer has not messaged Bewild on WhatsApp yet. Start with a template from Chatwoot." });
      const msgs = (await cw(token, "GET", `/conversations/${loc.conversation_id}/messages`)).payload ?? [];
      const lastIn = msgs.filter((m: any) => m.message_type === 0).map((m: any) => m.created_at).sort((a: number, b: number) => b - a)[0];
      if (!lastIn || Date.now() / 1000 - lastIn > 24 * 3600)
        return json(409, { error: "WhatsApp only allows free replies within 24 hours of the customer's last message. Send a template from Chatwoot instead." });
      const sent = await cw(token, "POST", `/conversations/${loc.conversation_id}/messages`, { content: text, message_type: "outgoing", private: false });
      return json(200, { ok: true, message: shape(sent) });
    }

    if (!loc.conversation_id) return json(200, { ...base, state: "no_chat", messages: [], orders: await timelines([]) });
    const msgs = ((await cw(token, "GET", `/conversations/${loc.conversation_id}/messages`)).payload ?? []) as any[];
    const lastIn = msgs.filter((m) => m.message_type === 0).map((m) => m.created_at).sort((a, b) => b - a)[0] ?? 0;
    // Messages this system sent (order confirmations/dispatch) go out under Harsha's Chatwoot token; label them as automatic.
    const autoRows = await sql()`SELECT chatwoot_message_id FROM bewild_shopify_wa_log WHERE chatwoot_conversation_id = ${loc.conversation_id}`.fetch().catch(() => []) as any[];
    const auto = new Set<number>(autoRows.map((r) => Number(r.chatwoot_message_id)).filter(Boolean));
    return json(200, { ...base, state: "chat", conversation_id: loc.conversation_id,
      chatwoot_url: `${CW_BASE}/app/accounts/2/conversations/${loc.conversation_id}`,
      window_open: Date.now() / 1000 - lastIn < 24 * 3600, window_closes_at: lastIn ? lastIn + 24 * 3600 : null,
      messages: msgs.map((m) => shape(m, auto)).filter(Boolean).slice(-25), orders: await timelines(msgs) });
  } catch (e: any) {
    return json(500, { error: String(e?.message ?? e).slice(0, 200) });
  }
}
