import { config } from "../config.js";
import { Router } from "express";
import type { Response } from "express";
import { getDb } from "../db/database.js";
import { getAccountsByUser } from "../imap/accounts.js";
import { SCOPES } from "../types.js";
import type { OAuthClient } from "../types.js";
import { escapeHtml } from "../web/views/escapeHtml.js";
import { layout } from "../web/views/layout.js";
import { langOf, tr, type Lang } from "../web/i18n.js";
import { csrfField, verifyCsrf } from "../web/csrf.js";
import { CODE_CHALLENGE_RE } from "./pkce.js";
import { hashToken, newToken } from "./tokenHash.js";

const router = Router();

type Params = { client_id: string; redirect_uri: string; state?: string; code_challenge: string; code_challenge_method: string };

/** Validate the request against the registered client. Returns an error message or the client. */
function validate(p: Partial<Params>): { error: string } | { client: OAuthClient } {
  if (!p.client_id || !p.redirect_uri || !p.code_challenge) {
    return { error: "Missing required parameters: client_id, redirect_uri, code_challenge" };
  }
  if (p.code_challenge_method && p.code_challenge_method !== "S256") {
    return { error: "Only S256 code_challenge_method is supported" };
  }
  if (!CODE_CHALLENGE_RE.test(p.code_challenge)) {
    return { error: "Invalid code_challenge" };
  }
  if (p.state !== undefined && (typeof p.state !== "string" || p.state.length > 1000)) {
    return { error: "Invalid state" };
  }
  const client = getDb().prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(p.client_id) as OAuthClient | undefined;
  if (!client) return { error: "Unknown client_id" };
  const allowedUris: string[] = JSON.parse(client.redirect_uris);
  if (!allowedUris.includes(p.redirect_uri)) return { error: "redirect_uri not registered for this client" };
  return { client };
}

/** CSP form-action also governs the redirect after the consent form is submitted (Chrome). */
function allowRedirectTarget(res: Response, redirectUri: string) {
  const origin = new URL(redirectUri).origin;
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${origin}; frame-ancestors 'none'; base-uri 'none'`,
  );
}

router.get("/oauth/authorize", (req, res) => {
  const q = req.query as Record<string, string>;
  if (q.response_type !== "code") {
    return res.status(400).send("Unsupported response_type. Must be 'code'.");
  }
  const v = validate(q);
  if ("error" in v) return res.status(400).send(escapeHtml(v.error));

  // If not logged in, redirect to login with return URL
  if (!req.session.userId) {
    req.session.returnTo = req.originalUrl;
    return res.redirect("/login");
  }

  const accounts = getAccountsByUser(req.session.userId);
  const requestedScopes = q.scope ? q.scope.split(" ") : Object.keys(SCOPES);

  allowRedirectTarget(res, q.redirect_uri);
  res.setHeader("Cache-Control", "no-store");
  res.send(renderConsentPage({
    clientName: v.client.client_name || v.client.client_id,
    redirectHost: new URL(q.redirect_uri).host,
    requestedScopes,
    accounts,
    csrf: csrfField(req),
    lang: langOf(req),
    path: req.originalUrl, // the DE/EN switch returns to this consent page, not to /
    query: {
      client_id: q.client_id,
      redirect_uri: q.redirect_uri,
      state: q.state ?? "",
      code_challenge: q.code_challenge,
      code_challenge_method: "S256",
    },
  }));
});

router.post("/oauth/authorize", verifyCsrf, (req, res) => {
  if (!req.session.userId) {
    return res.status(401).send(tr(langOf(req))("Nicht angemeldet.", "Not signed in."));
  }

  const p = req.body as Params & { action?: string };
  const v = validate(p);
  if ("error" in v) return res.status(400).send(escapeHtml(v.error));

  const redirectUrl = new URL(p.redirect_uri);
  if (p.state) redirectUrl.searchParams.set("state", p.state);

  if (p.action === "deny") {
    redirectUrl.searchParams.set("error", "access_denied");
    return res.redirect(redirectUrl.toString());
  }

  const grantedScopes = Object.keys(SCOPES)
    .filter((s) => s !== "mail:send" || config.allowSend)
    .filter((s) => req.body[`scope_${s}`]);
  if (grantedScopes.length === 0) {
    return res.status(400).send(tr(langOf(req))("Bitte mindestens ein Recht freigeben.", "Please grant at least one permission."));
  }
  // Several mailboxes per connection: checkboxes account_<id>. Only the user's own accounts count.
  const accounts = getAccountsByUser(req.session.userId);
  const allAccounts = req.body.all_accounts === "1";
  const accountIds = allAccounts ? accounts.map((a) => a.id) : accounts.map((a) => a.id).filter((id) => req.body[`account_${id}`]);
  if (accountIds.length === 0) {
    return res.status(400).send(tr(langOf(req))("Bitte mindestens ein Postfach auswählen.", "Please select at least one mailbox."));
  }

  const code = newToken();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  getDb().prepare(`
    INSERT INTO oauth_codes (code, client_id, user_id, account_id, account_ids, redirect_uri, scopes, code_challenge, expires_at, all_accounts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(hashToken(code), p.client_id, req.session.userId, accountIds[0], accountIds.join(","), p.redirect_uri, grantedScopes.join(" "), p.code_challenge, expiresAt, allAccounts ? 1 : 0);

  redirectUrl.searchParams.set("code", code);
  res.redirect(redirectUrl.toString());
});

