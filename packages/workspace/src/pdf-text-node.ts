import { inflateSync } from "node:zlib";

type Token =
  | { type: "string"; value: Buffer }
  | { type: "name"; value: string }
  | { type: "number"; value: number }
  | { type: "array"; value: Token[] }
  | { type: "op"; value: string };

const WHITESPACE = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIMITER = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

function isRegular(byte: number): boolean {
  return !WHITESPACE.has(byte) && !DELIMITER.has(byte);
}

/** Tokenize PDF syntax (content streams and dictionaries), skipping comments. */
function tokenize(data: Buffer, limit = Number.POSITIVE_INFINITY): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const readLiteral = (): Buffer => {
    // data[i] === "("
    i += 1;
    const out: number[] = [];
    let depth = 1;
    while (i < data.length) {
      const byte = data[i]!;
      i += 1;
      if (byte === 0x5c) { // backslash
        const next = data[i];
        i += 1;
        if (next === undefined) break;
        if (next === 0x6e) out.push(0x0a);
        else if (next === 0x72) out.push(0x0d);
        else if (next === 0x74) out.push(0x09);
        else if (next === 0x62) out.push(0x08);
        else if (next === 0x66) out.push(0x0c);
        else if (next >= 0x30 && next <= 0x37) {
          let octal = next - 0x30;
          for (let k = 0; k < 2; k += 1) {
            const digit = data[i];
            if (digit === undefined || digit < 0x30 || digit > 0x37) break;
            octal = octal * 8 + (digit - 0x30);
            i += 1;
          }
          out.push(octal & 0xff);
        } else if (next === 0x0a) {
          // line continuation
        } else if (next === 0x0d) {
          if (data[i] === 0x0a) i += 1;
        } else out.push(next);
        continue;
      }
      if (byte === 0x28) depth += 1;
      if (byte === 0x29) {
        depth -= 1;
        if (depth === 0) break;
      }
      out.push(byte);
    }
    return Buffer.from(out);
  };
  const readHex = (): Buffer => {
    // data[i] === "<"
    i += 1;
    let hex = "";
    while (i < data.length && data[i] !== 0x3e) {
      const char = String.fromCharCode(data[i]!);
      if (/[0-9a-fA-F]/.test(char)) hex += char;
      i += 1;
    }
    i += 1;
    if (hex.length % 2 === 1) hex += "0";
    return Buffer.from(hex, "hex");
  };
  const parseValue = (depth: number): Token | undefined => {
    while (i < data.length && WHITESPACE.has(data[i]!)) i += 1;
    if (i >= data.length) return undefined;
    const byte = data[i]!;
    if (byte === 0x25) { // comment
      while (i < data.length && data[i] !== 0x0a && data[i] !== 0x0d) i += 1;
      return parseValue(depth);
    }
    if (byte === 0x28) return { type: "string", value: readLiteral() };
    if (byte === 0x3c) {
      if (data[i + 1] === 0x3c) { // dictionary: skip as opaque array of its tokens
        i += 2;
        const inner: Token[] = [];
        while (i < data.length && !(data[i] === 0x3e && data[i + 1] === 0x3e)) {
          const token = parseValue(depth + 1);
          if (!token) break;
          inner.push(token);
        }
        i += 2;
        return { type: "array", value: inner };
      }
      return { type: "string", value: readHex() };
    }
    if (byte === 0x5b) {
      i += 1;
      const items: Token[] = [];
      while (i < data.length) {
        while (i < data.length && WHITESPACE.has(data[i]!)) i += 1;
        if (data[i] === 0x5d) { i += 1; break; }
        const before = i;
        const token = parseValue(depth + 1);
        if (!token || i === before) { i += 1; continue; }
        items.push(token);
      }
      return { type: "array", value: items };
    }
    if (byte === 0x2f) {
      i += 1;
      let name = "";
      while (i < data.length && isRegular(data[i]!)) { name += String.fromCharCode(data[i]!); i += 1; }
      return { type: "name", value: name };
    }
    const start = i;
    while (i < data.length && isRegular(data[i]!)) i += 1;
    if (i === start) { i += 1; return { type: "op", value: "" }; }
    const word = data.subarray(start, i).toString("latin1");
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) return { type: "number", value: Number(word) };
    return { type: "op", value: word };
  };
  while (i < data.length && tokens.length < limit) {
    const before = i;
    const token = parseValue(0);
    if (!token) break;
    if (i === before) i += 1;
    tokens.push(token);
  }
  return tokens;
}

function flattenTokens(list: Token[]): Token[] {
  return list.flatMap((token) => (token.type === "array" ? [token, ...flattenTokens(token.value)] : [token]));
}

function dictValue(dictTokens: Token[], key: string): Token | undefined {
  const flat = flattenTokens(dictTokens);
  // Later definitions are not expected; take the first direct value.
  for (let k = 0; k < flat.length; k += 1) {
    const token = flat[k]!;
    if (token.type === "name" && token.value === key) return flat[k + 1];
  }
  return undefined;
}

