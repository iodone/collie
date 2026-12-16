// How a value is written into a message, a line of output or a JSON document. Pure. Every format
// here is part of what Collie answers: a caller that changes one changes an answer somebody reads
// or parses.

/** A string inside JSON text: `"` and `\` escaped, control characters as \uXXXX, and everything
 *  above ~ as \uXXXX too when `ascii` is asked for. */
const jsonString = (value: string, ascii: boolean): string => {
  let out = '"';
  for (const char of value) {
    if (char === '"' || char === "\\") out += `\\${char}`;
    else if (char === "\n") out += "\\n";
    else if (char === "\t") out += "\\t";
    else if (char === "\r") out += "\\r";
    else if (char === "\b") out += "\\b";
    else if (char === "\f") out += "\\f";
    else if (char < " ") out += `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
    else if (ascii && char > "~") out += [...char].flatMap((part) => [...part].map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)).join("");
    else out += char;
  }
  return `${out}"`;
};

/** JSON text. An agent's argv carries it and is compared byte for byte — a settings digest is
 *  taken over exactly these bytes — so the separators and the escaping are part of the format:
 *  `compact` for `,` and `:` without a space, `sortKeys` for an order that does not depend on
 *  insertion, `ascii` to escape everything above ~. */
export function jsonText(value: unknown, options: { sortKeys?: boolean; compact?: boolean; ascii?: boolean } = {}): string {
  const { sortKeys = false, compact = false, ascii = true } = options;
  const item = compact ? "," : ", ";
  const colon = compact ? ":" : ": ";
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : JSON.stringify(value);
  if (typeof value === "string") return jsonString(value, ascii);
  if (Array.isArray(value)) return `[${value.map((part) => jsonText(part, options)).join(item)}]`;
  const entries = Object.entries(value as Record<string, unknown>).filter(([, part]) => part !== undefined);
  if (sortKeys) entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, part]) => `${jsonString(key, ascii)}${colon}${jsonText(part, options)}`).join(item)}}`;
}

/** A field as text. A field that is not there reads `None`. */
export const fieldText = (value: unknown): string => (value === null || value === undefined ? "None" : String(value));

/** An id or a name in a message: in single quotes, or as JSON when it holds a quote, a backslash
 *  or a control character. */
export function quoted(value: string): string {
  if (!/['\\]/.test(value) && !/[\n\r\t]/.test(value)) return `'${value}'`;
  return JSON.stringify(value);
}

/** A number rounded to `digits`, a half to the nearest even value: a share rounded this way is not
 *  biased upward, and a colour channel does not drift. */
export function roundHalfEven(value: number, digits = 0): number {
  const factor = 10 ** digits;
  const scaled = value * factor;
  const floor = Math.floor(scaled);
  const frac = scaled - floor;
  const rounded = Math.abs(frac - 0.5) < 1e-9 ? (floor % 2 === 0 ? floor : floor + 1) : Math.round(scaled);
  return rounded / factor;
}

/** A number as text, always with a decimal point: a load average reads 14.0, not 14. */
export const floatText = (value: number): string => (Number.isInteger(value) ? `${value}.0` : String(value));
