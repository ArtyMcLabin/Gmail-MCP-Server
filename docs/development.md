# Development

[Back to README](../README.md)

## Branch workflow

This repo uses a **two-branch model**:

- **`main`** - stable. Only receives changes promoted from `experimental` after they're confirmed working. PRs are **never** merged directly into `main`.
- **`experimental`** - staging / active development. All PRs are retargeted here and merged into `experimental` first.

Lifecycle of a contribution:

```
PR opened (any base)
  → retargeted to `experimental`
  → security audit + review + CI
  → merged into `experimental`
  → soak / verify on experimental
  → `experimental` promoted to `main` (maintainer confirms)
```

Open your PR against `experimental` when possible. If you target `main`, a maintainer will retarget it to `experimental` before merge.

**CI requires README updates** - every push to `main` and every PR must include a README.md change (even a version bump or changelog entry). This ensures documentation stays current as the codebase evolves.

To bypass for commits that genuinely don't need a docs update (dependency bumps, CI config changes), include `[skip-readme]` or `[no-readme]` in your commit message or PR title.

## Input schema compatibility

Tool inputs use Zod 4 and its native JSON Schema converter. The advertised MCP schemas retain Draft 7, optional input defaults, and closed objects at every nesting level. Runtime parsing continues to strip extra object fields and apply the existing refinements.

Validation errors returned through MCP use Zod 4's message formatting and issue codes. Clients that inspect error text or Zod issues should account for those diagnostics when upgrading.

The focused schema tests cover every registered tool, optional defaults, nested objects, runtime parsing, and discovery through an in-memory MCP client/server. They use synthetic inputs and leave Gmail and OAuth outside the test:

```bash
npm ci
npm test -- src/tool-schemas.test.ts
npm run typecheck
npm run build
npm test
```

## Running evals

The private `src/evals` workspace declares the existing evaluation provider and its Zod 3 peer as development dependencies. `npm ci` installs that workspace alongside the server dependencies; the published server uses Zod 4 and excludes the development eval files. The evaluation dependency tree retains its own advisory findings in `npm audit`.

The workspace command runs from the repository root and loads `src/evals/evals.ts` with `src/index.ts`, preserving environment and relative-path resolution. The evals package loads the server directly, so source changes are available without rebuilding. You can load environment variables by prefixing the command. Full documentation can be found [here](https://www.mcpevals.io/docs).

```bash
OPENAI_API_KEY=your-key npm run eval
```