const SCOPE_TEXT: Record<string, { de: [string, string]; en: [string, string] }> = {
  "mail:folders": { de: ["Ordner sehen", "Liste der Ordner in den freigegebenen Postfächern"], en: ["See folders", "List of folders in the selected mailboxes"] },
  "mail:read": { de: ["Mails und Anhänge lesen", "auch die Übersicht „Was steht an“ und die Signatur"], en: ["Read mails and attachments", "including the “what needs attention” overview and the signature"] },
  "mail:search": { de: ["Suchen", "in allen Ordnern der freigegebenen Postfächer"], en: ["Search", "in all folders of the selected mailboxes"] },
  "mail:modify": { de: ["Sortieren", "verschieben, markieren, in den Papierkorb legen, Newsletter per Ein-Klick abbestellen. Endgültig löschen geht nicht."], en: ["Organise", "move, flag, move to trash, one-click unsubscribe from newsletters. Nothing is deleted for good."] },
  "mail:draft": { de: ["Entwürfe anlegen", "auch mit Anhängen, HTML und Signatur. Es wird nichts verschickt."], en: ["Create drafts", "with attachments, HTML and signature. Nothing is sent."] },
  "mail:send": { de: ["Selbst senden", "fertige Entwürfe verschicken, im Rahmen des Sendelimits"], en: ["Send by itself", "send finished drafts, within the send limit"] },
  "cal:read": { de: ["Kalender lesen", "Termine aus den verbundenen Kalendern"], en: ["Read calendars", "events from the connected calendars"] },
  "cal:write": { de: ["Termine anlegen", "neue Termine eintragen. Löschen geht nicht."], en: ["Create events", "add new events. Deleting is not possible."] },
};

function renderConsentPage(opts: {
  clientName: string;
  redirectHost: string;
  requestedScopes: string[];
  accounts: { id: string; label: string; username: string }[];
  csrf: string;
  query: Record<string, string>;
  lang: Lang;
  path: string;
}): string {
  const t = tr(opts.lang);
  const scopeCheckboxes = opts.requestedScopes
    .filter((s): s is keyof typeof SCOPES => s in SCOPES)
    // Sending is switched off server-wide unless ALLOW_SEND is set
    .filter((s) => s !== "mail:send" || config.allowSend)
    .map((s) => {
      const [title, desc] = SCOPE_TEXT[s]?.[opts.lang] || [s, SCOPES[s]];
      return `<label class="check"><input type="checkbox" name="scope_${s}" value="1"${s === "mail:send" ? "" : " checked"}><span>${escapeHtml(title)}<small>${escapeHtml(desc)}</small></span></label>`;
    })
    .join("\n");

  const accountOptions = opts.accounts
    .map((a) => `<label class="check"><input type="checkbox" name="account_${escapeHtml(a.id)}" value="1" checked><span>${escapeHtml(a.label)}<small class="mono">${escapeHtml(a.username)}</small></span></label>`)
    .join("\n");

  const hiddenFields = Object.entries(opts.query)
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
    .join("\n");

  return layout(t("Zugriff freigeben", "Authorise access"), `
    <div class="page-head">
      <h1>${escapeHtml(opts.clientName)} ${t("möchte auf deine Mails zugreifen", "wants to access your mail")}</h1>
      <p>${t("Nach der Freigabe geht es zurück zu", "After you approve, you return to")} <span class="mono">${escapeHtml(opts.redirectHost)}</span>. ${t("Gib nur frei, wenn du diese Verbindung gerade selbst gestartet hast.", "Only approve if you started this connection yourself just now.")}</p>
    </div>
    <div class="card">
      <form method="POST" action="/oauth/authorize">
        ${opts.csrf}
        ${hiddenFields}
        <fieldset style="border-top:0;margin-top:0;padding-top:0;">
          <legend>${t("Postfächer", "Mailboxes")}</legend>
          ${opts.accounts.length > 0
            ? accountOptions + `<label class="check"><input type="checkbox" name="all_accounts" value="1"><span>${t("Alle Postfächer, auch künftige", "All mailboxes, including future ones")}<small>${t("Neue Postfächer aus dem Dashboard kommen automatisch dazu. Ändern lässt sich das jederzeit im Dashboard.", "Mailboxes you add later are included automatically. You can change this any time in the dashboard.")}</small></span></label>`
            : `<div class="error">${t("Es ist noch kein Postfach eingerichtet.", "No mailbox is set up yet.")} <a href="/accounts/add">${t("Erst ein Postfach hinzufügen", "Add a mailbox first")}</a>.</div>`}
        </fieldset>
        <fieldset>
          <legend>${t("Rechte", "Permissions")}</legend>
          ${scopeCheckboxes}
        </fieldset>
        <div class="btn-row">
          <button type="submit" name="action" value="allow">${t("Freigeben", "Approve")}</button>
          <button type="submit" name="action" value="deny" class="deny" formnovalidate>${t("Ablehnen", "Deny")}</button>
        </div>
      </form>
    </div>
  `, undefined, "", { narrow: true, lang: opts.lang, path: opts.path });
}

export default router;
