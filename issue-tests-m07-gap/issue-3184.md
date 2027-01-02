# Issue #3184: Escape in focused search box exits trajectory board (G-M07-10)

- Issue: https://github.com/openJiuwen-ai/sciencediscovery/issues/3184
- File (added by `issue-3184.patch`): `apps/desktop/e2e/m07-gap-issue-10-search-escape.spec.ts`
- Restored strict test: `G-M07-10 Escape in the focused trajectory search box does not exit the trajectory board`
- Observed failure on 2026-12-30 (baseline `be2c21912`): pressing Escape with the trajectory search box focused closes the board (the board element is removed) because the window keydown handler ignores `event.target`.
- Restore instruction: apply `issue-3184.patch` after the product fix lands; rerun the spec.
