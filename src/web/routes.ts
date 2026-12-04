import { Router } from "express";
import type { Request, Response, NextFunction } from "express";
import { assertPublicHost } from "../imap/hostCheck.js";
import { createCalendarAccount, getCalendarAccountsByUser, deleteCalendarAccount } from "../cal/accounts.js";
import { listCalendars, checkCalUrl } from "../cal/caldav.js";
import { getSendDailyLimit, getSendConfirm, getSendDelay, SEND_DELAY_MAX, getAccessLevel, setAccessLevel, ACCESS_LEVELS, type AccessLevel, setSetting, getAliases, setAliases, getFromName, setFromName, getSignatures, setSignatures, MAX_SIGNATURES } from "../settings.js";
import { suggestSignatureFromSent } from "../imap/signatureFromSent.js";
import { PROVIDERS, findProvider, type ProviderPreset } from "../imap/providers.js";
import { testConnection } from "../imap/testConnection.js";
import { verifyUser, getUserById, createUser, changePassword } from "../auth/users.js";
import { destroyUserSessions } from "../auth/sessionStore.js";
import { getAccountsByUser, getAccount, getAccountPassword, createAccount, updateAccount, deleteAccount } from "../imap/accounts.js";
import { closeConnection } from "../imap/client.js";
import { getDb } from "../db/database.js";
import { config } from "../config.js";
import { layout } from "./views/layout.js";
import { escapeHtml } from "./views/escapeHtml.js";
import { csrfField, verifyCsrf } from "./csrf.js";
import { rateLimit } from "./rateLimit.js";
import { sentLast24h } from "../mcp/sendBudget.js";
import { listOutbox, cancelQueued } from "../mcp/outbox.js";
import { listJobsForUser, controlJobById } from "../mcp/bulk.js";
import { listRulesForUser, activateRule, setRuleStateByUser } from "../mcp/rules.js";
import { receiptRowsForUser, receiptsCsv, receiptPdfs } from "../receipts/receipts.js";
import { ZipStream } from "../receipts/zip.js";
import { getHiddenSenders, setHiddenSenders, getAllowedRecipients, setAllowedRecipients, getMailboxOptions, setMailboxOptions } from "../settings.js";
import { takeAttachmentLink } from "../mcp/attachmentLinks.js";
import { portAllowed, IMAP_PORTS, SMTP_PORTS } from "../imap/hostCheck.js";
import { langOf, tr, setLangCookie, locale, type Lang, type T } from "./i18n.js";
import type { ImapAccount } from "../types.js";

const router = Router();

// No caching of any page that may contain personal data or CSRF tokens
router.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

/** Language and translate function of this request. */
function i18n(req: Request): { lang: Lang; t: T } {
  const lang = langOf(req);
  return { lang, t: tr(lang) };
}

/** layout() with the request's language and the current path for the DE/EN switch. */
function page(req: Request, title: string, body: string, username?: string, csrf = "", opts: { narrow?: boolean } = {}) {
  return layout(title, body, username, csrf, { ...opts, lang: langOf(req), path: req.originalUrl.split("?")[0] });
}

// Brute-force protection: per IP, and per IP+username
const loginLimiterIp = rateLimit({
  windowMs: 15 * 60 * 1000, max: 50,
  message: (req) => tr(langOf(req))("Zu viele Anmeldeversuche. Bitte später erneut versuchen.", "Too many sign-in attempts. Please try again later."),
});
const loginLimiterUser = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  key: (req) => `${req.ip}|${String(req.body?.username || "").toLowerCase()}`,
  message: (req) => tr(langOf(req))("Zu viele Anmeldeversuche für diesen Benutzer. Bitte in 15 Minuten erneut versuchen.", "Too many sign-in attempts for this user. Please try again in 15 minutes."),
});
const signupLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 10,
  message: (req) => tr(langOf(req))("Zu viele Registrierungen von dieser Adresse.", "Too many sign-ups from this address."),
});

/** Prevent session fixation: new session ID on every privilege change. */
function loginAs(req: Request, userId: string, done: (err?: any) => void) {
  const returnTo = req.session.returnTo;
  req.session.regenerate((err) => {
    if (err) return done(err);
    req.session.userId = userId;
    req.session.returnTo = returnTo;
    req.session.save(done);
  });
}

function safeReturnTo(returnTo: string | undefined): string {
  // Only same-site relative paths (no //host, no /\host)
  return returnTo && /^\/(?![\/\\])/.test(returnTo) && !/[\x00-\x1f]/.test(returnTo) ? returnTo : "/dashboard";
}

function str(v: unknown, max: number): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

