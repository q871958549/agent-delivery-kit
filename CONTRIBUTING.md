# Contributing

1. Keep zero runtime third-party dependencies for core CLI scripts.
2. Run both test suites before opening a pull request:
   - `npm test`
   - `npm run test:python`
3. Ensure Linux/POSIX shell and Python files keep LF line endings.
4. **Auto-merge**: `.github/workflows/refinery.yml` squash-merges a PR and deletes its branch as soon as CI is green. No manual merge button is expected. Add a `hold` / `do-not-merge` label (or open a draft PR) when a change must not merge automatically. Fork PRs are never auto-merged.
