/** Tiny in-memory IMAP stand-in for job tests: folders, UIDs, UIDVALIDITY, flags, MOVE with UID map. */
export interface FakeMsg { uid: number; flags: Set<string>; from: string; subject: string; source?: Buffer; messageId?: string; date?: Date }
export interface FakeFolder { uidValidity: bigint; uidNext: number; msgs: Map<number, FakeMsg>; specialUse?: string }

export class FakeImap {
  folders = new Map<string, FakeFolder>();
  mailbox: any = null;
  capabilities = new Map<string, boolean>([["MOVE", true], ["UIDPLUS", true]]);
  moveCalls = 0;
  failMoveAfter = Infinity;

  addFolder(path: string, specialUse?: string, uidValidity = 1000n) {
    this.folders.set(path, { uidValidity, uidNext: 1, msgs: new Map(), specialUse });
  }
  add(path: string, from: string, subject: string, flags: string[] = [], extra: { source?: Buffer; messageId?: string; date?: Date } = {}) {
    const f = this.folders.get(path)!;
    const uid = f.uidNext++;
    f.msgs.set(uid, { uid, flags: new Set(flags), from, subject, ...extra });
    return uid;
  }
  async mailboxCreate(path: string) { if (!this.folders.has(path)) this.addFolder(path, undefined, BigInt(5000 + this.folders.size)); return { path, created: true }; }
  async mailboxSubscribe(_path: string) { return true; }
  async fetchOne(uid: string, _q: any, _o: any) {
    const m = this.cur().msgs.get(Number(uid));
    return m ? { uid: m.uid, source: m.source } : false;
  }
  private uidsOf(range: string): number[] {
    const out: number[] = [];
    for (const part of range.split(",")) {
      const [a, b] = part.split(":");
      if (b === undefined) out.push(Number(a));
      else for (let i = Number(a); i <= (b === "*" ? 1e9 : Number(b)); i++) { if (i > 1e6) break; out.push(i); }
    }
    return out;
  }
  async list() {
    return [...this.folders.entries()].map(([path, f]) => ({ path, name: path, delimiter: ".", specialUse: f.specialUse ?? null, flags: new Set() }));
  }
  async getMailboxLock(path: string) {
    const f = this.folders.get(path);
    if (!f) throw new Error(`no folder ${path}`);
    this.mailbox = { path, uidValidity: f.uidValidity, uidNext: f.uidNext, exists: f.msgs.size };
    return { release: () => {} };
  }
  private cur() { return this.folders.get(this.mailbox.path)!; }
  async search(c: any, _o: any) {
    let uids = [...this.cur().msgs.keys()];
    if (c && typeof c.uid === "string") { const allowed = new Set(this.uidsOf(c.uid)); uids = uids.filter((u) => allowed.has(u)); }
    if (c && c.seen === false) uids = uids.filter((u) => !this.cur().msgs.get(u)!.flags.has("\\Seen"));
    if (c && c.seen === true) uids = uids.filter((u) => this.cur().msgs.get(u)!.flags.has("\\Seen"));
    return uids;
  }
  async status(path: string, _q: any) {
    const f = this.folders.get(path)!;
    return { path, messages: f.msgs.size, uidNext: f.uidNext, uidValidity: f.uidValidity };
  }
  async *fetch(range: string, _q: any, _o: any) {
    const f = this.cur();
    for (const uid of this.uidsOf(range)) {
      const m = f.msgs.get(uid);
      if (m) yield { uid, flags: new Set(m.flags), size: m.source?.length ?? 1000, bodyStructure: null, envelope: { from: [{ address: m.from, name: "" }], to: [], subject: m.subject, date: m.date ?? new Date(), messageId: m.messageId } };
    }
  }
  async messageFlagsAdd(range: string, flags: string[]) {
    for (const uid of this.uidsOf(range)) { const m = this.cur().msgs.get(uid); if (m) flags.forEach((x) => m.flags.add(x)); }
    return true;
  }
  async messageFlagsRemove(range: string, flags: string[]) {
    for (const uid of this.uidsOf(range)) { const m = this.cur().msgs.get(uid); if (m) flags.forEach((x) => m.flags.delete(x)); }
    return true;
  }
  async messageDelete(range: string, _o?: any) {
    const f = this.cur();
    for (const u of this.uidsOf(range)) f.msgs.delete(u);
    return true;
  }
  async messageMove(range: string, dest: string) {
    if (++this.moveCalls > this.failMoveAfter) throw new Error("simulated timeout");
    const src = this.cur();
    const d = this.folders.get(dest)!;
    const uidMap = new Map<number, number>();
    for (const uid of this.uidsOf(range)) {
      const m = src.msgs.get(uid);
      if (!m) continue;
      src.msgs.delete(uid);
      const nu = d.uidNext++;
      d.msgs.set(nu, { ...m, uid: nu, flags: new Set(m.flags) });
      uidMap.set(uid, nu);
    }
    return { path: this.mailbox.path, destination: dest, uidValidity: d.uidValidity, uidMap };
  }
}
