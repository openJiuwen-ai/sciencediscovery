export interface HyperbotSidecar {
  close(): Promise<void>;
  checkWorker(): Promise<void>;
  checkWebSearch(): Promise<{ status: number; tools: unknown; plugins: unknown }>;
  exited: Promise<unknown>;
}

export function prepareHyperbotRuntime(
  root: string,
  options?: { tools?: boolean; webSearch?: boolean; dynamicPort?: boolean; dataDir?: string },
): Promise<{
  env: NodeJS.ProcessEnv;
  start(scienceUrl: string, fixture: {
    url: string;
    token: string;
    model: string;
    webSearchUrl?: string;
  }): Promise<HyperbotSidecar>;
}>;
