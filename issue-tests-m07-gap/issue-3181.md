# Issue #3181: Session list read failure shown as deleted source Session (G-M07-13)

- Issue: https://github.com/openJiuwen-ai/sciencediscovery/issues/3181
- File (added by `issue-3181.patch`): `apps/desktop/e2e/m07-gap-issue-13-sessions-failure.spec.ts`
- Restored strict test: `G-M07-13 a Session list read failure is not shown as a deleted source Session`
- Observed failure on 2026-12-30 (baseline `be2c21912`): with `GET /api/projects/:id/sessions` returning 500 while the artifact dialog opens, `.artifact-dialog-source` renders `更新于会话 已删除会话`.
- Restore instruction: apply `issue-3181.patch` after the product fix lands; rerun the spec.