const HOST_RE = /^(?=.{1,253}$)([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$|^\[?[0-9a-fA-F:.]+\]?$/;
const ADDR_RE = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

const notice = (kind: "error" | "success", text?: string) => (text ? `<div class="${kind}" role="status">${escapeHtml(text)}</div>` : "");

/** UTC "YYYY-MM-DD HH:MM:SS" or ISO → local date and time in CALENDAR_TZ. */
function fmtTime(lang: Lang, ts: string | null | undefined, withYear = false): string {
  if (!ts) return "";
  const d = new Date(/Z$|[+-]\d\d:?\d\d$/.test(ts) ? ts : ts.replace(" ", "T") + "Z");
  if (isNaN(d.getTime())) return escapeHtml(ts);
  return d.toLocaleString(locale(lang), {
    timeZone: process.env.CALENDAR_TZ || "Europe/Berlin", day: "2-digit", month: "2-digit", ...(withYear ? { year: "numeric" } : {}), hour: "2-digit", minute: "2-digit",
  });
}

const SCOPE_LABEL: Record<string, [string, string]> = {
  "mail:folders": ["Ordner", "Folders"],
  "mail:read": ["Lesen", "Read"],
  "mail:search": ["Suchen", "Search"],
  "mail:modify": ["Sortieren", "Organise"],
  "mail:draft": ["Entwürfe", "Drafts"],
  "mail:send": ["Senden", "Send"],
  "cal:read": ["Kalender lesen", "Read calendar"],
  "cal:write": ["Termine anlegen", "Create events"],
};

const TOOL_LABEL: Record<string, [string, string]> = {
  list_accounts: ["Postfächer abgefragt", "Listed mailboxes"],
  list_folders: ["Ordner gelesen", "Listed folders"],
  list_messages: ["Mails aufgelistet", "Listed mails"],
  read_message: ["Mail gelesen", "Read mail"],
  read_attachment: ["Anhang gelesen", "Read attachment"],
  search_messages: ["Gesucht", "Searched"],
  move_message: ["Verschoben", "Moved"],
  flag_message: ["Markiert", "Flagged"],
  unsubscribe: ["Abbestellt", "Unsubscribed"],
  create_draft: ["Entwurf angelegt", "Created draft"],
  send_draft: ["Senden angestoßen", "Send requested"],
  outbox_send: ["Gesendet (Postausgang)", "Sent (outbox)"],
  cancel_send: ["Senden zurückgenommen", "Send taken back"],
  list_outbox: ["Postausgang gelesen", "Read outbox"],
  get_thread: ["Verlauf gelesen", "Read conversation"],
  mailbox_inventory: ["Inventur gelesen", "Read inventory"],
  create_folder: ["Ordner angelegt", "Created folder"],
  preview_bulk_action: ["Massenaktion geprüft", "Previewed bulk action"],
  apply_bulk_action: ["Massenaktion gestartet", "Started bulk action"],
  list_jobs: ["Jobs gelesen", "Read jobs"],
  get_job: ["Job gelesen", "Read job"],
  control_job: ["Job gesteuert", "Controlled job"],
  undo_job: ["Rücknahme angestoßen", "Undo requested"],
  bulk_job_run: ["Massenaktion ausgeführt", "Bulk action ran"],
  bulk_undo_run: ["Rücknahme ausgeführt", "Undo ran"],
  list_rules: ["Regeln gelesen", "Read rules"],
  create_rule: ["Regel vorgeschlagen", "Proposed rule"],
  update_rule: ["Regel geändert", "Changed rule"],
  preview_rule: ["Regel simuliert", "Previewed rule"],
  set_rule_state: ["Regelstatus geändert", "Changed rule state"],
  list_rule_runs: ["Regelläufe gelesen", "Read rule runs"],
  preview_mark_all_read: ["Alles-gelesen geplant", "Planned mark all read"],
  preview_multi_bulk_action: ["Mehrere Massenaktionen geplant", "Planned several bulk actions"],
  apply_plan_group: ["Plangruppe gestartet", "Started plan group"],
  scan_receipts: ["Belege gesucht", "Scanned for receipts"],
  delete_messages: ["Endgültig gelöscht", "Deleted for good"],
  imap_command: ["IMAP-Befehle ausgeführt", "Ran IMAP commands"],
  create_attachment_link: ["Download-Link erstellt", "Created download link"],
  list_receipts: ["Belege aufgelistet", "Listed receipts"],
  get_receipt: ["Beleg gelesen", "Read receipt"],
  set_receipt_review: ["Beleg geprüft", "Reviewed receipt"],
  preview_receipt_filing: ["Ablage von Belegen geplant", "Planned receipt filing"],
  apply_receipt_filing: ["Belege abgelegt", "Filed receipts"],
  triage_overview: ["Übersicht erstellt", "Built overview"],
  get_signature: ["Signatur gelesen", "Read signature"],
  set_signature: ["Signatur gespeichert", "Saved signature"],
  list_calendars: ["Kalender abgefragt", "Listed calendars"],
  list_events: ["Termine gelesen", "Read events"],
  create_event: ["Termin angelegt", "Created event"],
};

const ACCESS_LABEL: Record<AccessLevel, [string, string]> = {
  read: ["Nur lesen", "Read only"],
  organize: ["Lesen und sortieren", "Read and organise"],
  draft: ["Bis Entwurf", "Up to drafts"],
  send: ["Alles inkl. Senden", "Everything incl. sending"],
};

const pick = (lang: Lang, pair: [string, string] | undefined, fallback: string) => (pair ? pair[lang === "en" ? 1 : 0] : fallback);

// -- Sprache / language --
router.get("/lang/:to", (req, res) => {
  const to = req.params.to === "en" ? "en" : "de";
  setLangCookie(res, to, config.baseUrl.startsWith("https"));
  res.redirect(safeReturnTo(typeof req.query.back === "string" ? req.query.back : undefined));
});

// -- Anmeldung / sign in --
router.get("/login", (req, res) => {
  const { t } = i18n(req);
  const error = req.query.error as string | undefined;
  res.send(page(req, t("Anmelden", "Sign in"), `
    <div class="page-head">
      <h1>${t("Anmelden", "Sign in")}</h1>
      <p>${t("Hier verwaltest du die Postfächer, auf die Claude, ChatGPT und andere KI-Agenten zugreifen.", "Manage the mailboxes that Claude, ChatGPT and other AI agents can access.")}</p>
    </div>
    <div class="card">
      ${notice("error", error)}
      <form method="POST" action="/login">
        ${csrfField(req)}
        <label for="username">${t("Benutzername", "Username")}</label>
        <input id="username" type="text" name="username" required autofocus autocomplete="username">
        <label for="password">${t("Passwort", "Password")}</label>
        <input id="password" type="password" name="password" required autocomplete="current-password">
        <button type="submit">${t("Anmelden", "Sign in")}</button>
      </form>
      ${config.allowSignup ? `<p class="hint">${t("Noch kein Zugang?", "No account yet?")} <a href="/signup">${t("Konto anlegen", "Create account")}</a></p>` : ""}
    </div>
  `));
});

router.post("/login", loginLimiterIp, loginLimiterUser, verifyCsrf, (req, res, next) => {
  const { t } = i18n(req);
  const user = verifyUser(req.body.username, req.body.password);
  if (!user) {
    return res.redirect("/login?error=" + encodeURIComponent(t("Benutzername oder Passwort stimmt nicht.", "Username or password is wrong.")));
  }
  loginAs(req, user.id, (err) => {
    if (err) return next(err);
    const returnTo = req.session.returnTo;
    delete req.session.returnTo;
    res.redirect(safeReturnTo(returnTo));
  });
});

// -- Registrierung (nur mit ALLOW_SIGNUP) / sign-up (only with ALLOW_SIGNUP) --
function signupEnabled(req: Request, res: Response, next: NextFunction) {
  if (!config.allowSignup) return res.status(404).send(i18n(req).t("Registrierung ist auf diesem Server abgeschaltet.", "Sign-up is disabled on this server."));
  next();
}

router.get("/signup", signupEnabled, (req, res) => {
  const { t } = i18n(req);
  const error = req.query.error as string | undefined;
  res.send(page(req, t("Konto anlegen", "Create account"), `
    <div class="page-head"><h1>${t("Konto anlegen", "Create account")}</h1></div>
    <div class="card">
      ${notice("error", error)}
      <form method="POST" action="/signup">
        ${csrfField(req)}
        <label for="username">${t("Benutzername", "Username")}</label>
        <input id="username" type="text" name="username" required autofocus autocomplete="username" minlength="3" maxlength="64">
        <label for="password">${t("Passwort", "Password")}</label>
        <input id="password" type="password" name="password" required autocomplete="new-password" minlength="12" maxlength="128">
        <button type="submit">${t("Konto anlegen", "Create account")}</button>
      </form>
    </div>
  `));
});

router.post("/signup", signupEnabled, signupLimiter, verifyCsrf, (req, res, next) => {
  const { t } = i18n(req);
  const { username, password } = req.body;
  const fail = (m: string) => res.redirect("/signup?error=" + encodeURIComponent(m));
  if (typeof username !== "string" || username.length < 3 || username.length > 64) return fail(t("Der Benutzername braucht 3 bis 64 Zeichen.", "The username needs 3 to 64 characters."));
  if (!/^[a-zA-Z0-9_.-]+$/.test(username)) return fail(t("Erlaubt sind Buchstaben, Ziffern, Punkt, Bindestrich und Unterstrich.", "Allowed are letters, digits, dot, hyphen and underscore."));
  if (typeof password !== "string" || password.length < 12 || password.length > 128) return fail(t("Das Passwort braucht 12 bis 128 Zeichen.", "The password needs 12 to 128 characters."));
  let user;
  try {
    user = createUser(username, password);
  } catch (e: any) {
    if (e.message?.includes("UNIQUE")) return fail(t("Dieser Benutzername ist vergeben.", "This username is taken."));
    return next(e);
  }
  loginAs(req, user.id, (err) => (err ? next(err) : res.redirect("/dashboard")));
});

// -- Abmelden (POST: ein Link auf einer anderen Seite kann nicht abmelden) / sign out (POST only) --
router.post("/logout", verifyCsrf, (req, res) => {
  req.session.destroy(() => res.redirect("/login"));
});
router.get("/logout", (req, res) => {
  if (!req.session.userId) return res.redirect("/login");
  const { t } = i18n(req);
  res.send(page(req, t("Abmelden", "Sign out"), `
    <div class="page-head"><h1>${t("Abmelden", "Sign out")}</h1></div>
    <div class="card">
      <form method="POST" action="/logout">${csrfField(req)}<button type="submit">${t("Jetzt abmelden", "Sign out now")}</button></form>
    </div>`));
});

// -- Übersicht / overview --
router.get("/dashboard", requireLogin, (req, res) => {
  const { lang, t } = i18n(req);
  const user = getUserById(req.session.userId!)!;
  const accounts = getAccountsByUser(user.id);
  const calendars = getCalendarAccountsByUser(user.id);
  const csrf = csrfField(req);
  const db = getDb();

  const tokens = db.prepare(`
    SELECT t.id, t.scopes, t.access_token_expires_at, t.refresh_token_expires_at, t.client_id, t.all_accounts,
           c.client_name,
           (SELECT group_concat(a.label, ', ') FROM imap_accounts a
             WHERE instr(',' || COALESCE(t.account_ids, t.account_id) || ',', ',' || a.id || ',') > 0) AS account_label
    FROM oauth_tokens t
    LEFT JOIN oauth_clients c ON c.client_id = t.client_id
    WHERE t.user_id = ? AND t.revoked = 0
      AND COALESCE(t.refresh_token_expires_at, t.access_token_expires_at) > ?
    ORDER BY t.access_token_expires_at DESC
  `).all(user.id, new Date().toISOString()) as any[];

  const audit = db.prepare(`
    SELECT l.ts, l.tool, l.target, l.ok, c.client_name, l.client_id, a.label AS account_label
    FROM audit_log l
    LEFT JOIN oauth_clients c ON c.client_id = l.client_id
    LEFT JOIN imap_accounts a ON a.id = l.account_id
    WHERE l.user_id = ? ORDER BY l.id DESC LIMIT 50
  `).all(user.id) as any[];

  const count24 = (tool?: string) => (db.prepare(
    `SELECT COUNT(*) AS c FROM audit_log WHERE user_id = ? AND ok = 1 AND ts > datetime('now', '-1 day')${tool ? " AND tool = ?" : ""}`,
  ).get(...(tool ? [user.id, tool] : [user.id])) as { c: number }).c;
  const actions24 = count24();
  const sent24 = sentLast24h(user.id);
  const sendLimit = getSendDailyLimit(user.id);
  const sendConfirm = getSendConfirm(user.id);
  const sendDelay = getSendDelay(user.id);
  const outbox = listOutbox(user.id, undefined, 15);
  const jobs = listJobsForUser(user.id, 10);
  const rules = listRulesForUser(user.id);
  const labelOfReceipt = (id: string) => accounts.find((a) => a.id === id)?.label || "";
  const receiptRows = receiptRowsForUser(user.id);
  const receiptYears = [...new Set(receiptRows.map((r: any) => Number(r.doc_date.slice(0, 4))))].sort((a, b) => b - a).slice(0, 6);
  const KIND: Record<string, [string, string]> = { invoice: ["Rechnung", "Invoice"], credit_note: ["Gutschrift", "Credit note"], payment_request: ["Zahlungsaufforderung", "Payment request"], order_confirmation: ["Bestellbestätigung", "Order confirmation"] };
  const fmtMoney = (c: number | null, cur: string | null) => c == null ? "–" : `${(c / 100).toLocaleString(lang === "de" ? "de-DE" : "en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cur || ""}`;
  const receiptYearRows = receiptYears.map((y) => {
    const rs = receiptRows.filter((r: any) => r.doc_date.startsWith(String(y)) && r.review !== "ignored");
    const open = rs.filter((r: any) => r.review === "new").length;
    return `<tr><td><strong>${y}</strong></td><td>${rs.length}<span class="sub">${open} ${t("ungeprüft", "to review")}</span></td>
      <td class="actions"><a class="btn btn-quiet btn-sm" href="/receipts/${y}.csv">CSV</a> <a class="btn btn-quiet btn-sm" href="/receipts/${y}.zip">${t("PDFs (ZIP)", "PDFs (ZIP)")}</a></td></tr>`;
  }).join("");
  const receiptNewRows = receiptRows.filter((r: any) => r.review === "new").slice(0, 15).map((r: any) => `
    <tr>
      <td>${escapeHtml(r.doc_date)}<span class="sub">${escapeHtml(labelOfReceipt(r.account_id))}</span></td>
      <td><strong>${escapeHtml(r.vendor || "?")}</strong><span class="sub">${escapeHtml(pick(lang, KIND[r.kind], r.kind))}${r.invoice_no ? " · " + escapeHtml(r.invoice_no) : ""}${r.has_pdf ? " · PDF" : ""}</span></td>
      <td>${escapeHtml(fmtMoney(r.amount_cents, r.currency))}<span class="sub">${t("Sicherheit", "Confidence")} ${Math.round(r.confidence * 100)} %</span></td>
      <td class="actions"><form method="POST" action="/receipts/${r.id}/confirmed">${csrf}<button class="btn-primary btn-sm">${t("Stimmt", "Correct")}</button></form>
        <form method="POST" action="/receipts/${r.id}/ignored">${csrf}<button class="btn-quiet btn-sm">${t("Kein Beleg", "Not a receipt")}</button></form></td>
    </tr>`).join("");
  const RULESTATE: Record<string, [string, string]> = {
    draft: ["Entwurf", "draft"], shadow: ["Simulation", "simulating"], active: ["aktiv", "active"], paused: ["pausiert", "paused"],
  };
  const JOBSTATE: Record<string, [string, string]> = {
    pending: ["wartet", "waiting"], running: ["läuft", "running"], paused: ["angehalten", "paused"],
    done: ["fertig", "done"], failed: ["abgebrochen (Fehler)", "stopped (error)"], cancelled: ["abgebrochen", "cancelled"],
  };
  const labelOf = new Map(accounts.map((a) => [a.id, a.label]));
  const STATE: Record<string, [string, string]> = {
    pending: ["wartet", "waiting"], sending: ["wird gesendet", "sending"], sent: ["gesendet", "sent"],
    failed: ["nicht gesendet", "not sent"], cancelled: ["zurückgenommen", "taken back"],
  };
  const outboxRows = outbox.map((o) => `
    <tr>
      <td><span class="time">${fmtTime(lang, o.send_at)}</span></td>
      <td>${escapeHtml(labelOf.get(o.account_id) || "")}<span class="sub">${t("Entwurf", "Draft")} ${o.uid}</span></td>
      <td>${o.state === "sent" ? `<span class="tag-ok">${escapeHtml(pick(lang, STATE[o.state], o.state))}</span>` : o.state === "failed" ? `<span class="tag-err">${escapeHtml(pick(lang, STATE[o.state], o.state))}</span>` : escapeHtml(pick(lang, STATE[o.state], o.state))}<span class="sub">${escapeHtml(o.state === "failed" ? o.info || "" : "")}</span></td>
      <td class="actions">${o.state === "pending" ? `<form method="POST" action="/outbox/${o.id}/cancel">${csrf}<button class="btn-danger btn-sm">${t("Zurücknehmen", "Take back")}</button></form>` : ""}</td>
    </tr>`).join("");
  const jobRows = jobs.map((j: any) => {
    const acts = JSON.parse(j.actions_json || "{}");
    const what = j.kind === "undo" ? t(`Rücknahme von Job ${j.undo_of}`, `Undo of job ${j.undo_of}`)
      : [acts.markRead ? t("gelesen", "read") : "", j.dest ? `→ ${j.dest}` : ""].filter(Boolean).join(" ");
    const buttons = ["pending", "running"].includes(j.state)
      ? `<form method="POST" action="/jobs/${j.id}/pause">${csrf}<button class="btn-quiet btn-sm">${t("Anhalten", "Pause")}</button></form>`
      : (j.state === "paused" || (j.state === "failed" && j.kind === "apply")) ? `<form method="POST" action="/jobs/${j.id}/resume">${csrf}<button class="btn-quiet btn-sm">${t("Fortsetzen", "Resume")}</button></form>` : "";
    const cancel = ["pending", "running", "paused"].includes(j.state)
      ? `<form method="POST" action="/jobs/${j.id}/cancel">${csrf}<button class="btn-danger btn-sm">${t("Abbrechen", "Cancel")}</button></form>` : "";
    return `
    <tr>
      <td><span class="time">#${j.id} · ${fmtTime(lang, j.created_at)}</span></td>
      <td>${escapeHtml(labelOf.get(j.account_id) || "")}<span class="sub">${escapeHtml(j.source)} ${escapeHtml(what)}</span></td>
      <td>${escapeHtml(pick(lang, JOBSTATE[j.state], j.state))}<span class="sub">${j.position}/${j.total} · ${t("ok", "ok")} ${j.ok} · ${t("übersprungen", "skipped")} ${j.skipped}${j.error ? " · " + escapeHtml(j.error) : ""}</span></td>
      <td class="actions">${buttons}${cancel}</td>
    </tr>`;
  }).join("");
  const ruleRows = rules.map((r: any) => {
    const m = JSON.parse(r.match_json || "{}");
    const a = JSON.parse(r.actions_json || "{}");
    const cond = [
      m.fromExact ? `${t("Absender", "Sender")} = ${m.fromExact}` : "",
      m.fromContains ? `${t("Absender enthält", "Sender contains")} „${m.fromContains}“` : "",
      m.toContains ? `${t("An enthält", "To contains")} „${m.toContains}“` : "",
      m.subjectAll?.length ? `${t("Betreff enthält alle", "Subject contains all")}: ${m.subjectAll.map((x: string) => `„${x}“`).join(", ")}` : "",
      m.subjectAny?.length ? `${t("Betreff enthält eines", "Subject contains one of")}: ${m.subjectAny.map((x: string) => `„${x}“`).join(", ")}` : "",
      m.subjectNone?.length ? `${t("Betreff ohne", "Subject without")}: ${m.subjectNone.map((x: string) => `„${x}“`).join(", ")}` : "",
    ].filter(Boolean).join(" · ");
    const act = [a.markRead ? t("als gelesen markieren", "mark as read") : "", r.dest ? `${t("verschieben nach", "move to")} ${r.dest}` : ""].filter(Boolean).join(t(" und ", " and "));
    const form = (action: string, label: string, cls: string) =>
      `<form method="POST" action="/rules/${r.id}/${action}">${csrf}<input type="hidden" name="version" value="${r.version}"><button class="${cls} btn-sm">${label}</button></form>`;
    const buttons = [
      r.state !== "active" ? form("activate", t(`Version ${r.version} aktivieren`, `Activate version ${r.version}`), "btn-primary") : "",
      r.state === "active" || r.state === "shadow" ? form("pause", t("Pausieren", "Pause"), "btn-quiet") : "",
      form("archive", t("Archivieren", "Archive"), "btn-danger"),
    ].join("");
    return `
    <tr>
      <td><strong>${escapeHtml(r.name)}</strong><span class="sub">${escapeHtml(labelOf.get(r.account_id) || "")} · ${escapeHtml(r.folder)} · v${r.version}</span></td>
      <td>${escapeHtml(cond)}<span class="sub">→ ${escapeHtml(act)}</span></td>
      <td>${escapeHtml(pick(lang, RULESTATE[r.state], r.state))}<span class="sub">${r.last_run_at ? fmtTime(lang, r.last_run_at) : t("noch nicht gelaufen", "not run yet")}${r.last_error ? " · " + escapeHtml(r.last_error) : ""}</span></td>
      <td class="actions">${buttons}</td>
    </tr>`;
  }).join("");
  const mcpUrl = `${config.baseUrl}/mcp`;

  const testMsg = typeof req.query.test === "string" ? String(req.query.test).slice(0, 600) : "";
  const testOk = String(req.query.ok) === "1";

  const accountRows = accounts.map((a) => {
    const aliases = getAliases(user.id, a.id);
    const aliasText = aliases.length ? ` · ${aliases.length} ${aliases.length === 1 ? "Alias" : t("Aliasse", "aliases")}` : "";
    const level = getAccessLevel(user.id, a.id);
    return `
    <tr>
      <td><strong>${escapeHtml(a.label)}</strong><span class="sub">${escapeHtml(a.username)}${aliasText}</span></td>
      <td><span class="time">${escapeHtml(a.imap_host)}</span></td>
      <td><form method="POST" action="/accounts/${encodeURIComponent(a.id)}/access" class="inline">${csrf}
        <label class="sr-only" for="lvl-${escapeHtml(a.id)}">${t("Agenten dürfen", "Agents may")}</label>
        <select id="lvl-${escapeHtml(a.id)}" name="level">${ACCESS_LEVELS.map((l) => `<option value="${l}"${l === level ? " selected" : ""}>${escapeHtml(pick(lang, ACCESS_LABEL[l], l))}</option>`).join("")}</select>
        <button class="btn-quiet btn-sm">OK</button></form></td>
      <td class="actions">
        <form method="POST" action="/accounts/${encodeURIComponent(a.id)}/test">${csrf}<button class="btn-quiet btn-sm">${t("Testen", "Test")}</button></form>
        <a class="btn btn-quiet btn-sm" href="/accounts/${encodeURIComponent(a.id)}/edit">${t("Bearbeiten", "Edit")}</a>
        <a class="btn btn-quiet btn-sm" href="/accounts/${encodeURIComponent(a.id)}/signature">${t("Signaturen", "Signatures")}</a>
        <a class="btn btn-quiet btn-sm" href="/accounts/${encodeURIComponent(a.id)}/protection">${t("Schutz", "Protection")}</a>
        <form method="POST" action="/accounts/${encodeURIComponent(a.id)}/delete">${csrf}<button class="btn-danger btn-sm" aria-label="${escapeHtml(a.label)} ${t("entfernen", "remove")}">${t("Entfernen", "Remove")}</button></form>
      </td>
    </tr>`;
  }).join("");

  const calendarRows = calendars.map((c) => `
    <tr>
      <td><strong>${escapeHtml(c.label)}</strong><span class="sub">${escapeHtml(c.username)}</span></td>
      <td><span class="time">${escapeHtml(new URL(c.base_url).hostname)}</span></td>
      <td class="actions">
        <form method="POST" action="/calendars/${encodeURIComponent(c.id)}/delete">${csrf}<button class="btn-danger btn-sm">${t("Entfernen", "Remove")}</button></form>
      </td>
    </tr>`).join("");

  const tokenRows = tokens.map((tk) => `
    <tr>
      <td><strong>${escapeHtml(tk.client_name || tk.client_id.slice(0, 8) + "…")}</strong><span class="sub">${tk.all_accounts ? t("Alle Postfächer, auch künftige", "All mailboxes, including future ones") : escapeHtml(tk.account_label || "")}</span></td>
      <td><div class="chips">${String(tk.scopes).split(" ").filter(Boolean).map((s: string) =>
        `<span class="chip${s === "mail:send" ? " send" : ""}">${escapeHtml(pick(lang, SCOPE_LABEL[s], s))}</span>`).join("")}</div></td>
      <td><span class="time">${t("bis", "until")} ${fmtTime(lang, tk.refresh_token_expires_at || tk.access_token_expires_at, true)}</span></td>
      <td class="actions">
        <a class="btn btn-quiet btn-sm" href="/tokens/${encodeURIComponent(tk.id)}/accounts">${t("Postfächer", "Mailboxes")}</a>
        <form method="POST" action="/tokens/${encodeURIComponent(tk.id)}/revoke">${csrf}<button class="btn-danger btn-sm">${t("Trennen", "Disconnect")}</button></form>
      </td>
    </tr>`).join("");

  const auditRows = audit.map((l) => `
    <tr>
      <td><span class="time">${fmtTime(lang, l.ts)}</span></td>
      <td>${escapeHtml(pick(lang, TOOL_LABEL[l.tool], l.tool))}<span class="sub">${escapeHtml(l.target || "")}</span></td>
      <td>${escapeHtml(l.account_label || "")}</td>
      <td>${escapeHtml(l.client_name || String(l.client_id).slice(0, 8) + "…")}</td>
      <td class="actions">${l.ok ? `<span class="tag-ok">ok</span>` : `<span class="tag-err">${t("Fehler", "error")}</span>`}</td>
    </tr>`).join("");

  const today = fmtTime(lang, new Date().toISOString()).split(",")[0];
  const postmark = config.allowSend
    ? `<div class="postmark" role="img" aria-label="${t("Senden erlaubt", "Sending allowed")}, ${sendLimit ? t(`höchstens ${sendLimit} pro Tag`, `at most ${sendLimit} per day`) : t("ohne Tageslimit", "no daily limit")}, ${t(`${sent24} in den letzten 24 Stunden`, `${sent24} in the last 24 hours`)}">
         <b>${t("SENDEN", "SENDING")}</b><span>${sendLimit ? `${sent24} / ${sendLimit}` : `${sent24} / ∞`}</span><span>${today}</span></div>`
    : `<div class="postmark off" role="img" aria-label="${t("Senden ist auf dem Server abgeschaltet", "Sending is switched off on this server")}"><b>${t("NUR", "DRAFTS")}</b><span>${t("ENTWÜRFE", "ONLY")}</span></div>`;

  res.send(page(req, t("Übersicht", "Overview"), `
    <div class="page-head">
      <h1>${t("Übersicht", "Overview")}</h1>
      <p>${t("Postfächer und Kalender, auf die deine KI-Agenten zugreifen, und alles, was sie dort getan haben.", "The mailboxes and calendars your AI agents can access, and everything they did there.")}</p>
    </div>

    <section class="anschrift" aria-labelledby="mcp-h">
      <div>
        <div class="eyebrow" id="mcp-h">${t("Adresse für KI-Agenten (MCP)", "Address for AI agents (MCP)")}</div>
        <code class="address" title="${t("Antippen markiert die ganze Adresse", "Tap to select the whole address")}">${escapeHtml(mcpUrl)}</code>
        <p>${t(
          "In Claude unter Einstellungen → Connectors → „Benutzerdefinierten Connector hinzufügen“ eintragen. In ChatGPT unter chatgpt.com/plugins → „Create MCP App“. Die Freigabe der Postfächer und Rechte erfolgt danach hier im Browser.",
          "In Claude: Settings → Connectors → “Add custom connector”. In ChatGPT: chatgpt.com/plugins → “Create MCP App”. You then choose mailboxes and permissions here in the browser.",
        )}</p>
      </div>
      ${postmark}
    </section>

    <div class="stats">
      <div class="stat"><b>${accounts.length}</b><span>${t("Postfächer", "Mailboxes")}</span></div>
      <div class="stat"><b>${calendars.length}</b><span>${t("Kalender", "Calendars")}</span></div>
      <div class="stat"><b>${tokens.length}</b><span>${t("verbundene Agenten", "connected agents")}</span></div>
      <div class="stat"><b>${actions24}</b><span>${t("Aktionen in 24 h", "actions in 24 h")}</span></div>
    </div>

    <section class="card" aria-labelledby="acc-h">
      <div class="section-head">
        <h2 id="acc-h">${t("Postfächer", "Mailboxes")}</h2>
        <a class="btn btn-sm" href="/accounts/add">${t("Postfach hinzufügen", "Add mailbox")}</a>
      </div>
      ${testMsg ? notice(testOk ? "success" : "error", testMsg) : ""}
      ${accounts.length ? `<div class="scroll"><table>
        <thead><tr><th>${t("Postfach", "Mailbox")}</th><th>Server</th><th>${t("Agenten dürfen", "Agents may")}</th><th></th></tr></thead>
        <tbody>${accountRows}</tbody></table></div>`
        : `<p class="empty">${t("Noch kein Postfach. Ohne Postfach sehen die Agenten nichts.", "No mailbox yet. Without one, agents see nothing.")}</p>`}
    </section>

    <div class="grid-2">
      <section class="card" aria-labelledby="cal-h">
        <div class="section-head">
          <h2 id="cal-h">${t("Kalender", "Calendars")}</h2>
          <a class="btn btn-quiet btn-sm" href="/calendars/add">${t("Kalender verbinden", "Connect calendar")}</a>
        </div>
        ${calendars.length ? `<div class="scroll"><table><tbody>${calendarRows}</tbody></table></div>`
          : `<p class="empty">${t("Noch kein Kalender verbunden.", "No calendar connected yet.")}</p>`}
      </section>

      <section class="card" aria-labelledby="set-h">
        <div class="section-head"><h2 id="set-h">${t("Senden", "Sending")}</h2></div>
        <form method="POST" action="/settings">
          ${csrf}
          <label for="limit">${t("Mails pro 24 Stunden, die Agenten selbst senden dürfen", "Mails per 24 hours that agents may send themselves")}</label>
          <input id="limit" type="number" name="send_daily_limit" value="${sendLimit}" min="0" max="100000" required inputmode="numeric">
          <p class="hint">${t("0 heißt unbegrenzt. Die Änderung gilt sofort.", "0 means unlimited. Changes apply immediately.")}${config.allowSend ? "" : " " + t("Senden ist auf dem Server derzeit abgeschaltet (ALLOW_SEND).", "Sending is currently switched off on this server (ALLOW_SEND).")}</p>
          <label class="check"><input type="checkbox" name="send_confirm" value="1"${sendConfirm ? " checked" : ""}><span>${t("Vor dem Senden bestätigen", "Confirm before sending")}<small>${t("Der Agent zeigt dir erst eine Vorschau und sendet nur nach deinem Ja.", "The agent first shows you a preview and only sends after your yes.")}</small></span></label>
          <label for="delay">${t("Rücknahmefrist in Sekunden", "Undo window in seconds")}</label>
          <input id="delay" type="number" name="send_delay_seconds" value="${sendDelay}" min="0" max="${SEND_DELAY_MAX}" required inputmode="numeric">
          <p class="hint">${t("So lange wartet eine Mail im Postausgang und lässt sich zurücknehmen. 0 = sofort senden.", "How long a mail waits in the outbox and can be taken back. 0 = send at once.")}</p>
          <button type="submit" class="btn-quiet">${t("Speichern", "Save")}</button>
        </form>
      </section>
    </div>

    ${rules.length ? `<section class="card" aria-labelledby="rules-h">
      <div class="section-head">
        <h2 id="rules-h">${t("Regeln für neue Mails", "Rules for new mail")}</h2>
        <p>${t("Agenten schlagen Regeln vor; wirksam werden sie erst, wenn du hier die angezeigte Version aktivierst. Jede spätere Änderung braucht eine neue Freigabe. Markierte Mails und alles, was nach Rechnung oder Vertrag aussieht, bleiben immer unberührt.", "Agents propose rules; they only take effect once you activate the version shown here. Every later change needs a new approval. Starred mails and anything that looks like an invoice or contract are never touched.")}</p>
      </div>
      <div class="scroll"><table>
        <thead><tr><th>${t("Regel", "Rule")}</th><th>${t("Bedingung → Aktion", "Condition → action")}</th><th>${t("Stand", "State")}</th><th></th></tr></thead>
        <tbody>${ruleRows}</tbody></table></div>
    </section>` : ""}

    ${receiptRows.length ? `<section class="card" aria-labelledby="receipts-h">
      <div class="section-head">
        <h2 id="receipts-h">${t("Belege", "Receipts")}</h2>
        <p>${t("Agenten finden Rechnungen mit scan_receipts. Der Server merkt sich nur Eckdaten (Anbieter, Nummer, Betrag, Datum, Ort der Mail); Mail und PDF bleiben im Postfach. CSV und ZIP entstehen beim Herunterladen und werden nicht gespeichert. Ins ZIP kommen nur geprüfte Belege.", "Agents find invoices with scan_receipts. The server keeps only key data (vendor, number, amount, date, where the mail is); mail and PDF stay in the mailbox. CSV and ZIP are built when you download them and are not stored. The ZIP holds confirmed receipts only.")}</p>
      </div>
      <div class="scroll"><table>
        <thead><tr><th>${t("Jahr", "Year")}</th><th>${t("Belege", "Receipts")}</th><th>${t("Export", "Export")}</th></tr></thead>
        <tbody>${receiptYearRows}</tbody></table></div>
      ${receiptNewRows ? `<h3>${t("Zu prüfen", "To review")}</h3><div class="scroll"><table>
        <thead><tr><th>${t("Datum", "Date")}</th><th>${t("Anbieter", "Vendor")}</th><th>${t("Betrag", "Amount")}</th><th></th></tr></thead>
        <tbody>${receiptNewRows}</tbody></table></div>` : ""}
    </section>` : ""}

    ${jobs.length ? `<section class="card" aria-labelledby="jobs-h">
      <div class="section-head">
        <h2 id="jobs-h">${t("Massenaktionen", "Bulk actions")}</h2>
        <p>${t("Jobs, die Agenten nach deiner Freigabe gestartet haben. Gelöscht wird nichts; eine Rücknahme startet der Agent mit undo_job.", "Jobs agents started after your approval. Nothing is deleted; agents undo with undo_job.")}</p>
      </div>
      <div class="scroll"><table>
        <thead><tr><th>Job</th><th>${t("Postfach", "Mailbox")}</th><th>${t("Stand", "State")}</th><th></th></tr></thead>
        <tbody>${jobRows}</tbody></table></div>
    </section>` : ""}

    ${outbox.length ? `<section class="card" aria-labelledby="out-h">
      <div class="section-head">
        <h2 id="out-h">${t("Postausgang", "Outbox")}</h2>
        <p>${t("Bestätigte und geplante Mails. Solange sie warten, kannst du sie zurücknehmen; der Entwurf bleibt dann erhalten.", "Confirmed and scheduled mails. While they wait you can take them back; the draft stays.")}</p>
      </div>
      <div class="scroll"><table>
        <thead><tr><th>${t("Versand", "Send time")}</th><th>${t("Postfach", "Mailbox")}</th><th>${t("Stand", "State")}</th><th></th></tr></thead>
        <tbody>${outboxRows}</tbody></table></div>
    </section>` : ""}

    <section class="card" aria-labelledby="tok-h">
      <div class="section-head">
        <h2 id="tok-h">${t("Verbundene Agenten", "Connected agents")}</h2>
        <p>${t("Trennen beendet den Zugang sofort.", "Disconnecting ends access immediately.")}</p>
      </div>
      ${tokens.length ? `<div class="scroll"><table>
        <thead><tr><th>Agent</th><th>${t("Rechte", "Permissions")}</th><th>${t("Gültig", "Valid")}</th><th></th></tr></thead>
        <tbody>${tokenRows}</tbody></table></div>`
        : `<p class="empty">${t("Noch kein Agent verbunden. Trag die Adresse oben in Claude oder ChatGPT ein.", "No agent connected yet. Add the address above in Claude or ChatGPT.")}</p>`}
    </section>

    <section class="card" aria-labelledby="log-h">
      <div class="section-head">
        <h2 id="log-h">${t("Eingangsbuch", "Activity log")}</h2>
        <p>${t("Die letzten 50 Aktionen der Agenten. Mailinhalte werden nicht gespeichert.", "The agents' last 50 actions. Mail content is not stored.")}</p>
      </div>
      ${audit.length ? `<div class="scroll"><table>
        <thead><tr><th>${t("Zeit", "Time")}</th><th>${t("Aktion", "Action")}</th><th>${t("Postfach", "Mailbox")}</th><th>Agent</th><th></th></tr></thead>
        <tbody>${auditRows}</tbody></table></div>`
        : `<p class="empty">${t("Noch keine Aktionen.", "No actions yet.")}</p>`}
    </section>

    <section class="card" aria-labelledby="me-h">
      <div class="section-head"><h2 id="me-h">${t("Dein Zugang", "Your account")}</h2></div>
      <div class="btn-row">
        <a href="/change-password" class="btn btn-quiet">${t("Passwort ändern", "Change password")}</a>
        <a href="/change-username" class="btn btn-quiet">${t("Benutzernamen ändern", "Change username")}</a>
      </div>
    </section>
  `, user.username, csrf));
});

// -- Postfach anlegen / bearbeiten / add or edit a mailbox --
function accountForm(req: Request, opts: { action: string; title: string; intro: string; error?: string; a?: ImapAccount; aliases?: string[]; fromName?: string; preset?: ProviderPreset }) {
  const { lang, t } = i18n(req);
  const p = opts.preset;
  // A preset only pre-fills server fields of a new mailbox; an existing mailbox keeps its values
  const a = opts.a ?? (p ? { imap_host: p.imapHost, imap_port: p.imapPort, smtp_host: p.smtpHost, smtp_port: p.smtpPort, imap_tls: 1, smtp_tls: 1 } as unknown as ImapAccount : undefined);
  const editing = !!opts.a;
  const v = (x: unknown) => escapeHtml(x == null ? "" : String(x));
  const tls = (on: boolean | undefined) => `<option value="1"${on !== false ? " selected" : ""}>SSL/TLS</option><option value="0"${on === false ? " selected" : ""}>STARTTLS</option>`;
  return `
    <div class="page-head">
      <h1>${escapeHtml(opts.title)}</h1>
      <p>${escapeHtml(opts.intro)}</p>
    </div>
    ${editing ? "" : `<form method="GET" action="/accounts/add" class="card preset">
      <label for="preset">${t("Anbieter-Vorlage", "Provider preset")}</label>
      <div class="inline">
        <select id="preset" name="preset">
          <option value="">${t("Eigener Server", "Custom server")}</option>
          ${PROVIDERS.map((x) => `<option value="${x.id}"${p?.id === x.id ? " selected" : ""}>${escapeHtml(x.name)}</option>`).join("")}
        </select>
        <button type="submit" class="btn-quiet">${t("Einsetzen", "Apply")}</button>
      </div>
      ${p ? `<p class="hint">${escapeHtml(p.name)}: ${escapeHtml(lang === "en" ? p.hintEn : p.hint)}</p>` : `<p class="hint">${t("Füllt die Serverfelder aus. Der Verbindungstest prüft sie vor dem Speichern.", "Fills in the server fields. The connection test checks them before saving.")}</p>`}
    </form>`}
    <div class="card">
      ${notice("error", opts.error)}
      <form method="POST" action="${opts.action}">
        ${csrfField(req)}
        <label for="label">${t("Name in der Übersicht", "Name in the overview")}</label>
        <input id="label" type="text" name="label" required maxlength="100" value="${v(a?.label)}" placeholder="${t("Tischlerei info@", "Workshop info@")}">
        <p class="hint">${t("Unter diesem Namen sprechen Claude und ChatGPT das Postfach an.", "Claude and ChatGPT refer to the mailbox by this name.")}</p>
        <label for="from_name">${t("Absendername", "Sender name")}</label>
        <input id="from_name" type="text" name="from_name" maxlength="100" value="${v(opts.fromName)}" placeholder="Sandra Kühl">
        <p class="hint">${t("Steht in Entwürfen vor der Adresse. Leer lassen für nur die Adresse.", "Shown before the address in drafts. Leave empty for the address only.")}</p>

        <fieldset>
          <legend>${t("Anmeldung", "Login")}</legend>
          <label for="username">${t("Benutzername", "Username")}</label>
          <input id="username" type="text" name="username" required maxlength="320" autocomplete="off" value="${v(a?.username)}" placeholder="${t("mail@beispiel.de", "mail@example.com")}">
          <label for="password">${t("Passwort", "Password")}${editing ? t(" (leer lassen, um es zu behalten)", " (leave empty to keep it)") : ""}</label>
          <input id="password" type="password" name="password" ${editing ? "" : "required "}maxlength="1024" autocomplete="new-password">
        </fieldset>

        <fieldset>
          <legend>${t("Eingang (IMAP)", "Incoming (IMAP)")}</legend>
          <div class="row">
            <div><label for="imap_host">Server</label><input id="imap_host" type="text" name="imap_host" required maxlength="253" value="${v(a?.imap_host)}" placeholder="${t("imap.beispiel.de", "imap.example.com")}"></div>
            <div><label for="imap_port">Port</label><input id="imap_port" type="number" name="imap_port" required min="1" max="65535" value="${v(a?.imap_port ?? 993)}"></div>
            <div><label for="imap_tls">${t("Verschlüsselung", "Encryption")}</label><select id="imap_tls" name="imap_tls">${tls(a ? a.imap_tls === 1 : true)}</select></div>
          </div>
        </fieldset>

        <fieldset>
          <legend>${t("Ausgang (SMTP)", "Outgoing (SMTP)")}</legend>
          <div class="row">
            <div><label for="smtp_host">Server</label><input id="smtp_host" type="text" name="smtp_host" maxlength="253" value="${v(a?.smtp_host)}" placeholder="${t("smtp.beispiel.de", "smtp.example.com")}"></div>
            <div><label for="smtp_port">Port</label><input id="smtp_port" type="number" name="smtp_port" min="1" max="65535" value="${v(a?.smtp_port ?? 587)}"></div>
            <div><label>${t("Verschlüsselung", "Encryption")}</label><p class="hint" style="margin-top:var(--s2)">${t("Automatisch: 587 = STARTTLS, 465 = SSL/TLS", "Automatic: 587 = STARTTLS, 465 = SSL/TLS")}</p><input type="hidden" name="smtp_tls" value="1"></div>
          </div>
          <p class="hint">${t("Port 587 nehmen. Viele Server-Hoster, auch Hetzner, sperren ausgehend Port 465.", "Use port 587. Many server hosts, Hetzner among them, block outgoing port 465.")}</p>
        </fieldset>

        <fieldset>
          <legend>${t("Alias-Adressen", "Alias addresses")}</legend>
          <label for="aliases">${t("Weitere Absender für dieses Postfach", "Further senders for this mailbox")}</label>
          <textarea id="aliases" name="aliases" rows="3" maxlength="5000" placeholder="${t("info@beispiel.de&#10;angebote@beispiel.de", "info@example.com&#10;sales@example.com")}">${v((opts.aliases || []).join("\n"))}</textarea>
          <p class="hint">${t(
            "Eine Adresse pro Zeile. Mails an diese Adressen landen ohnehin in diesem Postfach. Hier eingetragene Adressen dürfen Agenten zusätzlich als Absender verwenden. Der Mailanbieter muss das Senden von diesen Adressen erlauben.",
            "One address per line. Mail to these addresses arrives in this mailbox anyway. Agents may also use the addresses listed here as sender. Your mail provider must allow sending from them.",
          )}</p>
        </fieldset>

        <label class="check"><input type="checkbox" name="skip_test" value="1"><span>${t("Ohne Verbindungstest speichern", "Save without connection test")}<small>${t(
          "Normalerweise meldet sich die Brücke vor dem Speichern einmal per IMAP und SMTP an. Gesendet wird dabei nichts. Schlägt das fehl, wird nichts gespeichert.",
          "Normally the bridge logs in once via IMAP and SMTP before saving. Nothing is sent. If that fails, nothing is saved.",
        )}</small></span></label>
        <div class="btn-row">
          <button type="submit">${t("Testen und speichern", "Test and save")}</button>
          <a class="btn btn-quiet" href="/dashboard">${t("Abbrechen", "Cancel")}</a>
        </div>
      </form>
    </div>`;
}

function parseAliases(raw: unknown): { list: string[]; bad: string[] } {
  const items = String(raw || "").split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const list = [...new Set(items.filter((s) => ADDR_RE.test(s)))].slice(0, 50);
  const bad = items.filter((s) => !ADDR_RE.test(s));
  return { list, bad };
}

/** Validate the account form. Returns an error text or the parsed values. */
async function readAccountForm(req: Request, requirePassword: boolean) {
  const { t } = i18n(req);
  const label = str(req.body.label, 100);
  const imapHost = str(req.body.imap_host, 253);
  const smtpHost = str(req.body.smtp_host, 253);
  const username = str(req.body.username, 320);
  const password = typeof req.body.password === "string" ? req.body.password.slice(0, 1024) : "";
  const imapPort = parseInt(req.body.imap_port, 10);
  const smtpPort = req.body.smtp_port ? parseInt(req.body.smtp_port, 10) : undefined;
  const { list: aliases, bad } = parseAliases(req.body.aliases);
  const fromName = str(req.body.from_name, 100).replace(/[\r\n<>"]/g, "");

  if (!label || !username || (requirePassword && !password)) return { error: t("Name, Benutzername und Passwort sind Pflichtfelder.", "Name, username and password are required.") };
  if (!HOST_RE.test(imapHost)) return { error: t("Der IMAP-Server ist ungültig.", "The IMAP server is invalid.") };
  if (smtpHost && !HOST_RE.test(smtpHost)) return { error: t("Der SMTP-Server ist ungültig.", "The SMTP server is invalid.") };
  if (isNaN(imapPort) || imapPort < 1 || imapPort > 65535) return { error: t("Der IMAP-Port muss zwischen 1 und 65535 liegen.", "The IMAP port must be between 1 and 65535.") };
  if (smtpPort !== undefined && (isNaN(smtpPort) || smtpPort < 1 || smtpPort > 65535)) return { error: t("Der SMTP-Port muss zwischen 1 und 65535 liegen.", "The SMTP port must be between 1 and 65535.") };
  if (!portAllowed("imap", imapPort)) return { error: t(`IMAP-Port ${imapPort} ist nicht erlaubt (erlaubt: ${IMAP_PORTS.join(", ")}).`, `IMAP port ${imapPort} is not allowed (allowed: ${IMAP_PORTS.join(", ")}).`) };
  if (smtpHost && !portAllowed("smtp", smtpPort ?? 465)) return { error: t(`SMTP-Port ${smtpPort} ist nicht erlaubt (erlaubt: ${SMTP_PORTS.join(", ")}).`, `SMTP port ${smtpPort} is not allowed (allowed: ${SMTP_PORTS.join(", ")}).`) };
  if (bad.length) return { error: `${t("Keine gültige Mailadresse", "Not a valid email address")}: ${bad.slice(0, 3).join(", ")}` };
  if (!ADDR_RE.test(username) && aliases.length === 0) {
    return { error: t("Der Benutzername ist keine Mailadresse (z. B. „m0…“ bei All-Inkl). Bitte unter „Alias-Adressen“ die Mailadresse des Postfachs eintragen, sonst haben Entwürfe keinen gültigen Absender.", "The username is not an email address (e.g. “m0…” at All-Inkl). Please add the mailbox's address under “Alias addresses”, otherwise drafts have no valid sender.") };
  }
  try {
    await assertPublicHost(imapHost);
    if (smtpHost) await assertPublicHost(smtpHost);
  } catch (e: any) {
    return { error: e?.message || t("Dieser Mailserver ist nicht erlaubt.", "This mail server is not allowed.") };
  }
  return {
    values: {
      label, imapHost, imapPort, imapTls: req.body.imap_tls === "1", username, password,
      smtpHost: smtpHost || undefined, smtpPort, smtpTls: req.body.smtp_tls === "1", aliases, fromName,
    },
  };
}

router.get("/accounts/add", requireLogin, (req, res) => {
  const { t } = i18n(req);
  const user = getUserById(req.session.userId!)!;
  res.send(page(req, t("Postfach hinzufügen", "Add mailbox"), accountForm(req, {
    action: "/accounts/add",
    title: t("Postfach hinzufügen", "Add mailbox"),
    intro: t("Die Zugangsdaten liegen verschlüsselt auf dem Server. Mails selbst werden nicht gespeichert.", "Credentials are stored encrypted on the server. Mails themselves are not stored."),
    error: req.query.error as string | undefined,
    preset: findProvider(req.query.preset),
  }), user.username, csrfField(req), { narrow: true }));
});

router.post("/accounts/add", requireLogin, loginLimiterIp, verifyCsrf, async (req, res, next) => {
  try {
    const { lang, t } = i18n(req);
    const fail = (msg: string) => res.redirect(`/accounts/add?error=${encodeURIComponent(msg)}`);
    if (getAccountsByUser(req.session.userId!).length >= 20) return fail(t("Es sind höchstens 20 Postfächer möglich.", "At most 20 mailboxes are possible."));
    const r = await readAccountForm(req, true);
    if (!r.values) return fail(r.error!);
    const f = r.values;
    if (req.body.skip_test !== "1") {
      const tc = await testConnection({
        imapHost: f.imapHost, imapPort: f.imapPort, imapTls: f.imapTls,
        smtpHost: f.smtpHost || null, smtpPort: f.smtpPort ?? 465, smtpTls: f.smtpTls,
        username: f.username, password: f.password,
      }, lang);
      if (!tc.ok) return fail(`${t("Nicht gespeichert", "Not saved")}. IMAP: ${tc.imap}. SMTP: ${tc.smtp}.`);
    }
    const acc = createAccount({ userId: req.session.userId!, ...f });
    setAliases(req.session.userId!, acc.id, f.aliases);
    setFromName(req.session.userId!, acc.id, f.fromName);
    res.redirect(`/dashboard?ok=1&test=${encodeURIComponent(t(`${f.label} ist eingerichtet.`, `${f.label} is set up.`))}`);
  } catch (e) {
    next(e);
  }
});

router.get("/accounts/:id/edit", requireLogin, (req, res) => {
  const { t } = i18n(req);
  const user = getUserById(req.session.userId!)!;
  const a = getAccount(String(req.params.id));
  if (!a || a.user_id !== user.id) return res.redirect("/dashboard");
  res.send(page(req, t("Postfach bearbeiten", "Edit mailbox"), accountForm(req, {
    action: `/accounts/${encodeURIComponent(a.id)}/edit`,
    title: t("Postfach bearbeiten", "Edit mailbox"),
    intro: t("Lässt du das Passwort leer, bleibt das gespeicherte. Verbundene Agenten behalten ihren Zugang.", "If you leave the password empty, the stored one is kept. Connected agents keep their access."),
    error: req.query.error as string | undefined,
    a,
    aliases: getAliases(user.id, a.id),
    fromName: getFromName(user.id, a.id) ?? "",
  }), user.username, csrfField(req), { narrow: true }));
});

router.post("/accounts/:id/edit", requireLogin, loginLimiterIp, verifyCsrf, async (req, res, next) => {
  try {
    const { lang, t } = i18n(req);
    const id = String(req.params.id);
    const a = getAccount(id);
    if (!a || a.user_id !== req.session.userId) return res.redirect("/dashboard");
    const fail = (msg: string) => res.redirect(`/accounts/${encodeURIComponent(id)}/edit?error=${encodeURIComponent(msg)}`);
    const r = await readAccountForm(req, false);
    if (!r.values) return fail(r.error!);
    const f = r.values;
    // The stored password only ever goes to the server it was saved for: changed server data need it again
    const serverChanged = f.imapHost.toLowerCase() !== a.imap_host.toLowerCase() || f.imapPort !== a.imap_port || f.imapTls !== (a.imap_tls === 1)
      || (f.smtpHost || "").toLowerCase() !== (a.smtp_host || "").toLowerCase() || (f.smtpHost ? (f.smtpPort ?? 465) !== a.smtp_port : false)
      || f.username.toLowerCase() !== a.username.toLowerCase();
    if (serverChanged && !f.password) return fail(t("Bei geänderten Server- oder Anmeldedaten bitte das Passwort neu eingeben.", "Please enter the password again when server or login details change."));
    const password = f.password || getAccountPassword(a);
    if (req.body.skip_test !== "1") {
      const tc = await testConnection({
        imapHost: f.imapHost, imapPort: f.imapPort, imapTls: f.imapTls,
        smtpHost: f.smtpHost || null, smtpPort: f.smtpPort ?? 465, smtpTls: f.smtpTls,
        username: f.username, password,
      }, lang);
      if (!tc.ok) return fail(`${t("Nicht gespeichert", "Not saved")}. IMAP: ${tc.imap}. SMTP: ${tc.smtp}.`);
    }
    updateAccount(id, req.session.userId!, { ...f, password: f.password || undefined });
    setAliases(req.session.userId!, id, f.aliases);
    setFromName(req.session.userId!, id, f.fromName);
    await closeConnection(id).catch(() => {}); // next agent call logs in with the new settings
    res.redirect(`/dashboard?ok=1&test=${encodeURIComponent(t(`${f.label} ist gespeichert.`, `${f.label} is saved.`))}`);
  } catch (e) {
    next(e);
  }
});

router.post("/accounts/:id/test", requireLogin, loginLimiterIp, verifyCsrf, async (req, res, next) => {
  try {
    const { lang } = i18n(req);
    const a = getAccount(String(req.params.id));
    if (!a || a.user_id !== req.session.userId) return res.redirect("/dashboard");
    const tc = await testConnection({
      imapHost: a.imap_host, imapPort: a.imap_port, imapTls: a.imap_tls === 1,
      smtpHost: a.smtp_host, smtpPort: a.smtp_port, smtpTls: a.smtp_tls === 1,
      username: a.username, password: getAccountPassword(a),
    }, lang);
    const msg = `${a.label}. IMAP: ${tc.imap}. SMTP: ${tc.smtp}.`;
    res.redirect(`/dashboard?ok=${tc.ok ? 1 : 0}&test=${encodeURIComponent(msg)}`);
  } catch (e) {
    next(e);
  }
});

router.post("/accounts/:id/delete", requireLogin, verifyCsrf, (req, res, next) => {
  try {
    if (deleteAccount(String(req.params.id), req.session.userId!)) {
      void closeConnection(String(req.params.id)).catch(() => {});
    }
    res.redirect("/dashboard");
  } catch (e) {
    next(e);
  }
});

// -- Signaturen pro Postfach / signatures per mailbox --
type SigRow = { name: string; text: string; html: string; isDefault: boolean };

function signaturePage(req: Request, a: ImapAccount, rows: SigRow[], msg?: { kind: "error" | "success"; text: string }) {
  const { t } = i18n(req);
  const user = getUserById(req.session.userId!)!;
  const csrf = csrfField(req);
  // Always one empty block at the end for a new signature
  const all = [...rows, { name: "", text: "", html: "", isDefault: rows.length === 0 }];
  const blocks = all.map((r, i) => {
    const isNew = i === rows.length;
    return `
      <fieldset${i === 0 ? ' style="border-top:0;margin-top:0;padding-top:0;"' : ""}>
        <legend>${isNew ? t("Neue Signatur", "New signature") : escapeHtml(r.name)}</legend>
        <label for="sig_${i}_name">${t("Name", "Name")}</label>
        <input id="sig_${i}_name" type="text" name="sig_${i}_name" maxlength="60" value="${escapeHtml(r.name)}" placeholder="${t("z. B. Dienstlich oder Privat", "e.g. Business or Private")}">
        <label for="sig_${i}_text">${t("Text", "Text")}</label>
        <textarea id="sig_${i}_text" name="sig_${i}_text" rows="7" maxlength="5000" placeholder="Till Heidrich&#10;…">${escapeHtml(r.text)}</textarea>
        <details${r.html ? " open" : ""}>
          <summary>${t("HTML-Version (optional)", "HTML version (optional)")}</summary>
          <textarea name="sig_${i}_html" rows="6" maxlength="100000" class="mono">${escapeHtml(r.html)}</textarea>
        </details>
        <label class="check"><input type="radio" name="default" value="${i}"${r.isDefault ? " checked" : ""}><span>${t("Standard", "Default")}<small>${t("Diese Signatur nehmen Agenten, wenn nichts anderes passt.", "Agents use this one unless another fits better.")}</small></span></label>
        ${isNew ? "" : `<label class="check"><input type="checkbox" name="sig_${i}_delete" value="1"><span>${t("Löschen", "Delete")}</span></label>`}
      </fieldset>`;
  }).join("");
  return page(req, t("Signaturen", "Signatures"), `
    <div class="page-head">
      <h1>${t("Signaturen für", "Signatures for")} ${escapeHtml(a.label)}</h1>
      <p>${t("Mehrere Signaturen mit Namen sind möglich, etwa „Dienstlich“ und „Privat“. Agenten nehmen die passende: an Kunden die dienstliche, an Familie und Freunde die private, sonst den Standard. Du kannst einem Agenten auch sagen, welche er nehmen soll.", "Several named signatures are possible, e.g. “Business” and “Private”. Agents pick the fitting one: business for customers, private for family and friends, otherwise the default. You can also tell an agent which one to use.")}</p>
    </div>
    <div class="card">
      ${msg ? notice(msg.kind, msg.text) : ""}
      <form method="POST" action="/accounts/${encodeURIComponent(a.id)}/signature/suggest" class="btn-row" style="margin-bottom:var(--s5)">
        ${csrf}
        <button type="submit" class="btn-quiet">${t("Vorschlag aus Gesendet", "Suggest from Sent")}</button>
        <span class="hint">${t("Liest die letzten 12 gesendeten Mails und trägt, was sich am Ende wiederholt, als neue Signatur ein. Gespeichert wird erst mit „Speichern“.", "Reads the last 12 sent mails and fills in what repeats at the end as a new signature. Nothing is saved until you press “Save”.")}</span>
      </form>
      <form method="POST" action="/accounts/${encodeURIComponent(a.id)}/signature">
        ${csrf}
        <input type="hidden" name="sig_count" value="${all.length}">
        ${blocks}
        <div class="btn-row">
          <button type="submit">${t("Speichern", "Save")}</button>
          <a class="btn btn-quiet" href="/dashboard">${t("Abbrechen", "Cancel")}</a>
        </div>
      </form>
    </div>
  `, user.username, csrf, { narrow: true });
}

function ownAccount(req: Request): ImapAccount | null {
  const a = getAccount(String(req.params.id));
  return a && a.user_id === req.session.userId ? a : null;
}

const toRows = (list: { name: string; text: string; html: string | null; isDefault: boolean }[]): SigRow[] =>
  list.map((s) => ({ name: s.name, text: s.text, html: s.html ?? "", isDefault: s.isDefault }));

router.get("/accounts/:id/signature", requireLogin, (req, res) => {
  const a = ownAccount(req);
  if (!a) return res.redirect("/dashboard");
  res.send(signaturePage(req, a, toRows(getSignatures(req.session.userId!, a.id))));
});

router.post("/accounts/:id/signature", requireLogin, verifyCsrf, (req, res) => {
  const { t } = i18n(req);
  const a = ownAccount(req);
  if (!a) return res.redirect("/dashboard");
  const count = Math.min(Math.max(parseInt(String(req.body.sig_count), 10) || 0, 0), MAX_SIGNATURES + 1);
  const def = String(req.body.default ?? "");
  const rows: SigRow[] = [];
  for (let i = 0; i < count; i++) {
    if (req.body[`sig_${i}_delete`] === "1") continue;
    const text = str(req.body[`sig_${i}_text`], 5000);
    if (!text) continue; // empty block (e.g. the unused "new signature")
    rows.push({ name: str(req.body[`sig_${i}_name`], 60) || t("Standard", "Default"), text, html: str(req.body[`sig_${i}_html`], 100000), isDefault: def === String(i) });
  }
  try {
    setSignatures(req.session.userId!, a.id, rows.map((r) => ({ ...r, html: r.html || null })));
  } catch (e: any) {
    return res.send(signaturePage(req, a, rows, { kind: "error", text: e?.message || t("Nicht gespeichert.", "Not saved.") }));
  }
  const n = rows.length;
  res.redirect(`/dashboard?ok=1&test=${encodeURIComponent(t(`${a.label}: ${n} ${n === 1 ? "Signatur" : "Signaturen"} gespeichert.`, `${a.label}: ${n} signature${n === 1 ? "" : "s"} saved.`))}`);
});

router.post("/accounts/:id/signature/suggest", requireLogin, loginLimiterIp, verifyCsrf, async (req, res, next) => {
  try {
    const { t } = i18n(req);
    const a = ownAccount(req);
    if (!a) return res.redirect("/dashboard");
    const rows = toRows(getSignatures(req.session.userId!, a.id));
    let r: { signature: string | null; looked: number };
    try {
      r = await suggestSignatureFromSent(a.id);
    } catch (e: any) {
      return res.send(signaturePage(req, a, rows, { kind: "error", text: t("Gesendete Mails konnten nicht gelesen werden: ", "Could not read sent mails: ") + (e?.message || "") }));
    }
    if (!r.signature) {
      return res.send(signaturePage(req, a, rows, { kind: "error", text: t(`In ${r.looked} gesendeten Mails wiederholt sich am Ende nichts. Schreib die Signatur selbst oder bitte einen Agenten darum.`, `Nothing repeats at the end of ${r.looked} sent mails. Write the signature yourself or ask an agent.`) }));
    }
    const name = t("Aus Gesendet", "From Sent");
    res.send(signaturePage(req, a, [...rows, { name, text: r.signature, html: "", isDefault: rows.length === 0 }], { kind: "success", text: t(`Vorschlag aus ${r.looked} gesendeten Mails als „${name}“ eingetragen. Prüfen, umbenennen, speichern.`, `Suggestion from ${r.looked} sent mails added as “${name}”. Check, rename, save.`) }));
  } catch (e) {
    next(e);
  }
});

// -- Einstellungen / settings --
router.post("/settings", requireLogin, verifyCsrf, (req, res) => {
  const { t } = i18n(req);
  const n = Number(req.body.send_daily_limit);
  const d = Number(req.body.send_delay_seconds);
  if (!Number.isInteger(n) || n < 0 || n > 100000) return res.redirect("/dashboard");
  if (!Number.isInteger(d) || d < 0 || d > SEND_DELAY_MAX) return res.redirect("/dashboard");
  const confirm = req.body.send_confirm === "1";
  setSetting(req.session.userId!, "send_daily_limit", String(n));
  setSetting(req.session.userId!, "send_delay_seconds", String(d));
  setSetting(req.session.userId!, "send_confirm", confirm ? "1" : "0");
  const msg = [
    n === 0 ? t("Kein Sendelimit.", "No send limit.") : t(`Sendelimit: ${n} Mails pro 24 Stunden.`, `Send limit: ${n} mails per 24 hours.`),
    confirm ? t("Senden mit Bestätigung.", "Sending with confirmation.") : t("Senden ohne Bestätigung.", "Sending without confirmation."),
    d ? t(`Rücknahmefrist ${d} Sekunden.`, `Undo window ${d} seconds.`) : t("Keine Rücknahmefrist.", "No undo window."),
  ].join(" ");
  res.redirect(`/dashboard?ok=1&test=${encodeURIComponent(msg)}`);
});

router.post("/rules/:id/:action", requireLogin, verifyCsrf, async (req, res) => {
  const { t } = i18n(req);
  const id = Number(req.params.id);
  const action = String(req.params.action);
  const version = Number(req.body.version);
  let msg: string;
  let ok = 1;
  try {
    if (!Number.isInteger(id) || !["activate", "pause", "archive"].includes(action)) return res.redirect("/dashboard");
    if (action === "activate") {
      const r = await activateRule(req.session.userId!, id, version);
      msg = t(`Regel „${r.name}“ (Version ${r.version}) ist aktiv. Sie wirkt ab jetzt auf neue Mails.`, `Rule "${r.name}" (version ${r.version}) is active. It works on new mail from now on.`);
    } else {
      const r = setRuleStateByUser(req.session.userId!, id, action === "pause" ? "paused" : "archived");
      msg = action === "pause" ? t(`Regel „${r.name}“ pausiert.`, `Rule "${r.name}" paused.`) : t(`Regel „${r.name}“ archiviert.`, `Rule "${r.name}" archived.`);
    }
  } catch (e: any) {
    ok = 0;
    msg = /changed in the meantime/.test(e?.message || "") ? t("Die Regel wurde inzwischen geändert. Bitte die neue Version prüfen.", "The rule was changed in the meantime. Please check the new version.")
      : /read only/.test(e?.message || "") ? t("Das Postfach steht auf „Nur lesen“.", "The mailbox is set to read only.")
      : t("Das ging nicht: ", "That did not work: ") + String(e?.message || "").slice(0, 120);
  }
  res.redirect(`/dashboard?ok=${ok}&test=${encodeURIComponent(msg)}`);
});

router.post("/jobs/:id/:action", requireLogin, verifyCsrf, (req, res) => {
  const { t } = i18n(req);
  const id = Number(req.params.id);
  const action = String(req.params.action);
  if (!Number.isInteger(id) || !["pause", "resume", "cancel"].includes(action)) return res.redirect("/dashboard");
  let msg: string;
  try {
    const r = controlJobById(req.session.userId!, id, action as "pause" | "resume" | "cancel");
    msg = r.changed ? t(`Job ${id}: ${action === "pause" ? "angehalten" : action === "resume" ? "läuft weiter" : "abgebrochen"}.`, `Job ${id}: ${action === "pause" ? "paused" : action === "resume" ? "resumed" : "cancelled"}.`) : t("Nichts geändert.", "Nothing changed.");
  } catch {
    msg = t("Job nicht gefunden.", "Job not found.");
  }
  res.redirect(`/dashboard?ok=1&test=${encodeURIComponent(msg)}`);
});

router.post("/receipts/:id/:review", requireLogin, verifyCsrf, (req, res) => {
  const { t } = i18n(req);
  const id = Number(req.params.id);
  const review = String(req.params.review);
  if (!Number.isInteger(id) || !["confirmed", "ignored", "new"].includes(review)) return res.redirect("/dashboard");
  const changed = getDb().prepare("UPDATE receipts SET review = ?, updated_at = ? WHERE id = ? AND user_id = ?")
    .run(review, new Date().toISOString(), id, req.session.userId!).changes === 1;
  res.redirect(`/dashboard?ok=1&test=${encodeURIComponent(changed ? t("Beleg gespeichert.", "Receipt saved.") : t("Beleg nicht gefunden.", "Receipt not found."))}#receipts-h`);
});

router.get("/receipts/:year.csv", requireLogin, (req, res) => {
  const year = Number(req.params.year);
  if (!Number.isInteger(year) || year < 1990 || year > 2100) return res.status(404).end();
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="Belege-${year}.csv"`);
  res.setHeader("Cache-Control", "no-store");
  res.send(receiptsCsv(req.session.userId!, year));
});

router.get("/receipts/:year.zip", requireLogin, async (req, res) => {
  const year = Number(req.params.year);
  if (!Number.isInteger(year) || year < 1990 || year > 2100) return res.status(404).end();
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="Belege-${year}.zip"`);
  res.setHeader("Cache-Control", "no-store");
  // Built from IMAP while downloading; nothing is written to the server's disk
  const zip = new ZipStream((chunk) => { res.write(chunk); });
  try {
    for await (const f of receiptPdfs(req.session.userId!, year)) zip.add(f.name, f.data);
    zip.finish();
    res.end();
  } catch (e: any) {
    console.error("Receipt ZIP:", e?.message);
    res.destroy();
  }
});

router.post("/outbox/:id/cancel", requireLogin, verifyCsrf, (req, res) => {
  const { t } = i18n(req);
  const id = Number(req.params.id);
  const r = Number.isInteger(id) ? cancelQueued(req.session.userId!, id) : { cancelled: false, state: null };
  const msg = r.cancelled
    ? t("Zurückgenommen. Der Entwurf liegt weiter im Entwurfsordner.", "Taken back. The draft is still in the Drafts folder.")
    : r.state === "sent" ? t("Zu spät: Die Mail ist schon raus.", "Too late: the mail has already gone out.") : t("Nichts zurückzunehmen.", "Nothing to take back.");
  res.redirect(`/dashboard?ok=${r.cancelled ? 1 : 0}&test=${encodeURIComponent(msg)}`);
});

router.post("/accounts/:id/access", requireLogin, verifyCsrf, (req, res) => {
  const { lang, t } = i18n(req);
  const a = getAccount(String(req.params.id));
  if (!a || a.user_id !== req.session.userId) return res.redirect("/dashboard");
  const level = String(req.body.level) as AccessLevel;
  if (!ACCESS_LEVELS.includes(level)) return res.redirect("/dashboard");
  setAccessLevel(req.session.userId!, a.id, level);
  res.redirect(`/dashboard?ok=1&test=${encodeURIComponent(`${a.label}: ${pick(lang, ACCESS_LABEL[level], level)}. ${t("Gilt sofort.", "Applies immediately.")}`)}`);
});

// -- Schutz pro Postfach / protection per mailbox --
router.get("/accounts/:id/protection", requireLogin, (req, res) => {
  const { t } = i18n(req);
  const user = getUserById(req.session.userId!)!;
  const a = getAccount(String(req.params.id));
  if (!a || a.user_id !== user.id) return res.redirect("/dashboard");
  const o = getMailboxOptions(user.id, a.id);
  const check = (name: string, on: boolean, label: string, small: string, disabled = false) =>
    `<label class="check"><input type="checkbox" name="${name}" value="1"${on ? " checked" : ""}${disabled ? " disabled" : ""}><span>${label}<small>${small}</small></span></label>`;
  res.send(page(req, t("Schutz und Rechte", "Protection and permissions"), `
    <div class="page-head">
      <h1>${t("Schutz und Rechte", "Protection and permissions")}</h1>
      <p>${escapeHtml(a.label)} · ${escapeHtml(a.username)}</p>
    </div>
    <div class="card">
      ${notice("error", req.query.error as string | undefined)}
      <form method="POST" action="/accounts/${encodeURIComponent(a.id)}/protection">
        ${csrfField(req)}
        <fieldset>
          <legend>${t("Unsichtbare Absender", "Hidden senders")}</legend>
          <label for="hidden">${t("Mails dieser Absender sehen Agenten nicht", "Agents do not see mail from these senders")}</label>
          <textarea id="hidden" name="hidden" rows="5" maxlength="20000" placeholder="${t("bank.de&#10;praxis@beispiel.de&#10;*@*.krankenkasse.de", "bank.com&#10;doctor@example.com&#10;*@*.insurer.com")}">${escapeHtml(getHiddenSenders(user.id, a.id).join("\n"))}</textarea>
          <p class="hint">${t("Eine Adresse, Domain oder ein Muster pro Zeile. Diese Mails tauchen für Agenten nirgends auf: nicht in Listen, nicht lesbar, nicht änderbar, auch nicht bei Massenaktionen, Regeln und Belegen. In deinem Mailprogramm bleibt alles wie es ist.", "One address, domain or pattern per line. These mails do not show up for agents anywhere: not in lists, not readable, not changeable, also not in bulk actions, rules and receipts. Your mail app is not affected.")}</p>
        </fieldset>
        <fieldset>
          <legend>${t("Erlaubte Empfänger", "Allowed recipients")}</legend>
          <label for="recipients">${t("Entwürfe dieses Postfachs gehen nur an", "Drafts of this mailbox only go to")}</label>
          <textarea id="recipients" name="recipients" rows="5" maxlength="20000" placeholder="${t("kunde@beispiel.de&#10;heidrich-digital.de", "client@example.com&#10;example.org")}">${escapeHtml(getAllowedRecipients(user.id, a.id).join("\n"))}</textarea>
          <p class="hint">${t("Leer heißt: keine Einschränkung; Bestätigung und Tageslimit gelten weiter. Steht hier etwas, sendet die Brücke nur, wenn jeder Empfänger passt. Das schützt davor, dass eine präparierte Mail Daten nach außen schickt.", "Empty means no restriction; confirmation and daily limit still apply. If filled, the bridge only sends when every recipient matches. This protects against a crafted mail sending data out.")}</p>
        </fieldset>
        <fieldset>
          <legend>${t("Erweiterte Rechte (standardmäßig aus)", "Advanced permissions (off by default)")}</legend>
          ${check("allow_delete", o.allowDelete, t("Endgültiges Löschen erlauben", "Allow permanent deletion"), t("Agenten bekommen delete_messages: bis zu 100 Mails endgültig löschen, nach Vorschau und Bestätigung. Markierte Mails und Rechnungen bleiben geschützt. Nicht rückgängig zu machen.", "Agents get delete_messages: delete up to 100 mails for good, after a preview and confirmation. Starred mail and invoices stay protected. Cannot be undone."))}
          ${check("allow_links", o.allowAttachmentLinks, t("Download-Links für Anhänge erlauben", "Allow attachment download links"), t("Agenten können dir einen Link zu einem Anhang geben, den nur du angemeldet 60 Minuten lang öffnen kannst. Die Datei liegt nur im Arbeitsspeicher, nie auf der Festplatte.", "Agents can give you a link to an attachment that only you, logged in, can open for 60 minutes. The file is kept in memory only, never on disk."))}
          ${check("allow_raw", o.allowRawImap, t("Rohe IMAP-Befehle erlauben (Experten)", "Allow raw IMAP commands (experts)"), (config.allowRawImap ? "" : t("Auf diesem Server aus (ALLOW_RAW_IMAP). ", "Off on this server (ALLOW_RAW_IMAP). ")) + t("Agenten bekommen imap_command. Diese Befehle umgehen alle anderen Schutzregeln der Brücke, auch unsichtbare Absender und das Löschverbot.", "Agents get imap_command. These commands bypass all other protections of the bridge, including hidden senders and the delete ban."), !config.allowRawImap)}
        </fieldset>
        <div class="btn-row">
          <button type="submit">${t("Speichern", "Save")}</button>
          <a class="btn btn-quiet" href="/dashboard">${t("Abbrechen", "Cancel")}</a>
        </div>
      </form>
    </div>`, user.username, csrfField(req), { narrow: true }));
});

router.post("/accounts/:id/protection", requireLogin, verifyCsrf, (req, res) => {
  const { t } = i18n(req);
  const a = getAccount(String(req.params.id));
  if (!a || a.user_id !== req.session.userId) return res.redirect("/dashboard");
  const back = (msg: string) => res.redirect(`/accounts/${encodeURIComponent(a.id)}/protection?error=${encodeURIComponent(msg)}`);
  try {
    // Validate both lists before saving either
    setHiddenSenders(req.session.userId!, a.id, String(req.body.hidden || "").slice(0, 20000));
    setAllowedRecipients(req.session.userId!, a.id, String(req.body.recipients || "").slice(0, 20000));
  } catch (e: any) {
    return back(e?.message || "Invalid entry");
  }
  setMailboxOptions(req.session.userId!, a.id, {
    allowDelete: req.body.allow_delete === "1",
    allowAttachmentLinks: req.body.allow_links === "1",
    allowRawImap: config.allowRawImap && req.body.allow_raw === "1",
  });
  res.redirect(`/dashboard?ok=1&test=${encodeURIComponent(`${a.label}: ${t("Schutz gespeichert. Agenten sehen neue Werkzeuge nach dem erneuten Verbinden.", "Protection saved. Agents see new tools after reconnecting.")}`)}`);
});

router.get("/download/:token", requireLogin, (req, res) => {
  const e = takeAttachmentLink(String(req.params.token), req.session.userId!);
  if (!e) return res.status(404).send("Link not found or expired");
  res.setHeader("Content-Type", e.contentType);
  res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(e.filename)}`);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.send(e.data);
});

// -- Kalender / calendars --
router.get("/calendars/add", requireLogin, (req, res) => {
  const { t } = i18n(req);
  const user = getUserById(req.session.userId!)!;
  const error = req.query.error as string | undefined;
  res.send(page(req, t("Kalender verbinden", "Connect calendar"), `
    <div class="page-head">
      <h1>${t("Kalender verbinden", "Connect calendar")}</h1>
      <p>${t(
        "Für iCloud brauchst du deine Apple-ID und ein App-spezifisches Passwort. Das legst du auf account.apple.com unter „Anmeldung und Sicherheit“ an. Agenten können damit Termine lesen und anlegen, aber nicht löschen.",
        "For iCloud you need your Apple ID and an app-specific password, created on account.apple.com under “Sign-In and Security”. Agents can then read and create events, but not delete them.",
      )}</p>
    </div>
    <div class="card">
      ${notice("error", error)}
      <form method="POST" action="/calendars/add">
        ${csrfField(req)}
        <label for="label">${t("Name in der Übersicht", "Name in the overview")}</label>
        <input id="label" type="text" name="label" value="iCloud" required maxlength="100">
        <label for="base_url">${t("CalDAV-Server", "CalDAV server")}</label>
        <input id="base_url" type="url" name="base_url" value="https://caldav.icloud.com/" required maxlength="500">
        <label for="username">Apple ID</label>
        <input id="username" type="email" name="username" required maxlength="320" autocomplete="off">
        <label for="password">${t("App-spezifisches Passwort", "App-specific password")}</label>
        <input id="password" type="password" name="password" required maxlength="256" autocomplete="new-password" placeholder="xxxx-xxxx-xxxx-xxxx">
        <p class="hint">${t("Die Brücke meldet sich beim Speichern einmal an. Klappt das nicht, wird nichts gespeichert.", "The bridge logs in once when saving. If that fails, nothing is saved.")}</p>
        <div class="btn-row">
          <button type="submit">${t("Prüfen und speichern", "Check and save")}</button>
          <a class="btn btn-quiet" href="/dashboard">${t("Abbrechen", "Cancel")}</a>
        </div>
      </form>
    </div>
  `, user.username, csrfField(req), { narrow: true }));
});

router.post("/calendars/add", requireLogin, loginLimiterIp, verifyCsrf, async (req, res, next) => {
  try {
    const { t } = i18n(req);
    const fail = (m: string) => res.redirect("/calendars/add?error=" + encodeURIComponent(m));
    const label = str(req.body.label, 100);
    const baseUrl = str(req.body.base_url, 500);
    const username = str(req.body.username, 320);
    const password = typeof req.body.password === "string" ? req.body.password.slice(0, 256) : "";
    if (!label || !baseUrl || !username || !password) return fail(t("Bitte alle Felder ausfüllen.", "Please fill in all fields."));
    try {
      checkCalUrl(baseUrl);
    } catch (e: any) {
      return fail(e?.message || t("Dieser CalDAV-Server ist nicht erlaubt.", "This CalDAV server is not allowed."));
    }
    if (getCalendarAccountsByUser(req.session.userId!).length >= 5) return fail(t("Es sind höchstens 5 Kalender-Zugänge möglich.", "At most 5 calendar accounts are possible."));
    const acc = createCalendarAccount({ userId: req.session.userId!, label, baseUrl, username, password });
    let count = 0;
    try {
      count = (await listCalendars(acc)).length; // test the login right away
    } catch (e: any) {
      deleteCalendarAccount(acc.id, req.session.userId!);
      return fail(t("Verbindung fehlgeschlagen: ", "Connection failed: ") + (e?.message || t("unbekannter Fehler", "unknown error")));
    }
    res.redirect(`/dashboard?ok=1&test=${encodeURIComponent(t(`${label} ist verbunden, ${count} Kalender gefunden.`, `${label} is connected, ${count} calendars found.`))}`);
  } catch (e) {
    next(e);
  }
});

router.post("/calendars/:id/delete", requireLogin, verifyCsrf, (req, res) => {
  deleteCalendarAccount(String(req.params.id), req.session.userId!);
  res.redirect("/dashboard");
});

// -- Agent trennen / disconnect an agent --
router.post("/tokens/:id/revoke", requireLogin, verifyCsrf, (req, res) => {
  getDb().prepare("UPDATE oauth_tokens SET revoked = 1 WHERE id = ? AND user_id = ?")
    .run(req.params.id, req.session.userId!);
  res.redirect("/dashboard");
});

// -- Postfächer einer Verbindung ändern (ohne neu zu verbinden) / change the mailboxes of a connection --
function ownActiveToken(id: string, userId: string): any {
  return getDb().prepare(`
    SELECT t.*, c.client_name FROM oauth_tokens t LEFT JOIN oauth_clients c ON c.client_id = t.client_id
    WHERE t.id = ? AND t.user_id = ? AND t.revoked = 0
  `).get(id, userId);
}

router.get("/tokens/:id/accounts", requireLogin, (req, res) => {
  const { t } = i18n(req);
  const user = getUserById(req.session.userId!)!;
  const tk = ownActiveToken(String(req.params.id), user.id);
  if (!tk) return res.redirect("/dashboard");
  const granted = new Set(String(tk.account_ids || tk.account_id || "").split(",").filter(Boolean));
  const accounts = getAccountsByUser(user.id);
  const name = tk.client_name || String(tk.client_id).slice(0, 8) + "…";
  res.send(page(req, t("Postfächer der Verbindung", "Mailboxes of the connection"), `
    <div class="page-head">
      <h1>${t("Postfächer für", "Mailboxes for")} ${escapeHtml(name)}</h1>
      <p>${t("Gilt sofort, ohne neu zu verbinden. Die Rechte bleiben, wie sie beim Verbinden gewählt wurden.", "Applies immediately, no reconnect needed. Permissions stay as chosen when connecting.")}</p>
    </div>
    <div class="card">
      ${notice("error", req.query.error as string | undefined)}
      <form method="POST" action="/tokens/${encodeURIComponent(tk.id)}/accounts">
        ${csrfField(req)}
        <label class="check"><input type="checkbox" name="all_accounts" value="1"${tk.all_accounts ? " checked" : ""}><span>${t("Alle Postfächer, auch künftige", "All mailboxes, including future ones")}<small>${t("Ist das angehakt, gelten die einzelnen Häkchen unten nicht.", "When this is ticked, the single boxes below do not apply.")}</small></span></label>
        <fieldset>
          <legend>${t("Oder nur diese", "Or only these")}</legend>
          ${accounts.map((a) => `<label class="check"><input type="checkbox" name="account_${escapeHtml(a.id)}" value="1"${granted.has(a.id) ? " checked" : ""}><span>${escapeHtml(a.label)}<small class="mono">${escapeHtml(a.username)}</small></span></label>`).join("\n")}
        </fieldset>
        <div class="btn-row">
          <button type="submit">${t("Speichern", "Save")}</button>
          <a class="btn btn-quiet" href="/dashboard">${t("Abbrechen", "Cancel")}</a>
        </div>
      </form>
    </div>
  `, user.username, csrfField(req), { narrow: true }));
});

router.post("/tokens/:id/accounts", requireLogin, verifyCsrf, (req, res) => {
  const { t } = i18n(req);
  const userId = req.session.userId!;
  const id = String(req.params.id);
  const tk = ownActiveToken(id, userId);
  if (!tk) return res.redirect("/dashboard");
  const all = req.body.all_accounts === "1";
  const own = getAccountsByUser(userId).map((a) => a.id); // only the user's own mailboxes can be granted
  const chosen = all ? own : own.filter((aid) => req.body[`account_${aid}`]);
  if (chosen.length === 0) {
    return res.redirect(`/tokens/${encodeURIComponent(id)}/accounts?error=${encodeURIComponent(t("Bitte mindestens ein Postfach wählen, oder die Verbindung trennen.", "Choose at least one mailbox, or disconnect."))}`);
  }
  // Keep the primary account if it is still included, so running agent sessions stay valid
  const primary = chosen.includes(tk.account_id) ? tk.account_id : chosen[0];
  getDb().prepare("UPDATE oauth_tokens SET account_ids = ?, account_id = ?, all_accounts = ? WHERE id = ? AND user_id = ? AND revoked = 0")
    .run(chosen.join(","), primary, all ? 1 : 0, id, userId);
  res.redirect(`/dashboard?ok=1&test=${encodeURIComponent(t("Postfächer der Verbindung gespeichert.", "Mailboxes of the connection saved."))}`);
});

// -- Passwort ändern / change password --
router.get("/change-password", requireLogin, (req, res) => {
  const { t } = i18n(req);
  const user = getUserById(req.session.userId!)!;
  res.send(page(req, t("Passwort ändern", "Change password"), `
    <div class="page-head">
      <h1>${t("Passwort ändern", "Change password")}</h1>
      <p>${t("Danach sind alle anderen Browser abgemeldet, und jeder verbundene Agent muss neu freigegeben werden.", "Afterwards all other browsers are signed out, and every connected agent has to be authorised again.")}</p>
    </div>
    <div class="card">
      ${notice("error", req.query.error as string | undefined)}
      ${notice("success", req.query.success as string | undefined)}
      <form method="POST" action="/change-password">
        ${csrfField(req)}
        <label for="cur">${t("Aktuelles Passwort", "Current password")}</label>
        <input id="cur" type="password" name="current_password" required autocomplete="current-password">
        <label for="new">${t("Neues Passwort", "New password")}</label>
        <input id="new" type="password" name="new_password" required minlength="12" maxlength="128" autocomplete="new-password">
        <p class="hint">${t("Mindestens 12 Zeichen.", "At least 12 characters.")}</p>
        <label for="rep">${t("Neues Passwort wiederholen", "Repeat new password")}</label>
        <input id="rep" type="password" name="confirm_password" required minlength="12" maxlength="128" autocomplete="new-password">
        <div class="btn-row">
          <button type="submit">${t("Passwort ändern", "Change password")}</button>
          <a class="btn btn-quiet" href="/dashboard">${t("Abbrechen", "Cancel")}</a>
        </div>
      </form>
    </div>
  `, user.username, csrfField(req), { narrow: true }));
});

router.post("/change-password", requireLogin, loginLimiterIp, verifyCsrf, (req, res) => {
  const { t } = i18n(req);
  const { current_password, new_password, confirm_password } = req.body;
  const user = getUserById(req.session.userId!)!;
  const fail = (m: string) => res.redirect("/change-password?error=" + encodeURIComponent(m));
  if (!verifyUser(user.username, current_password)) return fail(t("Das aktuelle Passwort stimmt nicht.", "The current password is wrong."));
  if (typeof new_password !== "string" || new_password.length < 12 || new_password.length > 128) return fail(t("Das neue Passwort braucht 12 bis 128 Zeichen.", "The new password needs 12 to 128 characters."));
  if (new_password !== confirm_password) return fail(t("Die beiden neuen Passwörter sind nicht gleich.", "The two new passwords do not match."));

  const db = getDb();
  db.transaction(() => {
    changePassword(user.id, new_password);
    // A new password invalidates every agent connection, too
    db.prepare("UPDATE oauth_tokens SET revoked = 1 WHERE user_id = ?").run(user.id);
    db.prepare("DELETE FROM oauth_codes WHERE user_id = ?").run(user.id);
  })();
  destroyUserSessions(user.id, req.sessionID); // log out other browsers
  res.redirect("/change-password?success=" + encodeURIComponent(t("Passwort geändert. Verbinde deine Agenten neu.", "Password changed. Reconnect your agents.")));
});

// -- Benutzernamen ändern (mit aktuellem Passwort; Agenten bleiben verbunden) / change username --
router.get("/change-username", requireLogin, (req, res) => {
  const { t } = i18n(req);
  const user = getUserById(req.session.userId!)!;
  res.send(page(req, t("Benutzernamen ändern", "Change username"), `
    <div class="page-head">
      <h1>${t("Benutzernamen ändern", "Change username")}</h1>
      <p>${t("Aktuell", "Current")}: <span class="mono">${escapeHtml(user.username)}</span>. ${t("Andere Browser werden abgemeldet, verbundene Agenten bleiben verbunden.", "Other browsers are signed out, connected agents stay connected.")}</p>
    </div>
    <div class="card">
      ${notice("error", req.query.error as string | undefined)}
      ${notice("success", req.query.success as string | undefined)}
      <form method="POST" action="/change-username">
        ${csrfField(req)}
        <label for="nu">${t("Neuer Benutzername", "New username")}</label>
        <input id="nu" type="text" name="new_username" required minlength="3" maxlength="64" pattern="[a-zA-Z0-9_.\\-]+" autocomplete="username">
        <p class="hint">${t("Buchstaben, Ziffern, Punkt, Bindestrich und Unterstrich.", "Letters, digits, dot, hyphen and underscore.")}</p>
        <label for="cur">${t("Aktuelles Passwort", "Current password")}</label>
        <input id="cur" type="password" name="current_password" required autocomplete="current-password">
        <div class="btn-row">
          <button type="submit">${t("Benutzernamen ändern", "Change username")}</button>
          <a class="btn btn-quiet" href="/dashboard">${t("Abbrechen", "Cancel")}</a>
        </div>
      </form>
    </div>
  `, user.username, csrfField(req), { narrow: true }));
});

router.post("/change-username", requireLogin, loginLimiterIp, verifyCsrf, (req, res, next) => {
  const { t } = i18n(req);
  const { new_username, current_password } = req.body;
  const user = getUserById(req.session.userId!)!;
  const fail = (m: string) => res.redirect("/change-username?error=" + encodeURIComponent(m));
  if (!verifyUser(user.username, current_password)) return fail(t("Das aktuelle Passwort stimmt nicht.", "The current password is wrong."));
  if (typeof new_username !== "string" || new_username.length < 3 || new_username.length > 64) return fail(t("Der Benutzername braucht 3 bis 64 Zeichen.", "The username needs 3 to 64 characters."));
  if (!/^[a-zA-Z0-9_.-]+$/.test(new_username)) return fail(t("Erlaubt sind Buchstaben, Ziffern, Punkt, Bindestrich und Unterstrich.", "Allowed are letters, digits, dot, hyphen and underscore."));
  if (new_username === user.username) return fail(t("Das ist bereits dein Benutzername.", "That already is your username."));
  try {
    getDb().prepare("UPDATE users SET username = ? WHERE id = ?").run(new_username, user.id);
  } catch (e: any) {
    if (String(e?.message).includes("UNIQUE")) return fail(t("Dieser Benutzername ist vergeben.", "This username is taken."));
    return next(e);
  }
  destroyUserSessions(user.id, req.sessionID); // log out other browsers
  res.redirect("/change-username?success=" + encodeURIComponent(t("Benutzername geändert.", "Username changed.")));
});

// -- Start --
router.get("/", (req, res) => {
  res.redirect(req.session.userId ? "/dashboard" : "/login");
});

function requireLogin(req: Request, res: Response, next: NextFunction) {
  if (!req.session.userId || !getUserById(req.session.userId)) {
    if (req.method === "GET") req.session.returnTo = req.originalUrl;
    return res.redirect("/login");
  }
  next();
}

export default router;
