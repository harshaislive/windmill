import * as wmill from "windmill-client";
import nodemailer from "nodemailer";
import { createHmac, timingSafeEqual } from "node:crypto";

// Shared helpers for the "Bewild Chatwoot" Shopify app (Dev Dashboard app 95b03880…, installed on bewildproduce).
// Order WhatsApp messages and the Shopify customer/order chat panel both go through Chatwoot account 2, inbox 2
// (Bewild WhatsApp, +91 89779 45349, Meta messaging account "Bewild Direct" 1169546548881520), so every message
// shows in the team inbox. Harsha, 2026-11-24.

export const SHOP = "bewildproduce.myshopify.com";
export const API_VERSION = "2025-10";
export const CW_BASE = "https://chat.ops.beforest.co";
export const CW = `${CW_BASE}/api/v1/accounts/2`;
export const CW_INBOX = 2;

export const sql = () => wmill.datatable("main");
export const v = async (path: string, fallback = "") => String((await wmill.getVariable(path).catch(() => fallback)) ?? fallback).trim();

// ---------------------------------------------------------------- Shopify
// Dev Dashboard apps installed in the same organisation get 24 h tokens through the client-credentials grant.
// The token is cached in the datatable so each run does not ask for a new one.
export async function shopifyToken(): Promise<string> {
  const db = sql();
  await db`CREATE TABLE IF NOT EXISTS bewild_shopify_token (id int PRIMARY KEY, token text NOT NULL, expires_at timestamptz NOT NULL)`.execute();
  const row: any = await db`SELECT token FROM bewild_shopify_token WHERE id = 1 AND expires_at > now() + interval '10 minutes'`.fetchOne();
  if (row?.token) return row.token;
  const r = await fetch(`https://${SHOP}/admin/oauth/access_token`, {
    method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ client_id: await v("f/bewild_shopify/app_client_id"), client_secret: await v("f/bewild_shopify/app_client_secret"), grant_type: "client_credentials" }),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`Shopify token request failed: ${r.status} ${JSON.stringify(j).slice(0, 160)}`);
  const secs = Number(j.expires_in) > 0 ? Number(j.expires_in) : 86399;
  await db`INSERT INTO bewild_shopify_token (id, token, expires_at) VALUES (1, ${j.access_token}, now() + make_interval(secs => ${secs}))
    ON CONFLICT (id) DO UPDATE SET token = EXCLUDED.token, expires_at = EXCLUDED.expires_at`.execute();
  return j.access_token;
}

