// Website traffic for the CRM (Peter, 11 Dec 2026): reads SEA's Google Analytics 4
// property through the Analytics Data API and returns a small summary.
//
//   POST { days: 7 | 28 | 90 }  (staff JWT)
//   -> { configured, totals, previous, daily[], pages[], sources[], cities[], devices[] }
//
// Needs two function secrets, set by Peter in the Supabase dashboard:
//   GA_SERVICE_ACCOUNT_JSON  the JSON key of a Google service account that has
//                            Viewer access on the GA4 property
//   GA_PROPERTY_ID           the numeric GA4 property id (Admin > Property details)
// Without them it answers { configured: false } and the CRM shows the setup steps.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

const b64url = (buf: ArrayBuffer | Uint8Array) => {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const enc = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));

// Service account -> OAuth access token (JWT bearer grant, RS256 signed here).
async function googleToken(sa: { client_email: string; private_key: string }) {
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({
    iss: sa.client_email, scope: "https://www.googleapis.com/auth/analytics.readonly",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
  })}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${b64url(sig)}` }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error(`Google sign in failed: ${j.error_description || j.error || r.status}`);
  return j.access_token as string;
}

// deno-lint-ignore no-explicit-any
type Report = { rows?: any[] };
async function runReport(token: string, property: string, body: unknown): Promise<Report> {
  const r = await fetch(`https://analyticsdata.googleapis.com/v1beta/properties/${property}:runReport`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j?.error?.message || `Analytics error ${r.status}`);
  return j;
}
const num = (v: unknown) => Number(v || 0);
const METRICS = ["activeUsers", "sessions", "screenPageViews", "keyEvents", "engagementRate", "averageSessionDuration"];

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u } = await supabase.auth.getUser(jwt);
    if (!u?.user) return json({ error: "Sign in again" }, 401);
    const { data: prof } = await supabase.from("profiles").select("role").eq("id", u.user.id).maybeSingle();
    if (!prof?.role) return json({ error: "Not allowed" }, 403);

    const raw = Deno.env.get("GA_SERVICE_ACCOUNT_JSON");
    const property = (Deno.env.get("GA_PROPERTY_ID") || "").replace(/\D/g, "");
    if (!raw || !property) return json({ configured: false });
    const sa = JSON.parse(raw);

    const body = await req.json().catch(() => ({}));
    const days = [7, 28, 90].includes(Number(body?.days)) ? Number(body.days) : 28;
    const cur = { startDate: `${days}daysAgo`, endDate: "today" };
    const prev = { startDate: `${days * 2}daysAgo`, endDate: `${days + 1}daysAgo` };
    const token = await googleToken(sa);
    const top = (dim: string, metric: string, limit = 10) => runReport(token, property, {
      dateRanges: [cur], dimensions: [{ name: dim }], metrics: [{ name: metric }, { name: "keyEvents" }],
      orderBys: [{ metric: { metricName: metric }, desc: true }], limit,
    });

    const [tot, daily, pages, sources, cities, devices] = await Promise.all([
      runReport(token, property, { dateRanges: [cur, prev], metrics: METRICS.map((name) => ({ name })) }),
      runReport(token, property, { dateRanges: [cur], dimensions: [{ name: "date" }], metrics: [{ name: "activeUsers" }, { name: "sessions" }], orderBys: [{ dimension: { dimensionName: "date" } }], limit: 100 }),
      top("pagePath", "screenPageViews", 15),
      top("sessionDefaultChannelGroup", "sessions", 10),
      top("city", "activeUsers", 10),
      top("deviceCategory", "activeUsers", 5),
    ]);

    // With two date ranges, each row carries a dateRange dimension value.
    const pick = (which: string) => {
      const row = (tot.rows || []).find((r) => (r.dimensionValues?.[0]?.value || "date_range_0") === which) || (which === "date_range_0" ? tot.rows?.[0] : null);
      const o: Record<string, number> = {};
      METRICS.forEach((m, i) => { o[m] = num(row?.metricValues?.[i]?.value); });
      return o;
    };
    const rows = (r: Report) => (r.rows || []).map((x) => ({ name: x.dimensionValues[0].value, value: num(x.metricValues[0].value), enquiries: num(x.metricValues[1]?.value) }));

    return json({
      configured: true, days,
      totals: pick("date_range_0"), previous: pick("date_range_1"),
      daily: (daily.rows || []).map((x) => ({ date: x.dimensionValues[0].value, users: num(x.metricValues[0].value), sessions: num(x.metricValues[1].value) })),
      pages: rows(pages), sources: rows(sources), cities: rows(cities), devices: rows(devices),
    });
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
