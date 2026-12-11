// Public forms endpoint (no auth).
//   GET  ?slug=...   -> returns the form definition for rendering
//   POST { slug, data, page_url, referrer, src, attribution } -> processes a
//        submission into a Lead or a Support ticket, with source tracking.
//        `attribution` (ad click id, UTMs, landing page) is saved on the lead.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-website-secret",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

// Attach uploaded files (base64 data URLs from the public form) to a record.
// Routed through this function so the private `attachments` bucket is written
// with the service role — the browser never gets storage write access.
// deno-lint-ignore no-explicit-any
async function attachFiles(supabase: any, files: any[], subjectType: string, subjectId: string) {
  if (!Array.isArray(files)) return;
  for (const f of files.slice(0, 8)) {
    try {
      const b64 = String(f?.dataBase64 || "").split(",").pop() || "";
      if (!b64) continue;
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      if (bytes.length > 15 * 1024 * 1024) continue; // 15 MB cap per file
      const safe = String(f?.name || "upload").replace(/[^\w.\-]+/g, "_").slice(0, 80) || "upload";
      const path = `${subjectType}/${subjectId}/${crypto.randomUUID()}-${safe}`;
      const type = f?.type || "application/octet-stream";
      const { error: upErr } = await supabase.storage.from("attachments")
        .upload(path, new Blob([bytes], { type }), { contentType: type, upsert: false });
      if (upErr) continue;
      await supabase.from("attachments").insert({
        subject_type: subjectType, subject_id: subjectId,
        file_name: f?.name || safe, file_path: path,
        mime_type: type, size_bytes: bytes.length, source: "form",
      });
    } catch { /* skip a bad file, keep the lead */ }
  }
}

// Project scope on a lead. Mirror of src/lib/projectScope.js (a test pins the
// two lists together). The website's "Service Required" answers are mapped to
// the CRM's scope keys so both sides speak one list. A field still mapped to
// the old venue_type target is read as the scope too.
const SCOPE_KEYS = new Set(["new_construction", "remodel", "addition", "adu", "kitchen", "bathroom", "other"]);
const WEBSITE_SERVICE_TO_SCOPE: Record<string, string> = {
  "bathroom remodel": "bathroom",
  "kitchen remodel": "kitchen",
  "home or room addition": "addition",
  "full home remodel": "remodel",
  "new construction": "new_construction",
  "adu": "adu",
  "other": "other",
};
function scopeFromWebsite(text: unknown): string | null {
  const t = String(text ?? "").trim().toLowerCase();
  if (!t) return null;
  if (SCOPE_KEYS.has(t)) return t;
  if (WEBSITE_SERVICE_TO_SCOPE[t]) return WEBSITE_SERVICE_TO_SCOPE[t];
  if (/\bkitchen\b/.test(t)) return "kitchen";
  if (/\bbath/.test(t)) return "bathroom";
  if (/\badu\b/.test(t)) return "adu";
  if (/\baddition\b/.test(t)) return "addition";
  if (/\bnew (construction|build)\b/.test(t)) return "new_construction";
  if (/\bremodel/.test(t)) return "remodel";
  return "other";
}

