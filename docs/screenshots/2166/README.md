# Sidebar run-state evidence for #2166 / #2167

Each file is a before/after composite: the baseline (`5f168cad`) on the left and
this change on the right, with the same crop, viewport and data.

- Harness: the real `apps/desktop` `Sidebar` and `src/styles/index.css`, rendered
  with a scratch esbuild bundle. Projects, sessions and run props are fixtures;
  the GitHub star count comes from the local cache. No product stack, no network.
- Viewport: 1000×640 page, clipped to the left 340 px at device scale 1, so the
  media query does not hide the sidebar.
- States: `expanded` (open session under the open project), `folded` (project
  collapsed), `background` (session A runs while session B is open), `blocked`
  (session A waits for authorization while session B is open).
- Languages: `-zh` (zh-CN) and `-en` (en); both dictionaries are captured.
- The connection between the two halves is the change: left is the old
  full-row project fill / open-session-only spinner; right is the 2px project
  edge and each session's own indicator.