export async function gql(query: string, variables: Record<string, unknown> = {}) {
  const r = await fetch(`https://${SHOP}/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST", signal: AbortSignal.timeout(20000),
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": await shopifyToken() },
    body: JSON.stringify({ query, variables }),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || j.errors) throw new Error(`Shopify GraphQL ${r.status}: ${JSON.stringify(j.errors ?? j).slice(0, 300)}`);
  return j.data;
}

export const ORDER_FIELDS = `id legacyResourceId name createdAt cancelledAt test phone statusPageUrl
  shippingAddress { firstName lastName phone } billingAddress { firstName phone }
  customer { id firstName lastName defaultPhoneNumber { phoneNumber } }
  fulfillments(first: 5) { id createdAt status trackingInfo(first: 1) { company number url } }`;

export async function getOrder(orderId: string | number) {
  const d = await gql(`query($id: ID!) { order(id: $id) { ${ORDER_FIELDS} } }`, { id: `gid://shopify/Order/${orderId}` });
  return d?.order ?? null;
}

// Checks Shopify's X-Shopify-Hmac-Sha256 (base64 HMAC-SHA256 of the raw body, app client secret).
export function shopifyHmacOk(raw: string, header: string, secret: string) {
  if (!header || !secret) return false;
  const want = createHmac("sha256", secret).update(raw, "utf8").digest();
  const got = Buffer.from(header, "base64");
  return got.length === want.length && timingSafeEqual(got, want);
}

// ---------------------------------------------------------------- phones
// WhatsApp number as digits with country code. Shopify India checkouts store "+91 98…", "098…" or "98…".
export function waDigits(raw: unknown): string | null {
  let d = String(raw ?? "").replace(/\D/g, "");
  if (!d) return null;
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  if (d.length === 10 && /^[6-9]/.test(d)) return `91${d}`;
  if (d.length === 12 && d.startsWith("91") && /^[6-9]/.test(d.slice(2))) return d;
  if (d.length >= 11 && d.length <= 15 && !d.startsWith("0")) return d; // other countries, already with code
  return null;
}

export function orderPhone(o: any): string | null {
  return waDigits(o?.shippingAddress?.phone) ?? waDigits(o?.billingAddress?.phone) ?? waDigits(o?.phone)
    ?? waDigits(o?.customer?.defaultPhoneNumber?.phoneNumber);
}
export function firstName(o: any) {
  const n = String(o?.shippingAddress?.firstName || o?.customer?.firstName || o?.billingAddress?.firstName || "").trim();
  return n ? n.split(/\s+/)[0].replace(/^./, (c) => c.toUpperCase()) : "there";
}

// ---------------------------------------------------------------- Chatwoot
export async function cw(token: string, method: string, path: string, body?: unknown) {
  const res = await fetch(CW + path, { method, signal: AbortSignal.timeout(20000),
    headers: { api_access_token: token, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Chatwoot ${method} ${path.split("?")[0]} ${res.status}: ${JSON.stringify(json).slice(0, 160)}`);
  return json;
}

export async function findContact(token: string, wa: string) {
  const found = await cw(token, "GET", `/contacts/search?q=${encodeURIComponent(wa)}`);
  return (found.payload ?? []).find((c: any) => String(c.phone_number ?? "").replace(/\D/g, "") === wa) ?? null;
}

// The customer's conversation in the Bewild WhatsApp inbox (one per phone). Creates contact/conversation if missing.
export async function conversationFor(token: string, wa: string, name: string, create = true): Promise<number | null> {
  let contact = await findContact(token, wa);
  if (!contact) {
    if (!create) return null;
    const made = await cw(token, "POST", "/contacts", { inbox_id: CW_INBOX, name: name || `+${wa}`, phone_number: `+${wa}` });
    contact = made.payload?.contact ?? made.payload;
  }
  const convs = await cw(token, "GET", `/contacts/${contact.id}/conversations`);
  const conv = (convs.payload ?? []).filter((c: any) => c.inbox_id === CW_INBOX).sort((a: any, b: any) => b.id - a.id)[0];
  if (conv) return conv.id;
  if (!create) return null;
  const made = await cw(token, "POST", "/conversations", { inbox_id: CW_INBOX, contact_id: contact.id, source_id: wa, status: "resolved" });
  return made.id;
}

export async function approvedTemplates(token: string) {
  const inbox = await cw(token, "GET", `/inboxes/${CW_INBOX}`);
  const out: Record<string, { body: string; language: string; category: string }> = {};
  for (const t of inbox.message_templates ?? [])
    if (String(t.status).toLowerCase() === "approved")
      out[t.name] = { body: (t.components ?? []).find((c: any) => c.type === "BODY")?.text ?? "", language: t.language, category: t.category };
  return out;
}

// Sends one approved template through Chatwoot (so it appears in the chat) and waits briefly for Meta's answer.
export async function sendTemplate(token: string, conversationId: number, tpl: { name: string; body: string; language: string; category: string },
  bodyParams: string[], buttonParam?: string) {
  const msg = await cw(token, "POST", `/conversations/${conversationId}/messages`, {
    content: tpl.body.replace(/\{\{\s*(\d+)\s*\}\}/g, (m, n) => bodyParams[Number(n) - 1] ?? m), // Chatwoot runs Liquid on content
    message_type: "outgoing", private: false,
    template_params: { name: tpl.name, language: tpl.language, category: tpl.category,
      processed_params: { body: Object.fromEntries(bodyParams.map((x, i) => [String(i + 1), x])),
        ...(buttonParam ? { buttons: [{ type: "url", parameter: buttonParam }] } : {}) } },
  });
  for (let i = 0; i < 7; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const list = await cw(token, "GET", `/conversations/${conversationId}/messages?after=${msg.id - 1}`).catch(() => ({}));
    const m = (list.payload ?? []).find((x: any) => x.id === msg.id);
    if (m?.status === "failed") return { ok: false, message_id: msg.id, error: String(m.content_attributes?.external_error ?? "failed in Chatwoot") };
    if (m?.source_id) return { ok: true, message_id: msg.id, wamid: String(m.source_id) };
  }
  return { ok: true, message_id: msg.id, wamid: null as string | null };
}

// ---------------------------------------------------------------- track links
// Button suffix "<orderId>-<sig>": path characters only (Meta URL-encodes the {{1}} part), signed so order
// ids can't be guessed into someone else's order page.
export async function trackSig(orderId: string) {
  return createHmac("sha256", await v("f/bewild_shopify/app_client_secret")).update(`track:${orderId}`).digest("hex").slice(0, 12);
}

// ---------------------------------------------------------------- alerts (Harsha only, never customers)
export async function alertHarsha(key: string, subject: string, body: string) {
  const db = sql();
  await db`CREATE TABLE IF NOT EXISTS bewild_shopify_alerts (key text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())`.execute();
  const last: any = await db`SELECT at FROM bewild_shopify_alerts WHERE key = ${key} AND at > now() - interval '6 hours'`.fetchOne();
  if (last) return false;
  const pass = await v("f/old_leads_churn/community_gmail_app_password");
  const t = nodemailer.createTransport({ host: "smtp.gmail.com", port: 587, secure: false, requireTLS: true, auth: { user: "community@beforest.co", pass } });
  await t.sendMail({ from: "Bewild Shopify bot <community@beforest.co>", to: "harsha@beforest.co", subject, text: body });
  await db`INSERT INTO bewild_shopify_alerts (key) VALUES (${key}) ON CONFLICT (key) DO UPDATE SET at = now()`.execute();
  return true;
}
