import { lookup } from "dns/promises";
import { BlockList, isIP } from "net";

/**
 * Outgoing connections (IMAP, SMTP, CalDAV, one-click unsubscribe) may only go to public addresses.
 * The container would otherwise reach internal services (Docker network, localhost, LAN, cloud metadata).
 * Checked when an account is saved AND before every connection; resolvePublic() returns the checked
 * address so the caller connects to exactly that IP (no DNS rebinding between check and connect).
 */
// Two lists: node checks IPv4 addresses against IPv6 rules too (as ::ffff:a.b.c.d), which would
// make the IPv4-mapped rule below block every IPv4 address.
const blocked4 = new BlockList();
const blocked6 = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) blocked4.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 96],          // unspecified, loopback, IPv4-compatible
  ["::ffff:0:0", 96],  // IPv4-mapped (checked again as IPv4 below)
  ["64:ff9b::", 96],   // NAT64
  ["64:ff9b:1::", 48],
  ["100::", 64],       // discard
  ["2001:db8::", 32],  // documentation
  ["2002::", 16],      // 6to4
  ["fc00::", 7],       // unique local
  ["fe80::", 10],      // link local
  ["fec0::", 10],      // site local (deprecated)
  ["ff00::", 8],       // multicast
] as const) blocked6.addSubnet(net, prefix, "ipv6");

export function isPrivate(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return blocked4.check(ip, "ipv4");
  if (v === 6) {
    const lower = ip.toLowerCase();
    // IPv4-mapped addresses in any notation are never needed for a mail server: always refused
    if (lower.startsWith("::ffff:")) return true;
    return blocked6.check(lower, "ipv6");
  }
  return true; // not an IP address at all: fail closed
}

const allowPrivate = () => process.env.ALLOW_PRIVATE_MAIL_HOSTS === "true"; // only for local development

/** Resolve a host and return one public address to connect to. Throws for private or unresolvable hosts. */
export async function resolvePublic(host: string): Promise<string> {
  const h = host.replace(/^\[|\]$/g, "");
  if (allowPrivate()) return h;
  let addrs: { address: string }[];
  try {
    addrs = isIP(h) ? [{ address: h }] : await lookup(h, { all: true });
  } catch {
    throw new Error(`Server ${host} could not be resolved`);
  }
  if (addrs.length === 0 || addrs.some((a) => isPrivate(a.address))) {
    throw new Error(`Server ${host} points to a private or local address and is not allowed`);
  }
  return addrs[0].address;
}

export async function assertPublicHost(host: string): Promise<void> {
  await resolvePublic(host);
}

/** Ports a mail server may use. Others only with ALLOW_CUSTOM_MAIL_PORTS=true (no port scanning via the test). */
export const IMAP_PORTS = [993, 143];
export const SMTP_PORTS = [465, 587, 25];
export function portAllowed(kind: "imap" | "smtp", port: number): boolean {
  if (process.env.ALLOW_CUSTOM_MAIL_PORTS === "true") return port >= 1 && port <= 65535;
  return (kind === "imap" ? IMAP_PORTS : SMTP_PORTS).includes(port);
}
