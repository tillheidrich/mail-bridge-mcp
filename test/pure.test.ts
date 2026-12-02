import { test } from "node:test";
import assert from "node:assert/strict";
import { isPrivate } from "../src/imap/hostCheck.js";
import { parseListUnsubscribe, parseMailto, checkOneClickUrl } from "../src/net/oneClick.js";
import { PROVIDERS, findProvider } from "../src/imap/providers.js";
import { htmlToText } from "../src/imap/parse.js";
import { portAllowed } from "../src/imap/hostCheck.js";

test("isPrivate erkennt private und lokale Adressen", () => {
  for (const ip of ["10.0.0.1", "127.0.0.1", "192.168.1.5", "172.16.0.1", "172.31.255.255", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "224.0.0.1", "::ffff:7f00:1", "::ffff:a00:5", "ff02::1", "fe90::1", "fec0::1", "64:ff9b::a00:1", "2002:a00:1::1", "198.18.0.1", "192.0.0.8", "kein-ip"]) {
    assert.equal(isPrivate(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "212.227.15.142", "172.32.0.1", "2a01:4f8::1"]) {
    assert.equal(isPrivate(ip), false, ip);
  }
});

test("List-Unsubscribe wird zerlegt", () => {
  const r = parseListUnsubscribe("<mailto:leave@list.example?subject=unsubscribe>, <https://news.example/u?id=1>", "List-Unsubscribe=One-Click");
  assert.deepEqual(r.https, ["https://news.example/u?id=1"]);
  assert.deepEqual(r.mailto, ["mailto:leave@list.example?subject=unsubscribe"]);
  assert.equal(r.oneClick, true);
  assert.equal(parseListUnsubscribe("<http://insecure.example/u>", undefined).https.length, 0);
  assert.equal(parseListUnsubscribe(undefined, undefined).oneClick, false);
});

test("mailto: genau ein Empfänger, Betreff ohne Zeilenumbruch", () => {
  assert.deepEqual(parseMailto("mailto:leave@list.example?subject=Abmelden"), { to: "leave@list.example", subject: "Abmelden", body: "unsubscribe" });
  assert.equal(parseMailto("mailto:a@x.de,b@y.de"), null);
  assert.equal(parseMailto("mailto:kein-adresse"), null);
  assert.equal(parseMailto("mailto:a@x.de?subject=a%0D%0ABcc:%20victim@y.de")?.subject.includes("\n"), false);
});

test("One-Click-URL: nur https auf 443, keine Zugangsdaten, keine privaten Ziele", () => {
  assert.ok(checkOneClickUrl("https://news.example/u?id=1"));
  for (const bad of ["http://news.example/u", "https://news.example:8443/u", "https://user:pw@news.example/u", "https://127.0.0.1/u", "https://[::1]/u", "https://8.8.8.8/u", "https://[::ffff:7f00:1]/u", "https://localhost/u", "https://printer.local/u", "ftp://x.example/"]) {
    assert.throws(() => checkOneClickUrl(bad), undefined, bad);
  }
});

test("Anbieter-Vorlagen sind eindeutig und vollständig", () => {
  const ids = PROVIDERS.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const p of PROVIDERS) {
    assert.ok(p.name && p.hint, p.id);
    assert.ok([993].includes(p.imapPort), p.id);
    assert.ok([465, 587].includes(p.smtpPort), p.id);
  }
  assert.equal(findProvider("ionos")?.imapHost, "imap.ionos.de");
  assert.equal(findProvider("<script>"), undefined);
  assert.equal(findProvider(["ionos"]), undefined);
});

test("htmlToText bleibt linear bei bösartigem HTML", () => {
  for (const evil of ["<head ".repeat(400_000), "<style>".repeat(300_000), "<script x>".repeat(200_000)]) {
    const t0 = Date.now();
    htmlToText(evil);
    assert.ok(Date.now() - t0 < 1000, `zu langsam: ${evil.slice(0, 10)}`);
  }
  assert.equal(htmlToText("<p>Hallo</p><script>alert(1)</script><style>p{}</style>Welt"), "Hallo\nWelt");
});

