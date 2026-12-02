import { randomBytes } from "crypto";

export interface InlineImage { cid: string; content: Buffer; contentType: string; filename: string; contentDisposition: "inline" }

const MAX_TOTAL = 3 * 1024 * 1024;
const MAX_COUNT = 20;
const DATA_IMG = /(\ssrc\s*=\s*)(["'])data:(image\/(?:png|jpe?g|gif|webp));base64,([A-Za-z0-9+/=\s]+)\2/gi;

/**
 * Turn images embedded as data: URLs (e.g. the logo in an Apple Mail signature) into inline attachments
 * referenced by cid:, as Apple Mail does when sending. Gmail and Outlook do not show data: images.
 * The same picture used twice becomes one attachment. Over the limits, the rest stays as it is.
 */
export function inlineDataImages(html: string): { html: string; images: InlineImage[] } {
  const images: InlineImage[] = [];
  const byData = new Map<string, string>();
  let total = 0;
  const tag = randomBytes(6).toString("hex");
  const out = html.replace(DATA_IMG, (whole, pre: string, q: string, type: string, b64: string) => {
    const clean = b64.replace(/\s+/g, "");
    const known = byData.get(clean);
    if (known) return `${pre}${q}cid:${known}${q}`;
    const content = Buffer.from(clean, "base64");
    if (content.length === 0 || images.length >= MAX_COUNT || total + content.length > MAX_TOTAL) return whole;
    total += content.length;
    const ext = type.split("/")[1].replace("jpeg", "jpg");
    const cid = `img${images.length + 1}.${tag}@mail-bridge`;
    byData.set(clean, cid);
    images.push({ cid, content, contentType: type.toLowerCase(), filename: `image${images.length + 1}.${ext}`, contentDisposition: "inline" });
    return `${pre}${q}cid:${cid}${q}`;
  });
  return { html: out, images };
}
