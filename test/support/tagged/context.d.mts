interface TestEntry {
  backend?: 'jiuwenswarm' | 'hyperbot' | 'legacy';
}

export function currentTest(): {
  entry: TestEntry;
  judgeCalls: number;
  evidence: unknown[];
  actualBackend?: string;
} | undefined;

export function inTest<T>(entry: TestEntry, fn: () => T): T;
export function recordAgentBackend(actualBackend: string): void;