test("mailto-Text bleibt fest, auch bei langem Angebot", () => {
  assert.equal(parseMailto("mailto:a@x.de?body=" + "x".repeat(5000))?.body, "unsubscribe");
});

test("Nur übliche Mail-Ports", () => {
  delete process.env.ALLOW_CUSTOM_MAIL_PORTS;
  assert.ok(portAllowed("imap", 993) && portAllowed("imap", 143));
  assert.ok(portAllowed("smtp", 465) && portAllowed("smtp", 587));
  assert.ok(!portAllowed("imap", 6379) && !portAllowed("smtp", 22));
});

test("htmlToText: auch Tags und Leerzeichen-Folgen bleiben linear", () => {
  for (const evil of ["<".repeat(2_000_000), "<p>" + " ".repeat(2_000_000) + "<p>x", "<a " + "x".repeat(2_000_000), " ".repeat(2_000_000) + "\n"]) {
    const t0 = Date.now();
    htmlToText(evil);
    assert.ok(Date.now() - t0 < 1000, `zu langsam: ${JSON.stringify(evil.slice(0, 6))}`);
  }
  assert.equal(htmlToText("İİ<script>GEHEIM</script>sichtbar &amp;lt;"), "İİsichtbar &lt;");
  assert.equal(htmlToText("<head><title>t</title>Rest ohne Ende"), "tRest ohne Ende");
});

test("mailto: Text ist immer fest, Betreff nur als Listenbefehl", () => {
  assert.equal(parseMailto("mailto:a@x.de?body=Kauf%20jetzt")?.body, "unsubscribe");
  assert.equal(parseMailto("mailto:a@x.de?subject=unsubscribe%20abc123")?.subject, "unsubscribe abc123");
  assert.equal(parseMailto("mailto:a@x.de?subject=Hallo%2C%20hier%20ist%20mein%20Angebot!")?.subject, "unsubscribe");
});

test("Verschieben in den Entwurfsordner ist gesperrt, ohne MOVE wird nicht verschoben", async () => {
  const { assertNotDrafts, assertCanMove } = await import("../src/mcp/folders.js");
  const client: any = {
    list: async () => [{ path: "INBOX", name: "INBOX" }, { path: "INBOX.Entwürfe", name: "Entwürfe", specialUse: "\\Drafts" }, { path: "Archiv", name: "Archiv" }],
    capabilities: new Map([["IMAP4rev1", true]]),
  };
  for (const bad of ["INBOX.Entwürfe", "inbox.entwürfe", "Drafts", "Ordner/Entwurf", "INBOX.drafts"]) {
    await assert.rejects(() => assertNotDrafts(client, bad), /Drafts/, bad);
  }
  await assertNotDrafts(client, "Archiv");
  assert.throws(() => assertCanMove(client), /MOVE/);
  client.capabilities.set("MOVE", true);
  assertCanMove(client);
});

test("Sprache: Accept-Language mit Gewichtung", async () => {
  const { fromAcceptLanguage } = await import("../src/web/i18n.js");
  assert.equal(fromAcceptLanguage("de-DE,de;q=0.9,en;q=0.8"), "de");
  assert.equal(fromAcceptLanguage("fr-FR,en;q=0.5,de;q=0.4"), "en");
  assert.equal(fromAcceptLanguage("en;q=0.2,de;q=0.9"), "de");
  assert.equal(fromAcceptLanguage("fr"), null);
  assert.equal(fromAcceptLanguage(undefined), null);
});

test("Signatur aus gesendeten Mails erkennen", async () => {
  const { guessSignature } = await import("../src/imap/signatureGuess.js");
  const sig = "Till Heidrich\nHeidrich Digital\nRotdornweg 1, 21255 Tostedt\nheidrich-digital.de";
  const mails = [
    `Hallo Marcel,\n\nanbei das Angebot.\n\nViele Grüße\n${sig}\n\nAm 01.12.2026 schrieb Marcel:\n> Hallo Till`,
    `Moin,\n\npasst, bis Freitag.\n\nBeste Grüße\n${sig}`,
    `Hallo Frau Schmidt,\n\ndanke!\n\nViele Grüße\n${sig}\n`,
    `kurz: ja.`,
  ];
  assert.equal(guessSignature(mails), sig);
  assert.equal(guessSignature(["nur eine Mail\nGruß"]), null);
  assert.equal(guessSignature(["a\nb", "c\nd", "e\nf"]), null);
});

