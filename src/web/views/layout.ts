import { escapeHtml } from "./escapeHtml.js";
import { tr, type Lang } from "../i18n.js";

/**
 * Mail Bridge design system ("Poststelle").
 * Intent: Wer die Brücke betreibt, richtet Postfächer ein, verbindet KI-Agenten und prüft im Eingangsbuch, was sie getan haben.
 * Feel: eine ruhige Poststelle. Papier, Tinte, ein roter Poststempel als einziges Signal.
 * Palette: warmes Papier (Hue 85) für Flächen, Tintenblau (Hue 258) für Aktionen, Stempelrot (Hue 27)
 *   nur für den Poststempel und für Löschen. Grün nur für "ok".
 * Depth: nur Linien wie in einem Kassenbuch, keine Schatten.
 * Type: Systemschrift (SF Pro auf Apple-Geräten, passend zu Apple Mail), Monospace für Adressen,
 *   Zeiten und Werkzeugnamen wie auf einem Stempel.
 * Spacing: 4-px-Raster.
 */
export const STYLES = `
:root {
  --paper: oklch(97.6% 0.007 85);
  --sheet: oklch(99.4% 0.003 85);
  --sheet-sunk: oklch(96% 0.008 85);
  --rule: oklch(89.5% 0.01 85);
  --rule-strong: oklch(80% 0.012 85);
  --ink: oklch(23% 0.02 262);
  --ink-2: oklch(40% 0.018 262);
  --ink-3: oklch(54% 0.014 262);
  --tinte: oklch(43% 0.13 258);
  --tinte-hover: oklch(37% 0.13 258);
  --tinte-wash: oklch(95.5% 0.022 258);
  --stempel: oklch(50% 0.17 27);
  --stempel-wash: oklch(95.5% 0.03 27);
  --gruen: oklch(46% 0.11 150);
  --gruen-wash: oklch(95.5% 0.035 150);
  --font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --font-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
  --s1: 4px; --s2: 8px; --s3: 12px; --s4: 16px; --s5: 20px; --s6: 24px; --s8: 32px; --s10: 40px; --s12: 48px;
  --radius: 10px;
  --ease: cubic-bezier(0.4, 0, 0.2, 1);
  color-scheme: light;
}
* { box-sizing: border-box; margin: 0; padding: 0; }
html { -webkit-text-size-adjust: 100%; }
body { font-family: var(--font-sans); font-size: 15px; line-height: 1.5; background: var(--paper); color: var(--ink); }
a { color: var(--tinte); text-underline-offset: 2px; }
a:hover { color: var(--tinte-hover); }
code, .mono { font-family: var(--font-mono); font-size: 0.86em; }
:focus-visible { outline: 2px solid var(--tinte); outline-offset: 2px; border-radius: 4px; }

/* Kopfzeile */
.topbar { border-bottom: 1px solid var(--rule); background: var(--paper); }
.topbar-inner { max-width: 1000px; margin: 0 auto; padding: var(--s3) var(--s5); display: flex; align-items: center; justify-content: space-between; gap: var(--s4); }
.wordmark { display: flex; align-items: center; gap: var(--s2); font-weight: 700; letter-spacing: -0.01em; color: var(--ink); text-decoration: none; }
.wordmark svg { flex: none; }
.topbar-nav { display: flex; align-items: center; gap: var(--s4); font-size: 14px; color: var(--ink-2); }
.topbar-nav a { text-decoration: none; color: var(--ink-2); }
.topbar-nav a:hover { color: var(--ink); }
.linkbtn { background: none; border: 0; padding: 0; margin: 0; font: inherit; color: var(--ink-2); cursor: pointer; min-height: auto; }
.lang { font-family: var(--font-mono); font-size: 12px; letter-spacing: .06em; border: 1px solid var(--rule); border-radius: 4px; padding: 2px 6px; }
.linkbtn:hover { color: var(--ink); background: none; }

.page { max-width: 1000px; margin: 0 auto; padding: var(--s8) var(--s5) var(--s12); }
.page.narrow { max-width: 560px; }
.page-head { margin-bottom: var(--s6); }
.page-head h1 { font-size: 28px; line-height: 1.15; letter-spacing: -0.02em; font-weight: 700; text-wrap: balance; }
.page-head p { color: var(--ink-2); margin-top: var(--s2); max-width: 62ch; }

h1 { font-size: 24px; letter-spacing: -0.02em; line-height: 1.2; }
h2 { font-size: 17px; letter-spacing: -0.01em; line-height: 1.3; font-weight: 650; }
h3 { font-size: 14px; font-weight: 650; color: var(--ink-2); margin: var(--s6) 0 var(--s1); }

/* Fläche (alte Klasse .card bleibt gültig) */
.card, .sheet { background: var(--sheet); border: 1px solid var(--rule); border-radius: var(--radius); padding: var(--s6); margin-bottom: var(--s5); }
.card > h2:first-child, .sheet > h2:first-child { margin-bottom: var(--s4); }
.section-head { display: flex; align-items: baseline; justify-content: space-between; gap: var(--s4); margin-bottom: var(--s4); flex-wrap: wrap; }
.section-head p { color: var(--ink-3); font-size: 13px; }
.eyebrow { font-family: var(--font-mono); font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--ink-3); }
.muted, .small { color: var(--ink-3); font-size: 13px; }
.empty { color: var(--ink-3); font-size: 14px; padding: var(--s4) 0; }

/* Anschrift für Agenten + Poststempel */
.anschrift { display: grid; grid-template-columns: 1fr auto; gap: var(--s6); align-items: center;
  background: var(--sheet); border: 1px dashed var(--rule-strong); border-radius: var(--radius); padding: var(--s6); margin-bottom: var(--s5); }
.address { display: block; margin: var(--s2) 0 var(--s3); font-family: var(--font-mono); font-size: 15px; color: var(--ink);
  background: var(--sheet-sunk); border: 1px solid var(--rule); border-radius: 8px; padding: var(--s3) var(--s4);
  user-select: all; -webkit-user-select: all; cursor: text; overflow-wrap: anywhere; }
.anschrift p { color: var(--ink-2); font-size: 13.5px; max-width: 60ch; }
.postmark { width: 128px; height: 128px; border-radius: 50%; border: 2px solid var(--stempel); color: var(--stempel);
  display: grid; place-content: center; text-align: center; transform: rotate(-8deg); position: relative; flex: none; }
.postmark::before { content: ""; position: absolute; inset: 5px; border-radius: 50%; border: 1px solid currentColor; opacity: 0.55; }
.postmark.off { border-color: var(--ink-3); color: var(--ink-3); }
.postmark b { font-family: var(--font-mono); font-size: 13px; letter-spacing: 0.1em; display: block; }
.postmark span { font-family: var(--font-mono); font-size: 11px; display: block; margin-top: 2px; font-variant-numeric: tabular-nums; }

/* Kennzahlen */
.stats { display: grid; grid-template-columns: repeat(4, 1fr); border: 1px solid var(--rule); border-radius: var(--radius); background: var(--sheet); margin-bottom: var(--s5); }
.stat { padding: var(--s4) var(--s5); border-left: 1px solid var(--rule); }
.stat:first-child { border-left: 0; }
.stat b { display: block; font-family: var(--font-mono); font-size: 24px; font-weight: 600; font-variant-numeric: tabular-nums; letter-spacing: -0.02em; }
.stat span { font-size: 12.5px; color: var(--ink-3); }

/* Tabellen wie ein Eingangsbuch */
.scroll { overflow-x: auto; -webkit-overflow-scrolling: touch; margin: 0 calc(var(--s6) * -1); padding: 0 var(--s6); }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
th { text-align: left; font-weight: 500; font-size: 12px; color: var(--ink-3); padding: var(--s2) var(--s3); border-bottom: 1px solid var(--rule-strong); white-space: nowrap; }
td { padding: var(--s3); border-bottom: 1px solid var(--rule); vertical-align: middle; }
tr:last-child td { border-bottom: 0; }
th:first-child, td:first-child { padding-left: 0; }
th:last-child, td:last-child { padding-right: 0; }
td.actions { text-align: right; white-space: nowrap; }
td.actions form { display: inline; }
td .sub { display: block; font-family: var(--font-mono); font-size: 12.5px; color: var(--ink-3); margin-top: 2px; overflow-wrap: anywhere; }
.time { font-family: var(--font-mono); font-size: 12.5px; color: var(--ink-2); white-space: nowrap; font-variant-numeric: tabular-nums; }
.chips { display: flex; flex-wrap: wrap; gap: var(--s1); }
.chip { font-size: 12px; padding: 1px 8px; border-radius: 999px; background: var(--sheet-sunk); border: 1px solid var(--rule); color: var(--ink-2); white-space: nowrap; }
.chip.send { background: var(--stempel-wash); border-color: oklch(85% 0.06 27); color: var(--stempel); }
.tag-ok, .tag-err { font-family: var(--font-mono); font-size: 11.5px; padding: 1px 7px; border-radius: 4px; }
.tag-ok { color: var(--gruen); background: var(--gruen-wash); }
.tag-err { color: var(--stempel); background: var(--stempel-wash); }

/* Formulare */
form { margin: 0; }
label { display: block; font-size: 13.5px; font-weight: 550; color: var(--ink-2); margin: var(--s4) 0 var(--s1); }
input[type="text"], input[type="password"], input[type="number"], input[type="url"], input[type="email"], select, textarea {
  width: 100%; min-height: 44px; padding: var(--s2) var(--s3); font: inherit; font-size: 15px; color: var(--ink);
  background: var(--sheet-sunk); border: 1px solid var(--rule-strong); border-radius: 8px;
  transition: border-color 120ms var(--ease), background-color 120ms var(--ease); }
textarea { min-height: 88px; resize: vertical; font-family: var(--font-mono); font-size: 14px; line-height: 1.5; }
input:focus, select:focus, textarea:focus { outline: none; border-color: var(--tinte); background: var(--sheet); box-shadow: 0 0 0 3px var(--tinte-wash); }
input[type="checkbox"] { width: 18px; height: 18px; accent-color: var(--tinte); flex: none; margin-top: 2px; }
.preset { padding-block: var(--s4); }
.preset .hint { margin-bottom: 0; }
.inline { display: flex; gap: var(--s2); align-items: center; }
.inline select { flex: 1; margin: 0; }
.inline button { margin: 0; white-space: nowrap; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; border: 0; }
.check { display: flex; gap: var(--s3); align-items: flex-start; font-weight: 400; color: var(--ink); margin: var(--s3) 0; cursor: pointer; }
.check small { display: block; color: var(--ink-3); font-size: 12.5px; }
.row { display: grid; grid-template-columns: 1fr 120px 140px; gap: var(--s3); }
.hint { font-size: 13px; color: var(--ink-3); margin-top: var(--s2); }
fieldset { border: 0; border-top: 1px solid var(--rule); margin-top: var(--s6); padding-top: var(--s2); }
legend { font-size: 13px; font-weight: 650; color: var(--ink); padding-right: var(--s2); }
details { margin-top: var(--s4); background: var(--sheet-sunk); border: 1px solid var(--rule); border-radius: 8px; padding: var(--s3) var(--s4); font-size: 13.5px; }
summary { cursor: pointer; font-weight: 550; color: var(--ink-2); }
details table { margin-top: var(--s2); font-size: 13px; }
details td { padding: var(--s1) var(--s2); }

/* Knöpfe */
button, .btn { display: inline-flex; align-items: center; justify-content: center; gap: var(--s2); min-height: 44px; padding: 0 var(--s5);
  font: inherit; font-size: 14.5px; font-weight: 600; text-decoration: none; color: var(--sheet);
  background: var(--tinte); border: 1px solid var(--tinte); border-radius: 8px; cursor: pointer; margin-top: var(--s5);
  transition: background-color 120ms var(--ease), transform 100ms var(--ease); }
button:hover, .btn:hover { background: var(--tinte-hover); border-color: var(--tinte-hover); color: var(--sheet); }
button:active, .btn:active { transform: scale(0.98); }
.btn-quiet { background: transparent; color: var(--ink); border-color: var(--rule-strong); }
.btn-quiet:hover { background: var(--sheet-sunk); color: var(--ink); border-color: var(--rule-strong); }
.btn-danger, .deny { background: transparent; color: var(--stempel); border-color: oklch(85% 0.06 27); }
.btn-danger:hover, .deny:hover { background: var(--stempel-wash); color: var(--stempel); border-color: var(--stempel); }
.btn-sm { min-height: 34px; padding: 0 var(--s3); font-size: 13px; font-weight: 550; margin: 0 0 0 var(--s1); }
.btn-row { display: flex; gap: var(--s2); flex-wrap: wrap; margin-top: var(--s5); }
.btn-row > * { margin-top: 0; }

/* Meldungen (alte Klassen .error/.success bleiben gültig) */
.error, .success, .notice { padding: var(--s3) var(--s4); border-radius: 8px; margin-bottom: var(--s4); font-size: 14px; border: 1px solid; overflow-wrap: anywhere; }
.error { color: var(--stempel); background: var(--stempel-wash); border-color: oklch(86% 0.05 27); }
.success { color: var(--gruen); background: var(--gruen-wash); border-color: oklch(86% 0.05 150); }

.grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: var(--s5); margin-bottom: var(--s5); }
.grid-2 > .card { margin-bottom: 0; }

@media (max-width: 720px) {
  .page { padding: var(--s6) var(--s4) var(--s10); }
  .anschrift { grid-template-columns: 1fr; }
  .postmark { width: 104px; height: 104px; justify-self: end; margin-top: calc(var(--s4) * -1); }
  .stats { grid-template-columns: repeat(2, 1fr); }
  .stat:nth-child(3) { border-left: 0; }
  .stat:nth-child(n+3) { border-top: 1px solid var(--rule); }
  .grid-2 { grid-template-columns: 1fr; }
  .row { grid-template-columns: 1fr 1fr; }
  .row > :first-child { grid-column: 1 / -1; }
  .card, .sheet, .anschrift { padding: var(--s5); }
  .scroll { margin: 0; padding: 0; overflow: visible; }
  .scroll thead { display: none; }
  .scroll table, .scroll tbody, .scroll tr, .scroll td { display: block; width: 100%; }
  .scroll tr { padding: var(--s3) 0; border-bottom: 1px solid var(--rule); }
  .scroll tr:last-child { border-bottom: 0; }
  .scroll td { border: 0 !important; padding: 2px 0 !important; overflow-wrap: anywhere; }
  .scroll td.actions { display: flex; flex-wrap: wrap; justify-content: flex-start; gap: var(--s2); padding-top: var(--s2) !important; }
  .topbar-nav .mono { display: none; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition-duration: 0.01ms !important; animation-duration: 0.01ms !important; }
}
`;