/** Direct /Length value; undefined for an indirect reference ("N G R"). */
function directLength(dictTokens: Token[]): number | undefined {
  const flat = flattenTokens(dictTokens);
  for (let k = 0; k < flat.length; k += 1) {
    const token = flat[k]!;
    if (token.type !== "name" || token.value !== "Length") continue;
    const value = flat[k + 1];
    const after = flat[k + 3];
    if (value?.type !== "number" || !Number.isInteger(value.value) || value.value < 0) return undefined;
    if (flat[k + 2]?.type === "number" && after?.type === "op" && after.value === "R") return undefined;
    return value.value;
  }
  return undefined;
}

function decodeFilters(raw: Buffer, dictTokens: Token[]): Buffer | undefined {
  const filter = dictValue(dictTokens, "Filter");
  const filters: string[] = [];
  if (filter?.type === "name") filters.push(filter.value);
  else if (filter?.type === "array") {
    for (const item of filter.value) if (item.type === "name") filters.push(item.value);
  }
  const predictor = dictValue(dictTokens, "Predictor");
  if (predictor?.type === "number" && predictor.value !== 1) return undefined;
  let data = raw;
  for (const name of filters) {
    if (name !== "FlateDecode" && name !== "Fl") return undefined;
    try {
      data = inflateSync(data);
    } catch {
      return undefined;
    }
  }
  return data;
}

function decodePdfString(bytes: Buffer): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = "";
    for (let k = 2; k + 1 < bytes.length; k += 2) out += String.fromCharCode((bytes[k]! << 8) | bytes[k + 1]!);
    return out;
  }
  return bytes.toString("latin1");
}

function contentText(content: Buffer): string {
  const tokens = tokenize(content);
  const lines: string[] = [];
  let line = "";
  let operands: Token[] = [];
  const newline = () => {
    if (line) lines.push(line);
    line = "";
  };
  const show = (token: Token | undefined) => {
    if (!token) return;
    if (token.type === "string") line += decodePdfString(token.value);
    else if (token.type === "array") {
      for (const item of token.value) {
        if (item.type === "string") line += decodePdfString(item.value);
        // Large negative kerning is how many producers encode a space.
        else if (item.type === "number" && item.value <= -150 && line && !line.endsWith(" ")) line += " ";
      }
    }
  };
  for (const token of tokens) {
    if (token.type !== "op") { operands.push(token); continue; }
    switch (token.value) {
      case "Tj":
      case "'":
        if (token.value === "'") newline();
        show(operands[operands.length - 1]);
        break;
      case "\"":
        newline();
        show(operands[operands.length - 1]);
        break;
      case "TJ":
        show(operands[operands.length - 1]);
        break;
      case "Td":
      case "TD": {
        const ty = operands[operands.length - 1];
        if (ty?.type === "number" && ty.value !== 0) newline();
        break;
      }
      case "T*":
      case "ET":
        newline();
        break;
      default:
        break;
    }
    operands = [];
  }
  newline();
  return lines.join("\n");
}

/** Dependency-free PDF text reader: inflates FlateDecode streams and reads text-showing operators. */
export function extractPdfTextInNode(pdf: Buffer): string | undefined {
  if (!pdf.subarray(0, 1024).includes("%PDF-")) return undefined;
  const latin = pdf.toString("latin1");
  if (/\/Encrypt\b/.test(latin)) return undefined;
  const pages: string[] = [];
  const streamPattern = /(?<![A-Za-z])stream(\r\n|\n|\r)/g;
  let match: RegExpExecArray | null;
  let count = 0;
  while ((match = streamPattern.exec(latin)) && count < 5000) {
    count += 1;
    const dataStart = match.index + match[0].length;
    const end = latin.indexOf("endstream", dataStart);
    if (end < 0) break;
    let dataEnd = end;
    // The stream dictionary sits between the preceding "obj" and "stream".
    const objStart = latin.lastIndexOf(" obj", match.index);
    const dictText = latin.slice(Math.max(objStart, match.index - 4096, 0), match.index);
    const dictTokens = tokenize(Buffer.from(dictText, "latin1"));
    const length = directLength(dictTokens);
    // /Length is authoritative; binary data can contain the word "endstream".
    // Indirect lengths ("12 0 R") are not resolved here.
    if (length !== undefined && dataStart + length <= end + 2) {
      dataEnd = dataStart + length;
    } else {
      if (latin[dataEnd - 1] === "\n") dataEnd -= 1;
      if (latin[dataEnd - 1] === "\r") dataEnd -= 1;
    }
    streamPattern.lastIndex = end + 9;
    if (/\/Type\s*\/(XObject|ObjStm|XRef|Metadata)\b/.test(dictText) && !/\/Subtype\s*\/Form\b/.test(dictText)) continue;
    if (/\/Subtype\s*\/Image\b/.test(dictText)) continue;
    const decoded = decodeFilters(pdf.subarray(dataStart, dataEnd), dictTokens);
    if (!decoded) continue;
    const text = contentText(decoded);
    if (text.trim()) pages.push(text);
  }
  const joined = pages.join("\n").trim();
  return joined || undefined;
}
