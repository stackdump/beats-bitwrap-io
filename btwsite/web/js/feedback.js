// The Feedback modal: a <dialog> opened from the menu (never on the main screen). Signed-in people send a bug, a
// request or anything else to BeatScript, choose what to attach, agree to the terms once, and see what became of what
// they sent. Built with DOM calls (util.h); nothing from the server is ever HTML. Loaded when first opened.

import { h } from './util.js';
import { describeError } from './errors.js';
import { localKeyInfo, signEd25519 } from './auth.js';
import { KINDS, ATTACHMENTS, CONSENT_TEXT, MAX_TEXT, defaultTicks, available, buildSubmit, formProblem, statusLabel, signingMessage } from './feedback-model.js';

let dlg = null;

/** Open the modal for `app` (main.js's App). One at a time; Esc or Close shuts it and gives the focus back. */
export function openFeedback(app, opener) {
  if (dlg && dlg.open) return;
  dlg = h('dialog', { class: 'fb-dialog', 'aria-labelledby': 'fb-title' });
  document.body.append(dlg);
  dlg.addEventListener('close', () => {
    dlg.remove();
    dlg = null;
    if (opener && opener.getClientRects().length) opener.focus();
    else if (app.el && app.el['btn-menu']) app.el['btn-menu'].focus();
  });
  render(app, { kind: 'bug', text: '', ticks: defaultTicks(), consented: false, mine: null, consent: null, status: null, busy: false });
  dlg.showModal();
  if (app.user) load(app);
}

async function load(app) {
  try {
    const r = await app.api.feedbackList();
    patch(app, { mine: r.feedback || [], consent: r.consent || null });
  } catch (e) {
    patch(app, { mine: [], status: { kind: 'err', text: describeError(e).title } });
  }
}

let st = null;
function patch(app, p) {
  st = { ...st, ...p };
  if (dlg) render(app, st);
}

function render(app, s) {
  st = s;
  const head = h('div', { class: 'fb-head' },
    h('h2', { id: 'fb-title' }, 'Feedback to BeatScript'),
    h('button', { type: 'button', class: 'tb tb-sm', 'aria-label': 'Close', onclick: () => dlg.close() }, '✕'));
  if (!app.user) {
    dlg.replaceChildren(head, h('div', { class: 'fb-body' },
      h('p', { class: 'note' }, 'Sign in to send BeatScript a bug, a request or anything else. Feedback is not taken anonymously.'),
      h('button', { type: 'button', class: 'tb primary', onclick: () => { dlg.close(); app.panel('user'); } }, 'Sign in')));
    return;
  }
  const focusId = document.activeElement && document.activeElement.id;
  const needConsent = !(s.consent && s.consent.accepted);
  const avail = available({ cid: app.cid, text: app.editor && app.editor.text, report: app.report, version: app.info && app.info.version, userAgent: globalThis.navigator && navigator.userAgent });

  const kinds = h('div', { class: 'seg fb-kinds', role: 'radiogroup', 'aria-label': 'Kind' },
    ...KINDS.map(([k, label]) => h('button', { type: 'button', role: 'radio', id: `fb-kind-${k}`, 'aria-checked': String(s.kind === k), onclick: () => patch(app, { kind: k }) }, label)));
  const text = h('textarea', { id: 'fb-text', maxlength: String(MAX_TEXT), rows: '6', placeholder: s.kind === 'bug' ? 'What happened, and what you expected' : 'What you would like', 'aria-label': 'Your feedback' });
  text.value = s.text;
  text.addEventListener('input', () => { st.text = text.value; count.textContent = `${text.value.length} / ${MAX_TEXT}`; });
  const count = h('span', { class: 'note fb-count' }, `${s.text.length} / ${MAX_TEXT}`);

  const atts = h('fieldset', { class: 'fb-atts' }, h('legend', {}, 'Attach'),
    ...ATTACHMENTS.map((a) => {
      const has = avail[a.key] != null && avail[a.key] !== '';
      const box = h('input', { type: 'checkbox', id: `fb-att-${a.key}`, disabled: !has });
      box.checked = has && !!s.ticks[a.key];
      box.addEventListener('change', () => { st.ticks = { ...st.ticks, [a.key]: box.checked }; });
      return h('label', { class: 'fb-check' }, box, ` ${a.label}`, has ? '' : h('span', { class: 'note' }, ' (none now)'));
    }));

  const consent = needConsent ? (() => {
    const box = h('input', { type: 'checkbox', id: 'fb-consent' });
    box.checked = !!s.consented;
    box.addEventListener('change', () => { st.consented = box.checked; });
    return h('label', { class: 'fb-check fb-consent' }, box, ` ${CONSENT_TEXT}`);
  })() : h('p', { class: 'note' }, 'Released CC0; may be read by automated build tools. A request, not code.');

  const status = h('div', { role: 'status', class: s.status ? `fb-status ${s.status.kind}` : 'fb-status' }, s.status ? s.status.text : '');
  const send = h('button', { type: 'button', class: 'tb primary', id: 'fb-send', disabled: s.busy, onclick: () => submit(app, needConsent, avail) }, s.busy ? 'Sending…' : 'Send');

  const mine = h('section', { class: 'fb-mine', 'aria-label': 'Your feedback' }, h('h3', {}, 'Your feedback'),
    s.mine == null ? h('p', { class: 'note' }, 'Loading…')
      : !s.mine.length ? h('p', { class: 'note' }, 'Nothing sent yet.')
        : h('ul', {}, ...s.mine.slice(0, 50).map((r) => h('li', {},
          h('span', { class: `fb-badge ${r.status}` }, statusLabel(r)), ' ',
          h('span', { class: 'note' }, `${r.kind} · ${String(r.created_at || '').slice(0, 10)}`),
          h('div', { class: 'fb-row-text' }, String(r.text || '').slice(0, 200))))));

  dlg.replaceChildren(head, h('div', { class: 'fb-body' }, kinds, text, count, atts, consent, h('div', { class: 'fb-actions' }, send, status), mine));
  const f = focusId && dlg.querySelector(`#${focusId}`);
  (f || text).focus({ preventScroll: true });
}

async function submit(app, needConsent, avail) {
  const problem = formProblem({ kind: st.kind, text: st.text, needConsent, consented: st.consented });
  if (problem) return patch(app, { status: { kind: 'err', text: problem } });
  const body = buildSubmit({ kind: st.kind, text: st.text, ticks: st.ticks, avail, acceptConsent: needConsent && st.consented });
  // signed with the browser key when the account is that key (a wallet would have to ask, so it is not used here)
  const u = app.user;
  const k = localKeyInfo();
  if (u && u.kind === 'ed25519' && k && u.id === `ed25519:${k}`) {
    try { body.signature = await signEd25519(await signingMessage(u.id, body)); } catch { /* unsigned is fine */ }
  }
  patch(app, { busy: true, status: null });
  try {
    const row = await app.api.feedbackSubmit(body);
    patch(app, { busy: false, text: '', consented: false, ticks: defaultTicks(), consent: { ...(st.consent || {}), accepted: true }, mine: [row, ...(st.mine || [])], status: { kind: 'ok', text: 'Thank you: BeatScript has it. Its status shows below.' } });
  } catch (e) {
    if (e && e.code === 'consent_required') patch(app, { busy: false, consent: { accepted: false }, status: { kind: 'err', text: 'Tick the box to agree to the terms first.' } });
    else patch(app, { busy: false, status: { kind: 'err', text: describeError(e).title } });
  }
}
