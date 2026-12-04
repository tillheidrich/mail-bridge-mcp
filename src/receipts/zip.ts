import { crc32 } from "zlib";

/**
 * Minimal ZIP writer (method "stored", PDFs are compressed already). Writes entry by entry to a stream;
 * nothing is kept on disk and only one file is in memory at a time. No ZIP64: stops before 3.5 GB.
 */
export class ZipStream {
  private offset = 0;
  private central: Buffer[] = [];
  private count = 0;
  static readonly MAX_BYTES = 3_500_000_000;

  constructor(private write: (chunk: Buffer) => void) {}

  add(name: string, data: Buffer, date = new Date()): void {
    if (this.offset + data.length > ZipStream.MAX_BYTES) throw new Error("ZIP too large");
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data) >>> 0;
    const dosTime = ((date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)) & 0xffff;
    const dosDate = (((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()) & 0xffff;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);          // version needed
    local.writeUInt16LE(0x0800, 6);      // UTF-8 names
    local.writeUInt16LE(0, 8);           // stored
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(0, 10);
    cen.writeUInt16LE(dosTime, 12);
    cen.writeUInt16LE(dosDate, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(this.offset, 42);
    this.central.push(cen, nameBuf);

    this.write(local); this.write(nameBuf); this.write(data);
    this.offset += 30 + nameBuf.length + data.length;
    this.count++;
  }

  finish(): void {
    const dir = Buffer.concat(this.central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(this.count, 8);
    end.writeUInt16LE(this.count, 10);
    end.writeUInt32LE(dir.length, 12);
    end.writeUInt32LE(this.offset, 16);
    this.write(dir); this.write(end);
  }
}
