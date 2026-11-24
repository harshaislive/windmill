import { createHmac, timingSafeEqual } from "node:crypto";
import { v, gql, waDigits, findContact, cw, CW_BASE, CW_INBOX, SHOP } from "./lib";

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

// Phone numbers Shopify has for this customer/order, best first, plus a display name.
async function phonesFor(resource: string, id: string) {
  if (resource === "order") {
    if (!/^gid:\/\/shopify\/Order\/\d+$/.test(id)) throw new Error("bad id");
    const d = await gql(`query($id: ID!) { order(id: $id) { name phone shippingAddress { firstName lastName phone } billingAddress { phone }
      customer { firstName lastName defaultPhoneNumber { phoneNumber } } } }`, { id });
    const o = d?.order ?? {};
    const name = [o.shippingAddress?.firstName, o.shippingAddress?.lastName].filter(Boolean).join(" ") || [o.customer?.firstName, o.customer?.lastName].filter(Boolean).join(" ");
    return { name, phones: [o.shippingAddress?.phone, o.billingAddress?.phone, o.phone, o.customer?.defaultPhoneNumber?.phoneNumber] };
  }
  if (!/^gid:\/\/shopify\/Customer\/\d+$/.test(id)) throw new Error("bad id");
  const d = await gql(`query($id: ID!) { customer(id: $id) { firstName lastName defaultPhoneNumber { phoneNumber } defaultAddress { phone }
    addresses(first: 5) { phone } orders(first: 3, reverse: true) { nodes { shippingAddress { phone } } } } }`, { id });
  const c = d?.customer ?? {};
  return { name: [c.firstName, c.lastName].filter(Boolean).join(" "),
    phones: [c.defaultPhoneNumber?.phoneNumber, c.defaultAddress?.phone, ...(c.addresses ?? []).map((a: any) => a?.phone),
      ...(c.orders?.nodes ?? []).map((o: any) => o?.shippingAddress?.phone)] };
}

async function locate(token: string, resource: string, id: string) {
  const { name, phones } = await phonesFor(resource, id);
  const was = [...new Set(phones.map(waDigits).filter(Boolean) as string[])];
  for (const wa of was) {
    const contact = await findContact(token, wa);
    if (!contact) continue;
    const convs = await cw(token, "GET", `/contacts/${contact.id}/conversations`);
    const conv = (convs.payload ?? []).filter((c: any) => c.inbox_id === CW_INBOX).sort((a: any, b: any) => b.id - a.id)[0];
    if (conv) return { name, wa, conversation_id: conv.id as number, phones: was };
  }
  return { name, wa: was[0] ?? null, conversation_id: null as number | null, phones: was };
}

function shape(m: any) {
  const who = m.message_type === 0 ? "customer" : m.message_type === 1 ? (/bot/i.test(m.sender_type ?? m.sender?.type ?? "") ? "assistant" : (m.sender?.name ?? "Bewild")) : null;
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
    if (!loc.wa) return json(200, { ...base, state: "no_phone", messages: [] });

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

    if (!loc.conversation_id) return json(200, { ...base, state: "no_chat", messages: [] });
    const msgs = ((await cw(token, "GET", `/conversations/${loc.conversation_id}/messages`)).payload ?? []) as any[];
    const lastIn = msgs.filter((m) => m.message_type === 0).map((m) => m.created_at).sort((a, b) => b - a)[0] ?? 0;
    return json(200, { ...base, state: "chat", conversation_id: loc.conversation_id,
      chatwoot_url: `${CW_BASE}/app/accounts/2/conversations/${loc.conversation_id}`,
      window_open: Date.now() / 1000 - lastIn < 24 * 3600, window_closes_at: lastIn ? lastIn + 24 * 3600 : null,
      messages: msgs.map(shape).filter(Boolean).slice(-25) });
  } catch (e: any) {
    return json(500, { error: String(e?.message ?? e).slice(0, 200) });
  }
}
