// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/** Above this many bytes an artifact is found by name only: reading a body that
 *  size on every keystroke costs more than the hit is worth, and the scan budget
 *  in block D is spent on the artifacts a reader is likely to remember. */
export const MAX_SEARCHABLE_ARTIFACT_BYTES = 2 * 1024 * 1024;

/** Why an artifact's body is not searched. `binary` means the type says it is
 *  not text; `not_text` means neither the type nor the extension says it is;
 *  `too_large` means the type is fine and the size is not. */
export type ArtifactSearchability =
  | { searchable: true }
  | { searchable: false; reason: "binary" | "not_text" | "too_large" };

const TEXT_EXTENSIONS = new Set([
  ".c", ".cfg", ".conf", ".cpp", ".css", ".csv", ".go", ".h", ".hpp",
  ".html", ".ini", ".ipynb", ".java", ".js", ".jsx", ".json", ".jsonl", ".kt",
  ".log", ".md", ".mdx", ".mjs", ".py", ".r", ".rst", ".rs", ".sh", ".sql",
  ".svg", ".tex", ".toml", ".ts", ".tsx", ".txt", ".xml", ".yaml", ".yml",
]);

const BINARY_EXTENSIONS = new Set([
  ".7z", ".avi", ".bin", ".bmp", ".bz2", ".doc", ".docx", ".dll", ".dylib",
  ".eps", ".exe", ".feather", ".gif", ".gz", ".h5", ".hdf5", ".ico", ".jpeg",
  ".jpg", ".mov", ".mp3", ".mp4", ".npy", ".npz", ".odp", ".ods", ".odt",
  ".onnx", ".otf", ".parquet", ".pdf", ".pkl", ".pickle", ".png", ".ppt",
  ".pptx", ".ps", ".pt", ".pth", ".rar", ".so", ".tar", ".tgz", ".tif",
  ".tiff", ".ttf", ".wav", ".webm", ".webp", ".woff", ".woff2", ".xls",
  ".xlsx", ".xz", ".zip",
]);

/** Mimes whose body is text even though the type is not `text/*`. */
const TEXT_MIMES = new Set([
  "application/json", "application/jsonl", "application/javascript",
  "application/sql", "application/toml", "application/typescript",
  "application/x-httpd-php", "application/x-python", "application/x-sh",
  "application/x-tex", "application/x-yaml", "application/xml",
  "application/yaml", "image/svg+xml",
]);

const TEXT_MIME_PATTERN = /^text\//iu;
const BINARY_MIME_PATTERN = /^(?:image|audio|video)\//iu;
const BINARY_APPLICATION_MIMES = new Set([
  "application/gzip", "application/octet-stream", "application/pdf",
  "application/x-7z-compressed", "application/x-bzip2", "application/x-tar",
  "application/x-xz", "application/zip",
]);

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot).toLocaleLowerCase();
}

function kindOf(name: string, mime: string): "text" | "binary" | "not_text" {
  if (mime) {
    if (TEXT_MIME_PATTERN.test(mime) || TEXT_MIMES.has(mime)) return "text";
    if (BINARY_MIME_PATTERN.test(mime) || BINARY_APPLICATION_MIMES.has(mime)) return "binary";
    // A vendor type such as `application/vnd.api+json` is structured text.
    if (mime.includes("+json") || mime.includes("+xml")) return "text";
  }
  const extension = extensionOf(name);
  if (extension) {
    if (BINARY_EXTENSIONS.has(extension)) return "binary";
    if (TEXT_EXTENSIONS.has(extension)) return "text";
  }
  return "not_text";
}

/**
 * Whether an artifact's body may be read during a search, and why not when the
 * answer is no.
 *
 * The type decides first: an image or an archive is not text whatever its size,
 * so `binary` outranks `too_large`. When neither the mime nor the extension says
 * anything the body is not guessed at, because a wrong guess would read a
 * binary file as UTF-8 and put mojibake in a result row.
 */
export function artifactSearchability(file: { name: string; mime?: string; bytes: number }): ArtifactSearchability {
  const kind = kindOf(file.name, file.mime?.trim().toLocaleLowerCase() ?? "");
  if (kind === "binary") return { searchable: false, reason: "binary" };
  if (kind === "not_text") return { searchable: false, reason: "not_text" };
  if (file.bytes > MAX_SEARCHABLE_ARTIFACT_BYTES) return { searchable: false, reason: "too_large" };
  return { searchable: true };
}
