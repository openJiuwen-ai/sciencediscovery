# `turn-limit` failure card for #3168

The Desktop application showing a run that spent its per-run model-turn budget
(`RunAgentLimits.maxModelTurns`, Issue #3168), in both dictionaries. These are
captures of the real application, not of a component rendered on its own.

- Stack: the real `apps/desktop` bundle served by its Vite dev server, talking to
  the real SD API server (`createApiServer`) on `127.0.0.1:4310`, with the
  scenario-test fixture model (every task turn asks for `web_search`, so a run
  capped at two turns can only end on the limit).
- Data: a project and a Session created through the API, and one run sent with
  `agentLimits: { maxModelTurns: 2, allowedToolNames: ["web_search"],
  disableSubagents: true, disableHumanInput: true }`. It ended with
  `Agent exceeded maxTurns=2`, and the transcript below is what the Desktop
  rendered for that stored run. The prompt is the English text the API received;
  the Session title is the Chinese string it was created with.
- Capture: a real Chrome driven over the DevTools Protocol at 1440×900, device
  scale 2. The script opens the app with its local token (`#token=`), stores the
  interface language the way the Settings pane does, dismisses the first-visit
  tour, opens the sidebar and the Session — the same steps a user takes — then
  captures the window and the card's own box.
- Files: `desktop-turn-limit-<lang>.png` is the full window (sidebar, Session
  header, the user's turn, the ScienceDiscovery turn with its "用时 7 秒 / Worked
  for 7 s" fold, the failure card, usage, composer); `desktop-turn-limit-card-<lang>.png`
  is the card cropped from the same frame at the same scale.
- Languages: `-zh` (zh-CN) and `-en` (en).

The card has neither a retry nor a settings button: `turn-limit` is not in
`RETRYABLE_RUN_FAILURES`, and its sentence names no settings pane. The yellow
"idea tree service is not ready" line is the fixture backend having no idea-tree
service, unrelated to this change.
