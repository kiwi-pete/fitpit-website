/* ============================================================
   Fit Pit — Gym Manager member sync
   ------------------------------------------------------------
   Shared helper used by api/submit-agreement.js. When a visitor
   completes the website membership wizard we create them as a
   member in the shared "Gym Manager" Supabase project (the same
   project/tables the live ops app at `gym-manager` reads/writes),
   so the new sign-up shows up in the gym's admin app.

   The member is created exactly the way the Gym Manager app's own
   "New Member → No, save as unpaid" flow creates one:
     - status 'active'  (this is the MemberStatus, NOT a paid flag;
                         inventing an 'unpaid' status would break the
                         ops app, whose type is only 'active'|'inactive')
     - NO payment transaction is recorded, so the app's derived
       "Paid" badge stays "Unpaid" until staff records a payment.
     - the signed agreement (terms + signature + photo ID) is built
       into a single PDF, uploaded to the shared `gym-manager`
       storage bucket, and attached via members.membershipAgreement.

   Before creating, we skip if this person is already a member: same first
   name AND the same email (case-insensitive) or phone (digits-normalised).
   A shared email or phone with a different first name is a different person.

   This module is intentionally additive and side-effect-safe:
   any failure here is caught by the caller and never blocks the
   visitor's confirmation or the existing email notification.

   Files starting with `_` are not exposed as Vercel routes.

   Env: SUPABASE_SERVICE_ROLE_KEY (required), SUPABASE_URL
   ============================================================ */

import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { randomUUID } from 'node:crypto';

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://lnxzqiydnpshaooflebs.supabase.co';
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const BUCKET = 'gym-manager';
const AGREEMENT_FOLDER = 'member-agreements';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isConfigured() {
  return !!SERVICE_KEY;
}

// ---- PostgREST (service role, server-side only) ----------------------------

async function sb(path, { method = 'GET', body, repr = false } = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: repr ? 'return=representation' : 'return=minimal',
    },
    body: body != null ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${await res.text()}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

// ---- term -> subscription tier mapping -------------------------------------
// The wizard offers: "2 Weeks ($50 USD)", "1 Month ($85 USD)", "3 Months ($230 USD)",
// "6 Months ($365 USD)", "1 Year ($605 USD)". These map to the shared
// settings.subscriptionTiers ids ("1".."4"). `months` is the real purchased
// duration taken from the wizard label (the ops app's "Yearly Pass" tier has
// durationMonths:1 in settings — a latent data quirk — so we trust the label
// for the customer's actual term and use the tier only for name/price snapshot).
const TERM_MAP = [
  // The 2-week pass is the app's "2 Weeks" tier (durationWeeks: 2).
  { re: /(2|two)\s*weeks?/i, tierId: 'tier-1786530548804', months: 0.5 },
  { re: /(year|annual|12\s*month)/i, tierId: '4', months: 12 },
  { re: /6\s*month/i, tierId: '3', months: 6 },
  { re: /3\s*month/i, tierId: '2', months: 3 },
  { re: /(1\s*month|monthly)/i, tierId: '1', months: 1 },
];

function mapTerm(term) {
  const t = String(term || '');
  for (const m of TERM_MAP) if (m.re.test(t)) return { tierId: m.tierId, months: m.months };
  return null;
}

// ---- duplicate detection ---------------------------------------------------

const normEmail = (e) => String(e || '').trim().toLowerCase();
const digitsOnly = (p) => String(p || '').replace(/\D/g, '');

function phonesMatch(a, b) {
  const x = digitsOnly(a);
  const y = digitsOnly(b);
  if (!x || !y) return false;
  if (x === y) return true;
  // Tolerate country-code / leading-zero differences by comparing the last 8
  // significant digits when both numbers are long enough.
  if (x.length >= 8 && y.length >= 8 && x.slice(-8) === y.slice(-8)) return true;
  return false;
}

// First word of a first name, lower-cased and without accents: "Mary Anne" -> "mary".
const firstWord = (s) =>
  String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase().split(/\s+/)[0] || '';