test("Thread: IDs aus References, In-Reply-To und eigener Message-ID", async () => {
  const { threadIds } = await import("../src/imap/threadText.js");
  const r = threadIds("<c@x>", "<b@x>", "<a@x> <b@x>");
  assert.deepEqual(r.ids, ["<a@x>", "<b@x>", "<c@x>"]);
  assert.equal(r.root, "<a@x>");
  assert.equal(threadIds(null, null, null).root, null);
});

test("Thread: Zitate werden abgeschnitten, ohne Zitat bleibt der Text", async () => {
  const { stripQuoted } = await import("../src/imap/threadText.js");
  assert.equal(stripQuoted("Passt, danke!\n\nAm 02.12.2026 um 10:00 schrieb Max <max@x.de>:\n> Geht Freitag?"), "Passt, danke!");
  assert.equal(stripQuoted("Ok\n\nOn Tue, Dec 1, 2026 at 9:00 AM Anna <a@x.com> wrote:\n> hi"), "Ok");
  assert.equal(stripQuoted("Siehe unten\n\nVon: Max Muster\nGesendet: Dienstag\nAn: Till\nBetreff: X\n\nalter Text"), "Siehe unten");
  assert.equal(stripQuoted("Zeile 1\n> zitiert\nZeile 2"), "Zeile 1\nZeile 2");
  assert.equal(stripQuoted("> nur Zitat"), "> nur Zitat");
  assert.equal(stripQuoted("Von: jemand, der das schreibt\nNormaler Text"), "Von: jemand, der das schreibt\nNormaler Text");
});

test("Signatur-Bilder (data:) werden zu Inline-Anhängen", async () => {
  const { inlineDataImages } = await import("../src/imap/inlineImages.js");
  const png = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
  const r = inlineDataImages(`<p>Hi</p><img src="data:image/png;base64,${png}" alt="Logo"><img src='data:image/png;base64,${png}'>`);
  assert.equal(r.images.length, 1);
  assert.match(r.html, /src="cid:img1\.[0-9a-f]+@mail-bridge"/);
  assert.equal((r.html.match(/cid:/g) || []).length, 2);
  assert.ok(!r.html.includes("data:image"));
  assert.equal(r.images[0].contentType, "image/png");
  const svg = inlineDataImages(`<img src="data:image/svg+xml;base64,PHN2Zz4=">`);
  assert.equal(svg.images.length, 0, "SVG bleibt, wie es ist (kein Skript-Träger als Anhang)");
});

test("Rechte pro Postfach engen die Verbindung ein, Kalender bleibt", async () => {
  const { limitScopes } = await import("../src/mcp/sendRules.js");
  const all = ["mail:folders", "mail:read", "mail:search", "mail:modify", "mail:draft", "mail:send", "cal:read"];
  assert.deepEqual(limitScopes(all, "read"), ["mail:folders", "mail:read", "mail:search", "cal:read"]);
  assert.deepEqual(limitScopes(all, "draft"), ["mail:folders", "mail:read", "mail:search", "mail:modify", "mail:draft", "cal:read"]);
  assert.deepEqual(limitScopes(["mail:read"], "send"), ["mail:read"], "das Postfach erweitert nie die Rechte der Verbindung");
});

test("Senden später: Zeitpunkt wird geprüft", async () => {
  const { parseSendAt } = await import("../src/mcp/sendRules.js");
  const now = Date.parse("2026-12-02T20:00:00Z");
  assert.equal(parseSendAt(undefined, now), undefined);
  assert.equal(parseSendAt("2026-12-03T08:00:00+01:00", now), Date.parse("2026-12-03T07:00:00Z"));
  assert.throws(() => parseSendAt("morgen früh", now), /valid/);
  assert.throws(() => parseSendAt("2026-12-01T08:00:00Z", now), /past/);
  assert.throws(() => parseSendAt("2027-02-01T08:00:00Z", now), /30 days/);
});
