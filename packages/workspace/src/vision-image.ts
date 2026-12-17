import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import { readFile, stat } from "node:fs/promises";

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MARKER = /\[\[sd-vision-image:([0-9a-f-]{36})\]\]/g;

type VisionEntry =
  | { kind: "path"; path: string; mime: string }
  | { kind: "bytes"; bytes: Buffer; mime: string };

const registered = new Map<string, VisionEntry>();

export function imageMediaTypeForPath(path: string): string | undefined {
  return IMAGE_TYPES[extname(path).toLowerCase()];
}

function sniff(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && bytes.subarray(0, 6).toString("ascii") === "GIF87a") return "image/gif";
  if (bytes.length >= 6 && bytes.subarray(0, 6).toString("ascii") === "GIF89a") return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return undefined;
}

function store(entry: VisionEntry): string {
  const token = randomUUID();
  registered.set(token, entry);
  return `[[sd-vision-image:${token}]]`;
}

export async function registerVisionImage(path: string): Promise<string | undefined> {
  const declared = imageMediaTypeForPath(path);
  if (!declared) return undefined;
  const info = await stat(path);
  if (!info.isFile() || info.size > MAX_IMAGE_BYTES) return undefined;
  const bytes = await readFile(path);
  const mime = sniff(bytes);
  if (!mime || mime !== declared) return undefined;
  return store({ kind: "path", path, mime });
}

/** Register in-memory image bytes (for example a Hyperbot PDF page preview). */
export function registerVisionImageBytes(bytes: Buffer, mime = "image/jpeg"): string | undefined {
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) return undefined;
  const sniffed = sniff(bytes);
  if (!sniffed || sniffed !== mime) return undefined;
  return store({ kind: "bytes", bytes: Buffer.from(bytes), mime });
}

export async function visionImageDataUrl(token: string): Promise<string | undefined> {
  const entry = registered.get(token);
  if (!entry) return undefined;
  if (entry.kind === "bytes") {
    if (sniff(entry.bytes) !== entry.mime) return undefined;
    return `data:${entry.mime};base64,${entry.bytes.toString("base64")}`;
  }
  const info = await stat(entry.path).catch(() => undefined);
  if (!info?.isFile() || info.size > MAX_IMAGE_BYTES) return undefined;
  const bytes = await readFile(entry.path);
  if (sniff(bytes) !== entry.mime) return undefined;
  return `data:${entry.mime};base64,${bytes.toString("base64")}`;
}

export function visionImageMarkers(text: string): string[] {
  return [...text.matchAll(MARKER)].map((match) => match[1]!);
}

export function stripVisionImageMarkers(text: string): string {
  return text.replace(MARKER, "").replace(/\n{3,}/g, "\n\n").trim();
}
