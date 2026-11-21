// Feedback to BeatScript (docs/FEEDBACK.md in djrust-vevr-se): the pure part, tested in test/unit.mjs. What the
// modal sends, which attachments are on by default, the consent words, and the status words users see.

export const KINDS = [['bug', 'Bug'], ['request', 'Request'], ['other', 'Other']];
export const CONSENT_VERSION = 1;
export const CONSENT_TEXT = "Your feedback is released CC0 and may be read by automated build tools. It's a request, not code — we don't accept outside code.";
export const MAX_TEXT = 4000;

/** The attachments, in the order the modal lists them, and whether each is ticked to begin with. */
export const ATTACHMENTS = [
  { key: 'program_cid', label: 'The program’s CID', on: true },
  { key: 'app_version', label: 'The app version', on: true },
  { key: 'program_text', label: 'The program text', on: false },
  { key: 'diagnostics', label: 'The current problems (diagnostics)', on: false },
  { key: 'device_model', label: 'Your browser and device', on: false },
];

export const defaultTicks = () => Object.fromEntries(ATTACHMENTS.map((a) => [a.key, a.on]));

/**
 * What the page could attach now: {program_cid, app_version, program_text, diagnostics, device_model}, each
 * null when there is nothing. `s`: {cid, text, report, version, userAgent}.
 */
export function available(s = {}) {
  const diags = s.report && Array.isArray(s.report.diagnostics) && s.report.diagnostics.length ? s.report.diagnostics.slice(0, 50).map((d) => ({ severity: d.severity, line: d.line, col: d.col, message: d.message })) : null;
  return {
    program_cid: s.cid || null,
    app_version: `web${s.version ? ` ${s.version}` : ''}`.slice(0, 80),
    program_text: s.text && s.text.trim() ? s.text.slice(0, 16384) : null,
    diagnostics: diags,
    device_model: s.userAgent ? String(s.userAgent).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 80) : null,
  };
}

/** The POST /api/feedback body: only ticked attachments that have something in them. */
export function buildSubmit({ kind, text, ticks, avail, acceptConsent }) {
  const attachments = {};
  for (const a of ATTACHMENTS) {
    const v = avail ? avail[a.key] : null;
    if (ticks && ticks[a.key] && v != null && v !== '') attachments[a.key] = v;
  }
  const body = { kind, text: cleanText(text), attachments };
  if (acceptConsent) body.consent_version = CONSENT_VERSION;
  return body;
}

/** The text as the server keeps it (CRLF to LF, control characters but newline and tab dropped, trimmed). */
export const cleanText = (t) => String(t || '').replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').trim();

/** Why the form cannot be sent yet, or null. */
export function formProblem({ kind, text, needConsent, consented }) {
  if (!KINDS.some(([k]) => k === kind)) return 'Pick bug, request or other.';
  const t = String(text || '').trim();
  if (!t) return 'Say what happened, or what you would like.';
  if (t.length > MAX_TEXT) return `At most ${MAX_TEXT} characters (this is ${t.length}).`;
  if (needConsent && !consented) return 'Tick the box to agree to the terms first.';
  return null;
}

/** The words for a status, as the server gives them (status_label), with the same fallback the server uses. */
export function statusLabel(row) {
  if (row && row.status_label) return row.status_label;
  switch (row && row.status) {
    case 'triaged': return 'Read: queued for a build';
    case 'in-build': return 'In a candidate build';
    case 'shipped': return row.shipped_in ? `Shipped in ${row.shipped_in}` : 'Shipped';
    case 'wontfix': return 'Closed: not planned';
    default: return 'Received';
  }
}

/** JSON with every object's keys sorted and no whitespace (what a signature covers; the server's `canonical`). */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

/** The text a signed submission signs: `btw-feedback/1`, the account, the SHA-256 of the canonical body. */
export async function signingMessage(uid, body) {
  const canon = canonicalJson({ attachments: body.attachments || {}, kind: body.kind, text: body.text });
  const d = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(canon)));
  return `btw-feedback/1\naccount: ${uid}\nsha256: ${[...d].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}