// Looks for this person among the existing members. A matching email or phone number alone
// doesn't make it the same person: couples, families and friends often share one phone or
// email. It is the same person only when the first name matches as well.
// Returns { existing: { id, name, matchedOn } | null, sharedWith: { id, name, matchedOn } | null }:
// `existing` = this person is already a member; `sharedWith` = someone else already uses
// this email or phone (the new member is still created; the email to the desk says so).
// The members table is small, so we fetch the minimal columns and compare in JS (handles
// phone normalisation that PostgREST can't express).
export async function findExistingMember(email, phone, firstName) {
  const wantEmail = normEmail(email);
  const wantFirst = firstWord(firstName);
  const rows = (await sb('members?select=id,name,firstName,email,phone')) || [];
  const contactMatch = (m) =>
    (wantEmail && normEmail(m.email) === wantEmail) ? 'email' : (phonesMatch(m.phone, phone) ? 'phone' : null);
  const sameFirst = (m) => !!wantFirst && firstWord(m.firstName || m.name) === wantFirst;

  let sharedWith = null;
  for (const m of rows) {
    const matchedOn = contactMatch(m);
    if (!matchedOn) continue;
    if (sameFirst(m)) return { existing: { id: m.id, name: m.name, matchedOn }, sharedWith: null };
    if (!sharedWith) sharedWith = { id: m.id, name: m.name, matchedOn };
  }
  return { existing: null, sharedWith };
}

// ---- agreement PDF ---------------------------------------------------------

function dataUrlToBuffer(dataUrl) {
  const s = String(dataUrl || '');
  const i = s.indexOf('base64,');
  return Buffer.from(i >= 0 ? s.slice(i + 7) : s, 'base64');
}

async function fetchBasePdf(baseUrl) {
  if (!baseUrl) return null;
  try {
    const res = await fetch(baseUrl, { signal: AbortSignal.timeout(8000) });
    if (res.ok) return new Uint8Array(await res.arrayBuffer());
  } catch (_) {
    /* fall back to a terms-less agreement page */
  }
  return null;
}

const A4 = [595.28, 841.89];

