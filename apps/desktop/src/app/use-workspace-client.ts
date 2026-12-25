// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ApiClient } from "../api/client.js";

/** A rejected request belongs to the client that sent it. Both the HTTP
 * adapter and workspace error handlers can report the same response. */
export function useWorkspaceClient(initialToken: string, onRejected: () => void) {
  const [owner, setOwner] = useState(() => ({ token: initialToken }));
  const current = useRef(owner);
  const mounted = useRef(false);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const setToken = useCallback((token: string) => {
    if (current.current.token === token) return;
    // Retire the old callbacks immediately, even before React commits.
    // A return to the original value still creates a distinct owner.
    const next = { token };
    current.current = next;
    setOwner(next);
  }, []);

  const onAuthRejected = useCallback(() => {
    if (!mounted.current || current.current !== owner) return;
    setToken("");
    onRejected();
  }, [onRejected, owner, setToken]);

  const client = useMemo(() => new ApiClient(owner.token, onAuthRejected), [owner, onAuthRejected]);
  return { client, onAuthRejected, setToken, token: owner.token };
}