// Ad attribution from the website (migration 090): the Google Ads click id, the
// UTMs, the first landing page and when. Only these keys are ever written.
const ATTRIBUTION_TEXT = ["gclid", "gbraid", "wbraid", "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "landing_page", "referrer"];
function attributionColumns(a: unknown, fallbackReferrer: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const src = (a && typeof a === "object" ? a : {}) as Record<string, unknown>;
  for (const k of ATTRIBUTION_TEXT) {
    const v = String(src[k] ?? "").trim().slice(0, 500);
    if (v) out[k] = v;
  }
  if (!out.referrer && typeof fallbackReferrer === "string" && fallbackReferrer.trim()) out.referrer = fallbackReferrer.trim().slice(0, 500);
  const t = Date.parse(String(src.first_touch_at ?? ""));
  if (!Number.isNaN(t)) out.first_touch_at = new Date(t).toISOString();
  return out;
}

// Spam block list lookup. Emails lower case; phones by their last 10 digits (see SQL 093).
// Any lookup error lets the form through: a real customer must never be lost.
async function isBlockedSpam(supabase: any, email: string | null, phone: string | null): Promise<boolean> {
  const e = (email || "").trim().toLowerCase();
  const digits = (phone || "").replace(/\D/g, "");
  const p = digits.length >= 7 ? digits.slice(-10) : "";
  const ors: string[] = [];
  if (e) ors.push(`and(kind.eq.email,value.eq.${JSON.stringify(e)})`);
  if (p) ors.push(`and(kind.eq.phone,value.eq.${p})`);
  if (!ors.length) return false;
  try {
    const { data, error } = await supabase.from("spam_blocks").select("id").or(ors.join(",")).limit(1);
    return !error && !!data?.length;
  } catch { return false; }
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  try {
    // ---- GET: return the public form definition ----
    if (req.method === "GET") {
      const url = new URL(req.url);
      const slug = url.searchParams.get("slug");
      if (!slug) return json({ error: "Missing slug" }, 400);

      const { data: form } = await supabase
        .from("forms")
        .select("name, description, destination, source_tag, fields, settings, enabled")
        .eq("slug", slug)
        .maybeSingle();

      if (!form) return json({ error: "Form not found" }, 404);
      if (!form.enabled) return json({ error: "This form is no longer active." }, 410);
      const { data: s } = await supabase.from("support_settings").select("logo_url, business_name, recaptcha_site_key").eq("id", 1).maybeSingle();
      return json({ form, branding: { logo_url: s?.logo_url || null, business_name: s?.business_name || null, recaptcha_site_key: s?.recaptcha_site_key || null } });
    }

    // ---- POST: process a submission ----
    if (req.method === "POST") {
      const body = await req.json();
      const { slug, data = {}, files = [], page_url = null, referrer = null, src = null } = body;
      if (!slug) return json({ error: "Missing slug" }, 400);

      const { data: form } = await supabase
        .from("forms")
        .select("*")
        .eq("slug", slug)
        .maybeSingle();
      if (!form) return json({ error: "Form not found" }, 404);
      if (!form.enabled) return json({ error: "This form is no longer active." }, 410);

      // Spam protection — verify the reCAPTCHA v2 token when a secret is set.
      // The new website posts from its own server (honeypot + rate limit done
      // there) and proves it with a shared secret, so its short forms need no
      // checkbox. Everything else still passes reCAPTCHA.
      // The secret lives in server_settings (migration 091: service role only,
      // no browser or signed in user can read it). A function secret named
      // WEBSITE_FORMS_SECRET works too.
      const sentSecret = req.headers.get("x-website-secret") || "";
      let trustedWebsite = false;
      if (sentSecret.length >= 24) {
        const envSecret = Deno.env.get("WEBSITE_FORMS_SECRET");
        if (envSecret && sentSecret === envSecret) trustedWebsite = true;
        else {
          const { data: row } = await supabase.from("server_settings").select("value").eq("key", "website_forms_secret").maybeSingle();
          trustedWebsite = !!row?.value && row.value === sentSecret;
        }
      }
      const rcSecret = Deno.env.get("RECAPTCHA_SECRET_KEY");
      if (rcSecret && !trustedWebsite) {
        const rres = await fetch("https://www.google.com/recaptcha/api/siteverify", {
          method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ secret: rcSecret, response: String(body.recaptcha_token || "") }),
        });
        const rjson = await rres.json().catch(() => ({}));
        if (!rjson.success) return json({ error: "reCAPTCHA check failed — please try again." }, 400);
      }

      // Validate required fields
      for (const f of form.fields || []) {
        if (f.required && !String(data[f.key] ?? "").trim()) {
          return json({ error: `Please fill in "${f.label}".` }, 422);
        }
      }

      // Map submitted values to known CRM fields via each field's maps_to.
      const mapped: Record<string, string> = {};
      const extras: string[] = [];
      for (const f of form.fields || []) {
        const val = String(data[f.key] ?? "").trim();
        if (!val) continue;
        if (f.maps_to && f.maps_to !== "none") {
          mapped[f.maps_to] = val;
        } else {
          extras.push(`${f.label}: ${val}`);
        }
      }

      const sourceTag = (src || form.source_tag || (form.destination === "support" ? "web_form" : "website")) as string;
      const extrasNote = extras.length ? `\n\n--- Form details ---\n${extras.join("\n")}` : "";
      const pageNote = page_url ? `\n(Submitted from: ${page_url})` : "";

      const submission: Record<string, unknown> = {
        form_id: form.id, data, source_tag: sourceTag, page_url, referrer, status: "processed",
      };

      // Resolve / create contact
      let contactId: string | null = null;
      const email = mapped.email || null;
      const phone = mapped.phone || null;

      // Spam block list (SEA, 11 Dec 2026): an email or phone deleted as spam before is
      // dropped quietly. The sender sees the normal thank you, so they do not try again.
      if (await isBlockedSpam(supabase, email, phone)) {
        return json({
          success: true,
          message: form.settings?.success_message || "Thanks — we'll be in touch shortly.",
          redirect_url: form.settings?.redirect_url || null,
        });
      }
      if (email || phone) {
        let q = supabase.from("contacts").select("id").limit(1);
        if (email) q = q.ilike("email", email);
        else q = q.eq("phone", phone);
        const { data: existing } = await q;
        if (existing && existing.length) {
          contactId = existing[0].id;
        } else {
          const { data: c } = await supabase.from("contacts").insert({
            first_name: mapped.first_name || null,
            last_name: mapped.last_name || null,
            email, phone,
            job_title: mapped.job_title || null,
            source: sourceTag,
          }).select("id").single();
          contactId = c?.id || null;
        }
      }

      // Resolve / create company (by name)
      let companyId: string | null = null;
      if (mapped.company_name) {
        const { data: existing } = await supabase.from("companies").select("id").ilike("name", mapped.company_name).limit(1);
        if (existing && existing.length) companyId = existing[0].id;
        else {
          const { data: co } = await supabase.from("companies").insert({
            name: mapped.company_name,
            domain: mapped.company_domain || null,
            city: mapped.company_city || null,
          }).select("id").single();
          companyId = co?.id || null;
        }
        if (companyId && contactId) {
          await supabase.from("associations").insert({
            from_type: "contact", from_id: contactId, to_type: "company", to_id: companyId, label: "primary_contact",
          });
        }
      }

      // Resolve / create location. Enterprise forms give a company + location
      // name; homeowner lead forms give just an address — create a location
      // either way so the full address (street/city/state/zip) is captured and
      // linked to the lead. company_id may be null (contact-centric).
      let locationId: string | null = null;
      const hasAddress = !!(mapped.location_address || mapped.location_city || mapped.location_state || mapped.location_postcode);
      if (mapped.location_name && companyId) {
        const { data: existingLoc } = await supabase.from("locations")
          .select("id").eq("company_id", companyId).ilike("name", mapped.location_name).limit(1);
        if (existingLoc && existingLoc.length) locationId = existingLoc[0].id;
        else {
          const { data: loc } = await supabase.from("locations").insert({
            name: mapped.location_name, company_id: companyId,
            address: mapped.location_address || null,
            city: mapped.location_city || null,
            state: mapped.location_state || null,
            postcode: mapped.location_postcode || null,
            status: "prospect",
          }).select("id").single();
          locationId = loc?.id || null;
        }
      } else if (hasAddress) {
        // Name the property after the property. Preferring the person's name
        // filled the Locations list with entries like "Peter Roberts" and
        // "Nicole Shea", which read as people rather than addresses and made it
        // look as though no location had been created at all.
        //
        // People type the city into the street field constantly ("57 B Sunshine
        // Ave Sausalito"), so the city is only appended when it isn't in there
        // already, and stray commas from part-filled forms are collapsed.
        const addr = (mapped.location_address || "").trim();
        const city = (mapped.location_city || "").trim();
        const tidy = (v: string) =>
          v.replace(/\s*,\s*/g, ", ").replace(/(?:,\s*){2,}/g, ", ").replace(/^[,\s]+|[,\s]+$/g, "").trim();
        const cityAlreadyThere = !!city && addr.toLowerCase().includes(city.toLowerCase());
        const fromAddress = tidy([addr, cityAlreadyThere ? "" : city].filter(Boolean).join(", "));
        const person = [mapped.first_name, mapped.last_name].filter(Boolean).join(" ");
        const locName = mapped.location_name
          || fromAddress
          || (person ? `${person} — property` : "")
          || "New lead";
        const { data: loc } = await supabase.from("locations").insert({
          name: locName, company_id: companyId,
          address: mapped.location_address || null,
          city: mapped.location_city || null,
          state: mapped.location_state || null,
          postcode: mapped.location_postcode || null,
          status: "prospect",
        }).select("id").single();
        locationId = loc?.id || null;
      }
      if (locationId && contactId) {
        await supabase.from("associations").insert({
          from_type: "contact", from_id: contactId, to_type: "location", to_id: locationId, label: "primary_contact",
        });
      }

      const personName = [mapped.first_name, mapped.last_name].filter(Boolean).join(" ");

      if (form.destination === "support") {
        // Create a support ticket (auto-assign trigger will route it)
        const ticketData: Record<string, unknown> = {
          subject: mapped.subject || `${form.name} submission${personName ? ` from ${personName}` : ""}`,
          description: (mapped.message || "") + extrasNote + pageNote,
          channel: "web",
          source: sourceTag,
          customer_email: email,
          customer_phone: phone,
          contact_id: contactId,
          priority: form.settings?.default_priority || "P2",
        };
        if (companyId) ticketData.company_id = companyId;

        const { data: ticket, error: tErr } = await supabase.from("tickets").insert(ticketData).select("id").single();
        if (tErr) {
          submission.status = "error"; submission.error = tErr.message;
          await supabase.from("form_submissions").insert(submission);
          return json({ error: "Could not create ticket" }, 500);
        }
        await supabase.from("stage_history").insert({ object_type: "ticket", object_id: ticket.id, from_stage: null, to_stage: "new" });
        await attachFiles(supabase, files, "ticket", ticket.id);
        if (contactId) {
          await supabase.from("associations").insert({
            from_type: "ticket", from_id: ticket.id, to_type: "contact", to_id: contactId, label: "primary_contact",
          });
        }
        if (locationId) {
          await supabase.from("associations").insert({
            from_type: "ticket", from_id: ticket.id, to_type: "location", to_id: locationId, label: "affected_location",
          });
        }
        submission.created_ticket_id = ticket.id;
        submission.created_contact_id = contactId;
        submission.created_company_id = companyId;
        await supabase.from("form_submissions").insert(submission);
      } else {
        // Create a lead
        const leadName = mapped.company_name || personName || email || form.name;
        const leadRow = {
          name: leadName,
          stage: "new_lead",
          source: sourceTag,
          company_id: companyId,
          contact_id: contactId,
          location_id: locationId,
          project_scope: scopeFromWebsite(mapped.project_scope || mapped.venue_type),
          priority: form.settings?.default_priority || "warm",
          notes: (mapped.message || "") + extrasNote + pageNote,
        };
        const attribution = attributionColumns(body.attribution, referrer);
        let { data: lead, error: lErr } = await supabase.from("leads").insert({ ...leadRow, ...attribution }).select("id").single();
        // Before migration 090 the columns are not there: keep the lead, drop the attribution.
        if (lErr && Object.keys(attribution).length) {
          ({ data: lead, error: lErr } = await supabase.from("leads").insert(leadRow).select("id").single());
        }
        if (lErr || !lead) {
          submission.status = "error"; submission.error = lErr?.message || "no lead returned";
          await supabase.from("form_submissions").insert(submission);
          return json({ error: "Could not create lead" }, 500);
        }
        await supabase.from("stage_history").insert({ object_type: "lead", object_id: lead.id, from_stage: null, to_stage: "new_lead" });
        await attachFiles(supabase, files, "lead", lead.id);
        submission.created_lead_id = lead.id;
        submission.created_contact_id = contactId;
        submission.created_company_id = companyId;
        await supabase.from("form_submissions").insert(submission);
      }

      return json({
        success: true,
        message: form.settings?.success_message || "Thanks — we'll be in touch shortly.",
        redirect_url: form.settings?.redirect_url || null,
      });
    }

    return json({ error: "Method not allowed" }, 405);
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