// Build a single PDF = canonical membership terms (fetched from the live site)
// + a "signed confirmation" page (member details + signature) + the uploaded
// photo ID appended as a page. Resilient: missing base terms or an
// un-embeddable ID degrade gracefully instead of throwing.
export async function buildAgreementPdf({ member, signature, idDoc, baseUrl }) {
  const baseBytes = await fetchBasePdf(baseUrl);
  let pdfDoc;
  if (baseBytes) {
    try {
      pdfDoc = await PDFDocument.load(baseBytes, { ignoreEncryption: true });
    } catch (_) {
      pdfDoc = await PDFDocument.create();
    }
  } else {
    pdfDoc = await PDFDocument.create();
  }

  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const fontItalic = await pdfDoc.embedFont(StandardFonts.HelveticaOblique);

  // ---- signed confirmation page ----
  const page = pdfDoc.addPage(A4);
  const { width, height } = page.getSize();
  const margin = 56;
  let y = height - margin;

  page.drawText('Fit Pit ZNZ — Membership Agreement', { x: margin, y, size: 18, font: fontBold, color: rgb(0.1, 0.1, 0.1) });
  y -= 26;
  page.drawText('Signed confirmation', { x: margin, y, size: 12, font: fontItalic, color: rgb(0.45, 0.45, 0.45) });
  y -= 34;

  page.drawText('Member details', { x: margin, y, size: 13, font: fontBold, color: rgb(0.1, 0.1, 0.1) });
  y -= 22;

  const detail = [
    ['Name', member.name],
    ['Email', member.email],
    ['Phone', member.phone],
    ['Membership term', member.term],
    ['Start date', member.startDateDisplay],
    ['Date of signing', member.signingDate],
  ];
  for (const [k, v] of detail) {
    page.drawText(`${k}:`, { x: margin, y, size: 11, font: fontBold, color: rgb(0.35, 0.35, 0.35) });
    page.drawText(String(v || '—'), { x: margin + 130, y, size: 11, font, color: rgb(0.1, 0.1, 0.1) });
    y -= 20;
  }
  y -= 12;

  page.drawText('By signing below, the member acknowledges that they have read and agree to the Fit Pit', {
    x: margin, y, size: 10, font, color: rgb(0.3, 0.3, 0.3),
  });
  y -= 14;
  page.drawText('membership terms and conditions set out in this document.', {
    x: margin, y, size: 10, font, color: rgb(0.3, 0.3, 0.3),
  });
  y -= 36;

  page.drawText('Signature', { x: margin, y, size: 13, font: fontBold, color: rgb(0.1, 0.1, 0.1) });
  y -= 20;

  if (signature && signature.type === 'draw' && signature.data) {
    try {
      const png = await pdfDoc.embedPng(dataUrlToBuffer(signature.data));
      const maxW = 240;
      const maxH = 90;
      const scale = Math.min(maxW / png.width, maxH / png.height, 1);
      const w = png.width * scale;
      const h = png.height * scale;
      page.drawImage(png, { x: margin, y: y - h, width: w, height: h });
      y -= h + 8;
    } catch (_) {
      page.drawText('[drawn signature could not be rendered]', { x: margin, y: y - 16, size: 10, font: fontItalic, color: rgb(0.6, 0, 0) });
      y -= 28;
    }
  } else if (signature && signature.type === 'type' && signature.data) {
    page.drawText(String(signature.data), { x: margin, y: y - 28, size: 26, font: fontItalic, color: rgb(0.12, 0.12, 0.32) });
    y -= 42;
  } else {
    y -= 30;
  }

  page.drawLine({ start: { x: margin, y }, end: { x: margin + 260, y }, thickness: 0.8, color: rgb(0.5, 0.5, 0.5) });
  y -= 14;
  page.drawText(`Signed electronically via fitpitznz.com${member.signingDate ? ` on ${member.signingDate}` : ''}.`, {
    x: margin, y, size: 9, font: fontItalic, color: rgb(0.45, 0.45, 0.45),
  });

  // ---- appended photo ID ----
  if (idDoc && idDoc.base64) {
    const ct = String(idDoc.mimeType || '').toLowerCase();
    const idBuf = dataUrlToBuffer(idDoc.base64);
    try {
      if (ct === 'application/pdf') {
        const idPdf = await PDFDocument.load(idBuf, { ignoreEncryption: true });
        const pages = await pdfDoc.copyPages(idPdf, idPdf.getPageIndices());
        pages.forEach((p) => pdfDoc.addPage(p));
      } else if (ct === 'image/png' || ct === 'image/jpeg' || ct === 'image/jpg') {
        const img = ct === 'image/png' ? await pdfDoc.embedPng(idBuf) : await pdfDoc.embedJpg(idBuf);
        const p = pdfDoc.addPage(A4);
        p.drawText('Government photo ID', { x: margin, y: A4[1] - margin, size: 13, font: fontBold, color: rgb(0.1, 0.1, 0.1) });
        const availW = A4[0] - margin * 2;
        const availH = A4[1] - margin - 100;
        const scale = Math.min(availW / img.width, availH / img.height, 1);
        const w = img.width * scale;
        const h = img.height * scale;
        p.drawImage(img, { x: (A4[0] - w) / 2, y: A4[1] - 90 - h, width: w, height: h });
      } else {
        const p = pdfDoc.addPage(A4);
        p.drawText('Government photo ID', { x: margin, y: A4[1] - margin, size: 13, font: fontBold, color: rgb(0.1, 0.1, 0.1) });
        p.drawText(`A photo ID (${idDoc.filename || 'file'}, ${ct || 'unknown type'}) was submitted with this`, { x: margin, y: A4[1] - margin - 34, size: 11, font });
        p.drawText('agreement but its format could not be embedded here. It was delivered by email.', { x: margin, y: A4[1] - margin - 52, size: 11, font });
      }
    } catch (_) {
      const p = pdfDoc.addPage(A4);
      p.drawText('Government photo ID', { x: margin, y: A4[1] - margin, size: 13, font: fontBold, color: rgb(0.1, 0.1, 0.1) });
      p.drawText('The submitted ID could not be embedded in this document. It was delivered by email.', { x: margin, y: A4[1] - margin - 34, size: 11, font });
    }
  }

  return pdfDoc.save();
}