const MARK = `<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><rect x="3" y="5.5" width="18" height="13" rx="2"/><path d="M3.5 7l8.5 6 8.5-6"/></svg>`;

export function layout(title: string, body: string, username?: string, csrfField = "", opts: { narrow?: boolean; lang?: Lang; path?: string } = {}): string {
  const narrow = opts.narrow ?? !username;
  const lang: Lang = opts.lang ?? "de";
  const t = tr(lang);
  const back = encodeURIComponent(opts.path && /^\/(?![\/\\])/.test(opts.path) && !/[\x00-\x1f]/.test(opts.path) ? opts.path : "/");
  const other: Lang = lang === "de" ? "en" : "de";
  const switcher = `<a class="lang" href="/lang/${other}?back=${back}" hreflang="${other}" lang="${other}" title="${other === "en" ? "English" : "Deutsch"}">${other.toUpperCase()}</a>`;
  return `<!DOCTYPE html>
<html lang="${lang}"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)} · Mail Bridge</title>
<style>${STYLES}</style>
</head><body>
<header class="topbar"><div class="topbar-inner">
  <a class="wordmark" href="${username ? "/dashboard" : "/login"}">${MARK}<span>Mail Bridge</span></a>
  <nav class="topbar-nav" aria-label="${t("Konto", "Account")}">
    ${username
      ? `<span class="mono">${escapeHtml(username)}</span><a href="/dashboard">${t("Übersicht", "Overview")}</a>${csrfField ? `<form method="POST" action="/logout">${csrfField}<button type="submit" class="linkbtn">${t("Abmelden", "Sign out")}</button></form>` : `<a href="/logout">${t("Abmelden", "Sign out")}</a>`}`
      : ``
    }
    ${switcher}
  </nav>
</div></header>
<main class="page${narrow ? " narrow" : ""}">
  ${body}
</main>
</body></html>`;
}
