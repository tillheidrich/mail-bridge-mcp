import tls from "tls";
import { isIP } from "net";
import { getAccount, getAccountPassword } from "../../imap/accounts.js";
import { resolvePublic } from "../../imap/hostCheck.js";
import { checkPermission } from "../permissions.js";
import { getMailboxOptions, getAccessLevel } from "../../settings.js";
import { config } from "../../config.js";
import type { TokenContext } from "../../types.js";

/**
 * Raw IMAP commands for experts. Off twice by default: ALLOW_RAW_IMAP=true on the server AND the switch
 * for this mailbox in the dashboard. Runs on its own short TLS connection; login is done by the server
 * (the agent never sees the password). These commands bypass the bridge's other protections (hidden
 * senders, "nothing is deleted", invoice protection); the dashboard says so where it is switched on.
 * No raw SMTP: sending always goes through send_draft with its checks.
 * Idea from mcp-email-server by Wh1isper (BSD-3-Clause), reimplemented for IMAP only.
 */

const FORBIDDEN = /^(LOGIN|AUTHENTICATE|STARTTLS|LOGOUT|COMPRESS|IDLE|ENABLE|ID)\b/i;
const MAX_OUTPUT = 64 * 1024;
const TIMEOUT_MS = 25_000;

export function checkRawCommand(cmd: string): string {
  const c = cmd.trim();
  if (!c) throw new Error("Empty command");
  if (/[\r\n\0]/.test(c)) throw new Error("A command must be a single line");
  if (/\{\d+\+?\}$/.test(c)) throw new Error("Literals are not supported; quote the string instead");
  if (c.length > 2000) throw new Error("Command too long");
  if (FORBIDDEN.test(c)) throw new Error(`${c.split(/\s/)[0].toUpperCase()} is not allowed here (the server handles login and connection)`);
  return c;
}

function quote(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export async function imapCommand(ctx: TokenContext, args: { commands: string[] }) {
  checkPermission(ctx.scopes, "mail:modify");
  if (!config.allowRawImap) throw new Error("Raw IMAP commands are switched off on this server (ALLOW_RAW_IMAP)");
  if (!getMailboxOptions(ctx.userId, ctx.accountId).allowRawImap) throw new Error("Raw IMAP commands are switched off for this mailbox (dashboard)");
  if (getAccessLevel(ctx.userId, ctx.accountId) === "read") throw new Error("This mailbox is set to read only");
  if (!args.commands.length || args.commands.length > 20) throw new Error("1 to 20 commands per call");
  const commands = args.commands.map(checkRawCommand);
  const account = getAccount(ctx.accountId);
  if (!account) throw new Error("Account not found");
  if (account.imap_tls !== 1) throw new Error("Raw commands need IMAP with implicit TLS (port 993)");
  const ip = await resolvePublic(account.imap_host);

  return await new Promise<{ results: { command: string; ok: boolean; output: string }[]; stoppedEarly: boolean }>((resolve, reject) => {
    const socket = tls.connect({ host: ip, port: account.imap_port, servername: isIP(account.imap_host) ? undefined : account.imap_host });
    const results: { command: string; ok: boolean; output: string }[] = [];
    let buf = "";
    let step = -1; // -1 greeting, 0 login, 1..n commands
    let total = 0;
    let done = false;
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.write("Z LOGOUT\r\n"); } catch { /* ignore */ }
      socket.end();
      if (err) reject(err); else resolve({ results, stoppedEarly: results.length < commands.length });
    };
    const timer = setTimeout(() => finish(results.length ? undefined : new Error("IMAP server did not answer in time")), TIMEOUT_MS);
    const send = (tag: string, line: string) => socket.write(`${tag} ${line}\r\n`);
    socket.on("error", (e) => finish(new Error(`IMAP connection failed: ${e.message}`)));
    socket.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_OUTPUT * 4) { finish(); return; }
      buf += chunk.toString("utf8");
      for (;;) {
        if (step === -1) {
          const nl = buf.indexOf("\r\n");
          if (nl < 0) return;
          buf = buf.slice(nl + 2);
          step = 0;
          send("A0", `LOGIN ${quote(account.username)} ${quote(getAccountPassword(account))}`);
          continue;
        }
        const tag = `A${step}`;
        const m = new RegExp(`(^|\\r\\n)${tag} (OK|NO|BAD)[^\\r\\n]*\\r\\n`).exec(buf);
        if (!m) return;
        const output = buf.slice(0, m.index + m[0].length);
        buf = buf.slice(m.index + m[0].length);
        const ok = m[2] === "OK";
        if (step === 0) {
          if (!ok) { finish(new Error("Login failed")); return; }
        } else {
          results.push({ command: commands[step - 1], ok, output: output.slice(0, MAX_OUTPUT) });
          if (!ok) { finish(); return; } // stop at the first failure, no rollback
        }
        if (step >= commands.length) { finish(); return; }
        step++;
        send(`A${step}`, commands[step - 1]);
      }
    });
  });
}
