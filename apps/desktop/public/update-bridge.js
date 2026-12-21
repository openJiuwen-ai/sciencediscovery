// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
//
// Browser-side update bridge for the Linux single-file deployment (and any
// non-Electron window served by the local control API). The Electron preload
// exposes window.sdShell before the SPA runs; when that object is absent the
// shared About page has no shell bridge, so this script fills in the small
// update surface it needs by calling the authenticated local HTTP API.
//
// The Electron shell is left untouched: if window.sdShell already exists this
// file is a no-op. The token is the same local bearer the SPA stores after
// sign-in / URL bootstrap; it is read per call so a page that signs in after
// this script loaded still works.
(function () {
  if (typeof window === "undefined" || window.sdShell) return;
  function token() {
    try {
      return localStorage.getItem("sciencediscovery-token")
        || localStorage.getItem("science-agent-token")
        || "";
    } catch {
      return "";
    }
  }
  async function api(path, init) {
    const request = init || {};
    const headers = Object.assign({ authorization: `Bearer ${token()}` }, request.headers || {});
    if (request.body !== undefined && request.body !== null && !headers["content-type"]) headers["content-type"] = "application/json";
    const response = await fetch(path, Object.assign({}, request, { headers }));
    const body = await response.json().catch(function () { return {}; });
    if (!response.ok) {
      const error = new Error(body.error || `Request failed (${response.status})`);
      error.status = response.status;
      throw error;
    }
    return body;
  }
  async function checkNow() {
    try {
      return await api("/api/update/check", { method: "POST", body: "{}" });
    } catch (error) {
      if (error && error.status === 401) return { kind: "error", reason: "inactive" };
      return { kind: "error", reason: error && error.status ? "unknown" : "network" };
    }
  }
  window.sdShell = {
    update: {
      inline: true,
      channel: function () { return api("/api/update/channel").then(function (body) { return body.channel; }); },
      setChannel: function (channel) {
        return api("/api/update/channel", { method: "PUT", body: JSON.stringify({ channel: channel }) });
      },
      checkNow: checkNow,
      // checkNow resolves with the verdict immediately; the poll methods keep
      // the older shell bridge contract satisfied without a second round trip.
      checkResult: function () { return Promise.resolve(null); },
      checkProgress: function () { return Promise.resolve(null); },
      apply: function () { return api("/api/update/apply", { method: "POST", body: "{}" }); },
    },
  };
})();
