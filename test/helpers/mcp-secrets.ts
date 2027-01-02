import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

export async function readStoredMcpSecrets(data: string, serverId: string) {
  const { loadOrCreateModelSecretKey, decryptSecretValue } = await import("../../services/api/dist/store/secrets.js");
  const key = await loadOrCreateModelSecretKey(resolve(data, "model-secrets.key"));
  const ciphertext = await readFile(resolve(data, "custom-mcp-servers.enc"), "utf8");
  const envelope = JSON.parse(decryptSecretValue(key, "custom-mcp-servers", ciphertext));
  return (envelope.servers ?? envelope)[serverId];
}