// The photo ID on its own as well, in the same place and shape the Gym Manager app uses
// for an ID added at the desk (members.idDocument, `member-ids/` folder), so the profile's
// Government ID box and the member list's ID marker show it.
const ID_FOLDER = 'member-ids';
const ID_TYPES = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };

async function uploadIdDocument(idDoc, memberName) {
  if (!idDoc || !idDoc.base64) return null;
  const contentType = String(idDoc.mimeType || '').toLowerCase();
  const ext = ID_TYPES[contentType];
  if (!ext) return null;
  const safe = String(memberName || 'member').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40);
  const path = `${ID_FOLDER}/${Date.now()}_${safe}_id.${ext}`;
  const up = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${path}`, {
    method: 'POST',
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      'Content-Type': contentType,
      'x-upsert': 'true',
      'Cache-Control': 'private, max-age=31536000',
    },
    body: dataUrlToBuffer(idDoc.base64),
  });
  if (!up.ok) throw new Error(`ID upload failed: ${up.status} ${await up.text()}`);
  return {
    name: `Government ID - ${memberName}.${ext}`,
    url: `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${path}`,
    uploadedAt: new Date().toISOString(),
    contentType,
  };
}

async function uploadAgreement(bytes, memberName) {
  const safe = String(memberName || 'member').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40);
  const path = `${AGREEMENT_FOLDER}/${Date.now()}_${safe}.pdf`;
  const up = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${path}`, {
    method: 'POST',
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      'Content-Type': 'application/pdf',
      'x-upsert': 'true',
      'Cache-Control': 'private, max-age=31536000',
    },
    body: Buffer.from(bytes),
  });
  if (!up.ok) throw new Error(`agreement upload failed: ${up.status} ${await up.text()}`);
  return `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${path}`;
}

// ---- member creation -------------------------------------------------------

// Create the member as a PENDING, INACTIVE, UNPAID record — the gym admin
// activates it (and records the payment) only once the money is received.
//
// Why no membership period / expiry:
//   - In the ops app, a member's active status is DERIVED from expiryDate
//     (expiryDate >= now → "active"), so we leave expiryDate null → "inactive".
//   - The billing calendar/ledger renders any membershipHistory period (with
//     its pricePaid) as a paid block — which looked like "$85 paid" even with
//     no transaction. So we write NO period; the admin's "Renew / Add Payment"
//     flow creates the period + transaction at payment time.
//   - No transaction is created either way, so Financials stays untouched.
// The selected term and requested start date are preserved (tier + comments)
// so the admin knows what the member signed up for.
async function createUnpaidMember({ id: givenId, member, tier, agreement, idDocument }) {
  const id = givenId || randomUUID();
  const now = new Date().toISOString();

  const payload = {
    id,
    name: member.name,
    // The app's own form keeps first and last name separately; without these it splits the
    // full name at the first space ("Mary Anne" + "Smith" would read as "Mary" + "Anne Smith").
    firstName: member.firstName || null,
    lastName: member.lastName || null,
    email: member.email,
    phone: member.phone,
    gender: 'not-specified',
    tier: tier.tierId,
    status: 'inactive',
    joinDate: now,
    startDate: null,
    expiryDate: null,
    nextBillingDate: null,
    membershipHistory: [],
    membershipAgreement: agreement || null,
    idDocument: idDocument || null,
    comments: member.comment,
    inviteStatus: 'pending',
  };

  await sb('members', { method: 'POST', body: [payload] });
  return { id };
}

// ---- orchestrator ----------------------------------------------------------

