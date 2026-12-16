// A stand-in session bus with one xdg-desktop-portal FileChooser on it, for pick-files' tests.
// It speaks the wire format itself — SASL EXTERNAL, the message header, and the body's alignment
// and signatures — so a wrong length, alignment or signature in the client fails here rather than
// on a desktop. Every call the client makes is recorded in a report.
//
//   stubBus({ socket, report, mode, uris }) -> { ready, done }

import { writeFileSync } from "node:fs";
import { createServer } from "node:net";

export type StubMode = "files" | "cancel" | "error";
export type Variant = { sig: string; value: unknown };
export type Report = {
  calls: string[];
  rule: string | null;
  open: { parent: string; title: string; options: Record<string, [string, unknown]> } | null;
  request_path: string | null;
  errors: string[];
};

const METHOD_RETURN = 2;
const ERROR = 3;
const SIGNAL = 4;
const FIELD = { path: 1, interface: 2, member: 3, errorName: 4, replySerial: 5, destination: 6, sender: 7, signature: 8 };
const ALIGN: Record<string, number> = { y: 1, b: 4, n: 2, q: 2, i: 4, u: 4, x: 8, t: 8, d: 8, s: 4, o: 4, g: 1, a: 4, v: 1, "(": 8, "{": 8 };

const PORTAL = "org.freedesktop.portal.Desktop";
const REQUEST = "org.freedesktop.portal.Request";
const UNIQUE = ":1.42";

// ---- signatures --------------------------------------------------------------------------------

/** Where a complete type ends in a signature, from its first character. */
function typeEnd(signature: string, at: number): number {
  const kind = signature[at];
  if (kind === "a") return typeEnd(signature, at + 1);
  if (kind === "(" || kind === "{") {
    let depth = 0;
    for (let i = at; i < signature.length; i++) {
      if (signature[i] === "(" || signature[i] === "{") depth += 1;
      else if (signature[i] === ")" || signature[i] === "}") { depth -= 1; if (depth === 0) return i + 1; }
    }
    throw new Error(`unterminated ${kind} in ${signature}`);
  }
  return at + 1;
}

function types(signature: string): string[] {
  const out: string[] = [];
  for (let at = 0; at < signature.length;) { const end = typeEnd(signature, at); out.push(signature.slice(at, end)); at = end; }
  return out;
}

const alignment = (type: string): number => ALIGN[type[0] === "a" ? "a" : type[0]] ?? 1;

// ---- reading -----------------------------------------------------------------------------------

type In = { buf: Buffer; pos: number };

function alignIn(input: In, to: number): void {
  input.pos += (to - (input.pos % to)) % to;
}

function readValue(input: In, type: string): unknown {
  const kind = type[0];
  // Every value starts on its own alignment, counted from the start of the message.
  alignIn(input, alignment(type));
  if (kind === "y") { const value = input.buf.readUInt8(input.pos); input.pos += 1; return value; }
  if (kind === "b") { const value = input.buf.readUInt32LE(input.pos) !== 0; input.pos += 4; return value; }
  if (kind === "n") { const value = input.buf.readInt16LE(input.pos); input.pos += 2; return value; }
  if (kind === "q") { const value = input.buf.readUInt16LE(input.pos); input.pos += 2; return value; }
  if (kind === "i") { const value = input.buf.readInt32LE(input.pos); input.pos += 4; return value; }
  if (kind === "u") { const value = input.buf.readUInt32LE(input.pos); input.pos += 4; return value; }
  if (kind === "x") { const value = input.buf.readBigInt64LE(input.pos); input.pos += 8; return value; }
  if (kind === "t") { const value = input.buf.readBigUInt64LE(input.pos); input.pos += 8; return value; }
  if (kind === "d") { const value = input.buf.readDoubleLE(input.pos); input.pos += 8; return value; }
  if (kind === "s" || kind === "o") {
    const length = input.buf.readUInt32LE(input.pos);
    const value = input.buf.toString("utf8", input.pos + 4, input.pos + 4 + length);
    input.pos += 4 + length + 1;
    return value;
  }
  if (kind === "g") {
    const length = input.buf.readUInt8(input.pos);
    const value = input.buf.toString("latin1", input.pos + 1, input.pos + 1 + length);
    input.pos += 1 + length + 1;
    return value;
  }
  if (kind === "v") {
    const sig = readValue(input, "g") as string;
    return { sig, value: readValue(input, sig) } as Variant;
  }
  if (kind === "a") {
    const element = type.slice(1);
    const length = input.buf.readUInt32LE(input.pos);
    input.pos += 4;
    alignIn(input, alignment(element));
    const end = input.pos + length;
    const out: unknown[] = [];
    while (input.pos < end) {
      if (element[0] === "{") {
        alignIn(input, 8);
        const members = types(element.slice(1, -1));
        out.push(members.map((member) => readValue(input, member)));
      } else out.push(readValue(input, element));
    }
    if (input.pos !== end) throw new Error(`an array of ${element} ended at ${input.pos}, not ${end}`);
    return out;
  }
  if (kind === "(") return types(type.slice(1, -1)).map((member) => readValue(input, member));
  throw new Error(`cannot read ${type}`);
}

