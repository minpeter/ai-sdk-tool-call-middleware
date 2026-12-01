# AI SDK factory

The factory checks npm for new `ai` and `@ai-sdk/*` releases and opens a compatibility pull request when a newer version exists inside the major already pinned in `package.json`.

The supported major is read from those pins on every run. It is not hardcoded. A newer major is a tracking issue. A prerelease is a tracking issue unless a manual run opts in, and that opt-in still stays inside the current major.

## Schedule

`.github/workflows/factory-ai-sdk.yml` runs every day at 00:30 UTC. GitHub may start the run later than that.

Run it on demand from the Actions tab: **AI SDK Factory** → **Run workflow**.

| Input | Default | Effect |
| --- | --- | --- |
| Bump prereleases inside the current major | off | The highest version in the pinned major may be a prerelease. A newer major is still only tracked. |
| Print the plan only | off | Write the plan to the log. Do not push, open a pull request, or file an issue. |

A manual run checks out the default branch. Merge this workflow to that branch before running it.

## Local dry run

Install dependencies first. The planner imports the `semver` devDependency, so a fresh checkout needs that install before the commands below:

```bash
pnpm install
node scripts/factory-ai-sdk.mjs plan
```

With network, `plan` prints the decision and does not change files or GitHub.

`dry-run` is the same command. To include same-major prereleases in the plan:

```bash
FACTORY_INCLUDE_PRERELEASE=true node scripts/factory-ai-sdk.mjs plan
```

Policy checks, with no network:

```bash
node scripts/factory-ai-sdk.mjs self-test
```

## What a run changes

- It pushes a branch named `factory/ai-sdk-<version>` and opens or updates one pull request. When `ai` itself moves, `<version>` is the new `ai` version. A single companion package uses `factory/ai-sdk-<name>-<version>`. Several companions use `factory/ai-sdk-<pinned-ai>-deps`.
- Each run rebuilds that branch from the default branch. Keep review comments on the pull request. Commits added directly on the factory branch are replaced on the next run.
- The pull request body lists the version moves and the results of `pnpm install`, `pnpm typecheck`, `pnpm check:biome`, `pnpm test`, and `pnpm build`. Those commands run in this workflow because a pull request opened with the default `GITHUB_TOKEN` does not start other workflows. The benchmark harness is not part of this run.
- It opens or updates one issue, `factory: new AI SDK major or prerelease line available`, when a newer stable major exists, or when a prerelease dist-tag is ahead of both the pin and the latest stable release in the pinned major. The issue links to that package's changelog in the upstream repo (for the AI SDK, `packages/<name>/CHANGELOG.md` on `HEAD`). When that set disappears, the factory closes the issue. Closing it by hand records the current set; a later run opens a new issue only when the set is different.
- Dependabot ignores `ai` and `@ai-sdk/*`, so it does not open a second bump.

An install failure stops the run before it pushes. A failure of typecheck, lint, test, or build still opens the pull request and records the result. The workflow run is marked failed either way.

## What a run leaves alone

- The default branch. The workflow pushes only `factory/ai-sdk-*`.
- npm. Nothing is published, and the factory does not add a changeset.
- Merging. The pull request waits for a person.
- Peer ranges. A range that already allows the new version stays as written. A range that excludes the target leaves the exact pin where it is, and the plan says `keep ... (peer range ... does not allow ...)`. Only exact dependency and devDependency pins are rewritten, and only to a greater version of the same major.

Merging a factory pull request changes `package.json` and `pnpm-lock.yaml`. That starts the existing release workflow. Changesets publishes only when a changeset is being released. A pending changeset under `.changeset/` means that release workflow can open a version pull request after the bump lands.

## Repository settings

The workflow uses the default `GITHUB_TOKEN` only. It does not read an npm token or a personal access token.

In **Settings → Actions → General**:

1. Workflow permissions allow the token to write repository contents. The workflow's `permissions` block requests `contents: write`, `pull-requests: write`, and `issues: write`.
2. **Allow GitHub Actions to create and approve pull requests** is enabled. Without it, the run can push the branch and then fail while opening the pull request.

Scheduled workflows pause after 60 days without a commit to the repository. A commit to the default branch, or enabling the workflow again from the Actions tab, turns the schedule back on. A manual run does not.
