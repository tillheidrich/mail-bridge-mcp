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

test("mailto-Text bleibt kurz", () => {
  assert.equal(parseMailto("mailto:a@x.de?body=" + "x".repeat(5000))?.body.length, 200);
});

test("Nur übliche Mail-Ports", () => {
  delete process.env.ALLOW_CUSTOM_MAIL_PORTS;
  assert.ok(portAllowed("imap", 993) && portAllowed("imap", 143));
  assert.ok(portAllowed("smtp", 465) && portAllowed("smtp", 587));
  assert.ok(!portAllowed("imap", 6379) && !portAllowed("smtp", 22));
});
