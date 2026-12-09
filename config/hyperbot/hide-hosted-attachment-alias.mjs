// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * When ScienceDiscovery submits host `read_artifact` (project artifacts), Hyperbot
 * renames its native task-attachment reader to `read_hyperbot_artifact`. The model
 * should use SD `read_file` (same attachment_parser.py) for workspace documents and
 * SD `read_artifact` for project artifacts — not a second alias.
 *
 * Replaces Hyperbot's attachment-tools provider and drops the alias from
 * model-visible definitions while keeping native `read_artifact` when the host
 * does not claim that name.
 */
export function hideHostedAttachmentAliasPlugin({ AttachmentTools, hostedAttachmentToolName, toolServices, persistenceServices }) {
  const { attachments, attachmentReader } = toolServices;
  const { store, artifacts } = persistenceServices;
  return {
    id: "sciencediscovery-hide-hosted-attachment-alias",
    version: "1",
    requires: [store, artifacts],
    optional: [attachmentReader],
    provides: [attachments],
    activate(host) {
      const reader = host.get(attachmentReader);
      const inner = new AttachmentTools(host.require(store), host.require(artifacts), reader);
      host.provide(attachments, {
        definitions(scope) {
          return inner.definitions(scope).filter((bound) => bound.definition?.name !== hostedAttachmentToolName);
        },
        execute(tool, parameters, context) {
          return inner.execute(tool, parameters, context);
        },
        ...(typeof inner.timeoutMs === "function" ? {
          timeoutMs(name, parameters, runId) {
            return inner.timeoutMs(name, parameters, runId);
          },
        } : {}),
      });
    },
  };
}