type Message = { type: number; serial: number; header: Record<number, unknown>; body: unknown[] };

function messageSize(buf: Buffer): number {
  if (buf.length < 16) throw new Error("a message header is 16 bytes at least");
  if (buf[0] !== 0x6c) throw new Error(`only little-endian messages are read here (got 0x${buf[0].toString(16)})`);
  const body = buf.readUInt32LE(4);
  const fields = buf.readUInt32LE(12);
  const headerEnd = 16 + fields;
  return headerEnd + ((8 - (headerEnd % 8)) % 8) + body;
}

function parseMessage(buf: Buffer): Message {
  const fields = buf.readUInt32LE(12);
  const input: In = { buf, pos: 16 };
  const header: Record<number, unknown> = {};
  const end = 16 + fields;
  while (input.pos < end) {
    alignIn(input, 8);
    const code = buf.readUInt8(input.pos);
    input.pos += 1;
    header[code] = readValue(input, readValue(input, "g") as string);
  }
  const signature = header[FIELD.signature] as string | undefined;
  const bodyStart = end + ((8 - (end % 8)) % 8);
  return {
    type: buf[1],
    serial: buf.readUInt32LE(8),
    header,
    body: signature ? (readValue({ buf, pos: bodyStart }, `(${signature})`) as unknown[]) : [],
  };
}

// ---- writing -----------------------------------------------------------------------------------

class Out {
  private chunks: Buffer[] = [];
  pos = 0;

  private push(chunk: Buffer): void { this.chunks.push(chunk); this.pos += chunk.length; }
  align(to: number): void { const pad = (to - (this.pos % to)) % to; if (pad) this.push(Buffer.alloc(pad)); }
  u8(value: number): void { this.push(Buffer.from([value & 0xff])); }
  u16(value: number): void { const b = Buffer.alloc(2); b.writeUInt16LE(value); this.push(b); }
  u32(value: number): void { const b = Buffer.alloc(4); b.writeUInt32LE(value >>> 0); this.push(b); }
  u64(value: bigint): void { const b = Buffer.alloc(8); b.writeBigUInt64LE(value); this.push(b); }
  f64(value: number): void { const b = Buffer.alloc(8); b.writeDoubleLE(value); this.push(b); }
  bytes(chunk: Buffer): void { this.push(chunk); }
  done(): Buffer { return Buffer.concat(this.chunks); }
}

function writeValue(out: Out, type: string, value: unknown): void {
  const kind = type[0];
  out.align(alignment(type));
  if (kind === "y") out.u8(value as number);
  else if (kind === "b") out.u32(value ? 1 : 0);
  else if (kind === "n") { const b = Buffer.alloc(2); b.writeInt16LE(value as number); out.bytes(b); }
  else if (kind === "q") out.u16(value as number);
  else if (kind === "i") { const b = Buffer.alloc(4); b.writeInt32LE(value as number); out.bytes(b); }
  else if (kind === "u") out.u32(value as number);
  else if (kind === "x") { const b = Buffer.alloc(8); b.writeBigInt64LE(value as bigint); out.bytes(b); }
  else if (kind === "t") out.u64(value as bigint);
  else if (kind === "d") out.f64(value as number);
  else if (kind === "s" || kind === "o") {
    const bytes = Buffer.from(value as string, "utf8");
    out.u32(bytes.length);
    out.bytes(bytes);
    out.u8(0);
  } else if (kind === "g") {
    const bytes = Buffer.from(value as string, "latin1");
    out.u8(bytes.length);
    out.bytes(bytes);
    out.u8(0);
  } else if (kind === "v") {
    const variant = value as Variant;
    writeValue(out, "g", variant.sig);
    writeValue(out, variant.sig, variant.value);
  } else if (kind === "a") {
    // The elements are marshalled on their own, from an offset that is aligned for them: that is
    // what the length in front of an array counts.
    const element = type.slice(1);
    const inner = new Out();
    for (const item of value as unknown[]) {
      if (element[0] === "{") {
        inner.align(8);
        const members = types(element.slice(1, -1));
        (item as unknown[]).forEach((member, index) => writeValue(inner, members[index], member));
      } else writeValue(inner, element, item);
    }
    const bytes = inner.done();
    out.u32(bytes.length);
    out.align(alignment(element));
    out.bytes(bytes);
  } else if (kind === "(") {
    const members = types(type.slice(1, -1));
    (value as unknown[]).forEach((member, index) => writeValue(out, members[index], member));
  } else throw new Error(`cannot write ${type}`);
}