// fields: the wizard payload (first_name,last_name,email,phone,membership_term,
//   membership_start_date,copy_of_id,signature,date_of_signing).
// baseUrl: absolute URL of the canonical terms PDF on the live site, used to
//   build the combined agreement. Optional (degrades to a terms-less page).
export async function syncMemberToGymManager(fields, baseUrl) {
  if (!isConfigured()) return { status: 'skipped', reason: 'not_configured' };

  const firstName = String(fields.first_name || '').trim().replace(/\s+/g, ' ');
  const lastName = String(fields.last_name || '').trim().replace(/\s+/g, ' ');
  const name = `${firstName} ${lastName}`.trim();
  const email = String(fields.email || '').trim();
  const phone = String(fields.phone || '').trim();

  const tier = mapTerm(fields.membership_term);
  if (!tier) return { status: 'skipped', reason: 'unknown_term', term: fields.membership_term };

  // 0) A re-send of a sign-up that already went through. The phone gives each sign-up its
  //    own id and re-sends the form when the connection drops before our reply reaches it;
  //    that id becomes the member's id, so a repeat is recognised here (or, if two copies
  //    race each other, by the insert below failing on the duplicate id).
  const submissionId = UUID_RE.test(String(fields.submission_id || '')) ? String(fields.submission_id).toLowerCase() : null;
  if (submissionId) {
    const sent = (await sb(`members?select=id&id=eq.${submissionId}`)) || [];
    if (sent.length) return { status: 'already_submitted', memberId: submissionId };
  }

  // 1) Duplicate guard — never create a second record for an existing member (same first
  //    name and same email or phone). Someone else sharing the email or phone is fine.
  const { existing, sharedWith } = await findExistingMember(email, phone, firstName);
  if (existing) {
    return { status: 'duplicate', memberId: existing.id, matchedOn: existing.matchedOn, name: existing.name };
  }

  const startDate = /^\d{4}-\d{2}-\d{2}$/.test(String(fields.membership_start_date || ''))
    ? fields.membership_start_date
    : new Date().toISOString().slice(0, 10);

  const hasId = !!(fields.copy_of_id && fields.copy_of_id.base64);
  const comment =
    `Self-registered via fitpitznz.com membership wizard — UNPAID / pending. ` +
    `Requested: ${fields.membership_term || 'membership'}, start ${startDate}. ` +
    `Use "Renew / Add Payment" to activate once payment is received.` +
    (hasId ? '' : ` NO PHOTO ID was uploaded — check their ID at the desk and add it to this profile.`);

  // 2) Build + upload the signed agreement PDF (resilient — a failure here
  //    must not stop the member from being created).
  let agreement = null;
  try {
    const pdfBytes = await buildAgreementPdf({
      member: {
        name,
        email,
        phone,
        term: fields.membership_term,
        startDateDisplay: startDate,
        signingDate: fields.date_of_signing,
      },
      signature: fields.signature,
      idDoc: fields.copy_of_id,
      baseUrl,
    });
    const url = await uploadAgreement(pdfBytes, name);
    agreement = { name: `Membership Agreement - ${name}.pdf`, url, uploadedAt: new Date().toISOString(), contentType: 'application/pdf' };
  } catch (err) {
    console.error('Gym Manager agreement build/upload failed:', err);
  }

  // 3) The photo ID on its own too (best-effort: it is inside the agreement PDF either way).
  let idDocument = null;
  try {
    idDocument = await uploadIdDocument(fields.copy_of_id, name);
  } catch (err) {
    console.error('Gym Manager ID upload failed:', err);
  }

  // 4) Create the member — pending, inactive, unpaid (no period, no transaction).
  let created;
  try {
    created = await createUnpaidMember({ id: submissionId, member: { name, firstName, lastName, email, phone, comment }, tier, agreement, idDocument });
  } catch (err) {
    // Two copies of the same sign-up arrived together and the other one got there first.
    if (submissionId && /-> 409|23505|duplicate key/i.test(String(err && err.message))) {
      return { status: 'already_submitted', memberId: submissionId };
    }
    throw err;
  }

  return {
    status: agreement ? 'created' : 'created_without_agreement',
    memberId: created.id,
    sharedWith,
    tier: tier.tierId,
    agreementUrl: agreement ? agreement.url : null,
  };
}
