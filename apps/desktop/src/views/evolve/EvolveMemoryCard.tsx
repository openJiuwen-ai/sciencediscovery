// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0

import { useState } from "react";
import type { ApiClient } from "../../api/client.js";
import { TEXT } from "../../text.js";
import { CaseIndexStatus } from "../CaseIndexStatus.js";
import { CaseNotes } from "../CaseNotes.js";
import { HistoryChannelStatus } from "../HistoryChannelStatus.js";

interface Props {
  client: ApiClient;
  sessionId: string;
  readOnly: boolean;
  refreshToken: number;
}

export function EvolveMemoryCard({ client, sessionId, readOnly, refreshToken }: Props) {
  const [expanded, setExpanded] = useState(false);
  const [saves, setSaves] = useState(0);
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
      {/* Closing the card also cancels pending reads. */}
      {expanded ? (
        <div className="evolve-memory-body">
          <CaseNotes client={client} sessionId={sessionId} readOnly={readOnly} onSaved={() => setSaves(n => n + 1)} />
          <CaseIndexStatus client={client} sessionId={sessionId} readOnly={readOnly} refreshToken={saves ? `${refreshToken}/${saves}` : refreshToken} />
          <HistoryChannelStatus client={client} sessionId={sessionId} />
        </div>
      ) : null}
    </section>
  );
}