/** One message: the fixed header, the header fields as (yv) pairs, then the body on an 8-byte edge. */
function frame(input: { type: number; serial: number; fields: [number, string, unknown][]; body?: { sig: string; value: unknown } }): Buffer {
  const fields = new Out();
  for (const [code, sig, value] of input.fields) {
    fields.align(8);
    fields.u8(code);
    writeValue(fields, "v", { sig, value });
  }
  const fieldBytes = fields.done();
  const body = new Out();
  if (input.body) writeValue(body, input.body.sig, input.body.value);
  const head = Buffer.alloc(16);
  head.write("l", 0, "latin1");
  head[1] = input.type;
  head[2] = 0;
  head[3] = 1;
  head.writeUInt32LE(body.pos, 4);
  head.writeUInt32LE(input.serial, 8);
  head.writeUInt32LE(fieldBytes.length, 12);
  const header = Buffer.concat([head, fieldBytes]);
  const pad = (8 - (header.length % 8)) % 8;
  return Buffer.concat([header, ...(pad ? [Buffer.alloc(pad)] : []), body.done()]);
}

// ---- the bus -----------------------------------------------------------------------------------

export function stubBus(input: { socket: string; report: string; mode: StubMode; uris: string[] }): { ready: Promise<void>; done: Promise<Report> } {
  const report: Report = { calls: [], rule: null, open: null, request_path: null, errors: [] };
  let resolveReady: () => void = () => {};
  let rejectDone: (error: Error) => void = () => {};
  const ready = new Promise<void>((resolve) => { resolveReady = resolve; });
  const done = new Promise<Report>((resolve, reject) => {
    rejectDone = reject;
    let serial = 0;
    let authed = false;
    let buf = Buffer.alloc(0);
    const server = createServer((conn) => {
      const send = (message: Parameters<typeof frame>[0]): void => { conn.write(frame({ ...message, serial: ++serial })); };
      const handle = (message: Message): void => {
        const member = message.header[FIELD.member] as string;
        const replySerial = message.serial;
        report.calls.push(member);
        if (member === "Hello") {
          send({ type: METHOD_RETURN, serial: 0, fields: [[FIELD.replySerial, "u", replySerial], [FIELD.destination, "s", UNIQUE], [FIELD.signature, "g", "s"]], body: { sig: "s", value: UNIQUE } });
        } else if (member === "AddMatch") {
          report.rule = message.body[0] as string;
          send({ type: METHOD_RETURN, serial: 0, fields: [[FIELD.replySerial, "u", replySerial], [FIELD.destination, "s", UNIQUE]] });
        } else if (member === "OpenFile") {
          const [parent, title, options] = message.body[0] as [string, string, [string, Variant][]];
          report.open = { parent, title, options: Object.fromEntries(options.map(([key, variant]) => [key, [variant.sig, variant.value]])) };
          const token = (options.find(([key]) => key === "handle_token")?.[1].value ?? "") as string;
          const path = `/org/freedesktop/portal/desktop/request/${UNIQUE.slice(1).replace(/\./g, "_")}/${token}`;
          report.request_path = path;
          if (input.mode === "error") {
            send({
              type: ERROR, serial: 0,
              fields: [[FIELD.replySerial, "u", replySerial], [FIELD.errorName, "s", "org.freedesktop.portal.Error.Failed"], [FIELD.signature, "g", "s"]],
              body: { sig: "s", value: "no portal here" },
            });
            return;
          }
          send({
            type: METHOD_RETURN, serial: 0,
            fields: [[FIELD.replySerial, "u", replySerial], [FIELD.destination, "s", UNIQUE], [FIELD.signature, "g", "(o)"]],
            body: { sig: "(o)", value: [path] },
          });
          const code = input.mode === "cancel" ? 1 : 0;
          const results: [string, Variant][] = code ? [] : [["uris", { sig: "as", value: input.uris }]];
          send({
            type: SIGNAL, serial: 0,
            fields: [[FIELD.path, "o", path], [FIELD.interface, "s", REQUEST], [FIELD.member, "s", "Response"], [FIELD.sender, "s", PORTAL], [FIELD.signature, "g", "(ua{sv})"]],
            body: { sig: "(ua{sv})", value: [code, results] },
          });
        } else {
          report.errors.push(`unexpected call ${member}`);
          send({
            type: ERROR, serial: 0,
            fields: [[FIELD.replySerial, "u", replySerial], [FIELD.errorName, "s", "org.freedesktop.DBus.Error.UnknownMethod"], [FIELD.signature, "g", "s"]],
            body: { sig: "s", value: `no ${member}` },
          });
        }
      };
      conn.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!authed) {
          const line = buf.indexOf("\r\n");
          if (line >= 0 && /AUTH /.test(buf.toString("latin1", 0, line))) {
            conn.write("OK 0123456789abcdef0123456789abcdef\r\n");
            buf = buf.subarray(line + 2);
          }
          const begin = buf.indexOf("BEGIN\r\n");
          if (begin < 0) return;
          authed = true;
          buf = buf.subarray(begin + "BEGIN\r\n".length);
        }
        while (buf.length >= 16 && buf.length >= messageSize(buf)) {
          const size = messageSize(buf);
          handle(parseMessage(buf.subarray(0, size)));
          buf = buf.subarray(size);
        }
      });
      conn.on("error", () => {});
      conn.on("close", () => {
        writeFileSync(input.report, JSON.stringify(report, null, 1));
        server.close();
        resolve(report);
      });
    });
    server.on("error", (error) => rejectDone(error as Error));
    server.listen(input.socket, () => resolveReady());
  });
  return { ready, done };
}
