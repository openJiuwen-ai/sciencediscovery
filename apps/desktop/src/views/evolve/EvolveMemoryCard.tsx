// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0

import { useState } from "react";
import type { ApiClient } from "../../api/client.js";
import { TEXT } from "../../text.js";
import { CaseIndexStatus } from "../CaseIndexStatus.js";
import { HistoryChannelStatus } from "../HistoryChannelStatus.js";

interface Props {
  client: ApiClient;
  sessionId: string;
  readOnly: boolean;
  refreshToken: number;
}

export function EvolveMemoryCard({ client, sessionId, readOnly, refreshToken }: Props) {
  const [expanded, setExpanded] = useState(false);
  return (
    <section className="evolve-memory-card">
      <button
        aria-expanded={expanded}
        className="evolve-memory-toggle"
        onClick={() => setExpanded((open) => !open)}
        type="button"
      >
        {TEXT.researchCase.memoryTitle}
        <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="16">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {/* Both panels start reads on mount. Closing the card must also end their work. */}
      {expanded ? (
        <div className="evolve-memory-body">
          <CaseIndexStatus client={client} sessionId={sessionId} readOnly={readOnly} refreshToken={refreshToken} />
          <HistoryChannelStatus client={client} sessionId={sessionId} />
        </div>
      ) : null}
    </section>
  );
}
