import type { Request, Response } from "express";

/**
 * Two languages, German and English. Strings live next to their use as pairs: t("Deutsch", "English").
 * Choice: cookie "lang" (set by the DE/EN switch), else the browser's Accept-Language,
 * else DEFAULT_LANG (default: en).
 */
export type Lang = "de" | "en";

export const DEFAULT_LANG: Lang = process.env.DEFAULT_LANG === "de" ? "de" : "en";

function fromCookie(req: Request): Lang | null {
  const m = /(?:^|;\s*)lang=(de|en)(?:;|$)/.exec(String(req.headers.cookie || ""));
  return m ? (m[1] as Lang) : null;
}

/** First supported language in Accept-Language, honouring q-values. */
export function fromAcceptLanguage(header: string | undefined): Lang | null {
  if (!header) return null;
  const items = header.split(",").map((part) => {
    const [tag, ...params] = part.trim().split(";");
    const q = params.map((p) => /^\s*q=([\d.]+)/.exec(p)).find(Boolean);
    return { tag: tag.trim().toLowerCase(), q: q ? Number(q[1]) : 1 };
  }).filter((x) => x.tag && x.q > 0).sort((a, b) => b.q - a.q);
  for (const { tag } of items) {
    if (tag === "de" || tag.startsWith("de-")) return "de";
    if (tag === "en" || tag.startsWith("en-")) return "en";
  }
  return null;
}

export function langOf(req: Request): Lang {
  return fromCookie(req) ?? fromAcceptLanguage(req.headers["accept-language"] as string | undefined) ?? DEFAULT_LANG;
}

export type T = (de: string, en: string) => string;

export function tr(lang: Lang): T {
  return (de, en) => (lang === "en" ? en : de);
}

/** Remember the choice for a year. Not a secret, so readable by the page is fine; no JS reads it anyway. */
export function setLangCookie(res: Response, lang: Lang, secure: boolean): void {
  res.setHeader("Set-Cookie", `lang=${lang}; Path=/; Max-Age=31536000; SameSite=Lax${secure ? "; Secure" : ""}`);
}

export function locale(lang: Lang): string {
  return lang === "en" ? "en-GB" : "de-DE";
}
