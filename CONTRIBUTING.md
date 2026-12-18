# Contributing to agent-mesh

Thank you for your interest in contributing to agent-mesh! This document provides guidelines and instructions for contributing.

## Getting Started

1. Fork the repository
2. Clone your fork: `git clone https://github.com/reaatech/agent-mesh.git`
3. Install dependencies: `pnpm install`
4. Create a branch: `git checkout -b feature/your-feature`

## Development Workflow

### Prerequisites

- Node.js 22.19+ (CI covers Node 22, 24, and 26)
- pnpm 12.29+
- Docker (for local testing with emulators)

### Running Locally

```bash
# Install dependencies
pnpm install

# Start development server
pnpm dev

# Run tests
pnpm test

# Build
pnpm build
```

### With Docker

```bash
# Build and run with emulators
docker compose up --build

# Access services:
# - Orchestrator: http://localhost:8080
# - Jaeger UI: http://localhost:16686
# - Firestore Emulator: http://localhost:8040
```

## Code Standards

### TypeScript

- Strict mode enabled
- No `any` types without justification
- All exports must have type definitions

### Linting

```bash
# Check linting
pnpm lint

# Auto-fix
pnpm lint:fix
```

### Formatting

```bash
# Check formatting
pnpm format:check

# Auto-format
pnpm format
```

## Testing

### Running Tests

```bash
# All tests
pnpm test

# With coverage
pnpm test:coverage

# Watch mode
pnpm test:watch
```

### Test Categories

- **Unit tests**: Test individual modules in isolation
- **Contract tests**: Validate API contracts and schemas
- **Integration tests**: Test component interactions

### Writing Tests

- Use descriptive test names
- Test both success and failure paths
- Mock external dependencies
- Aim for 80%+ coverage

## Pull Request Process

1. **Create PR**: Open a PR against `main` branch
2. **Fill template**: Complete the PR template
3. **Pass CI**: All checks must pass
4. **Review**: Address review feedback
5. **Merge**: Maintainers will merge when ready

### PR Checklist

- [ ] Code follows project style guidelines
- [ ] Tests added/updated and passing
- [ ] Documentation updated
- [ ] No proprietary references
- [ ] No hardcoded values
- [ ] Commit messages are descriptive

## Commit Messages

Follow [Conventional Commits](https://www.conventionalcommits.org/):

```
feat: add circuit breaker persistence
fix: resolve session TTL refresh issue
docs: update README with deployment guide
refactor: simplify confidence gate logic
test: add routing contract tests
```

## Reporting Issues

- Use the issue templates
- Include environment details
- Provide reproduction steps
- Add logs when relevant

## Release Readiness

Include a changeset for every affected publishable package. Before review, run `pnpm lint`, `pnpm exec biome format .`, `pnpm typecheck`, `pnpm test`, `pnpm test:coverage`, `pnpm build`, and `pnpm audit --audit-level=low`. Exercise real stores and containers when changing persistence or deployment code, and inspect packed artifacts without calling paid providers.

After review and merge, a maintainer runs the manual **Release** workflow. Publishing is tokenless: the GitHub-hosted workflow uses pnpm 12.29.0 and GitHub OIDC to authenticate with npm. It validates changesets, tests, audit, and builds before Changesets invokes `pnpm publish` with provenance enabled through `PNPM_CONFIG_PROVENANCE=true`.

Each publishable package must have its own npm trusted publisher configured for repository `reaatech/agent-mesh`, workflow `release.yml`, and a blank environment. Grant direct publish permission to each package with:

```bash
npm trust github @reaatech/agent-mesh \
  --repo reaatech/agent-mesh \
  --file release.yml \
  --allow-publish
```

Repeat the command with every `@reaatech/agent-mesh-*` package name. Provenance links each published package version to this repository and workflow. Security advisories and npm publication remain separate maintainer decisions.

After Changesets successfully publishes new versions to npm, the **Release** workflow calls the reusable **GitHub Packages** workflow with Changesets' published-package list. The mirror job has only `contents: read` and `packages: write`; npm publication remains in the OIDC-enabled release job. The mirror uses `pnpm publish` so workspace dependency ranges are converted to their released versions, and authenticates to `npm.pkg.github.com` with an isolated `NPM_CONFIG_USERCONFIG` containing only the workflow `GITHUB_TOKEN`. It does not use `NPM_TOKEN`, change npm authentication, or publish to npm.

To backfill or recover a partial mirror, run **GitHub Packages** from the Actions tab. Leave `packages` empty to select every current public package under `packages/`; private packages and examples are excluded. Keep `dry_run` enabled to verify tags, test, build, and pack without publishing, or disable it to publish. An optional JSON array such as `[{"name":"@reaatech/agent-mesh","version":"2.0.0"}]` limits the run. Every selected version must match its remote `<package>@<version>` release tag. The workflow checks out each tag in a temporary worktree, runs frozen installs plus the full test and build suites for each unique release commit, skips versions already in GitHub Packages, and verifies every selected version after publication. Re-run the same workflow after a partial failure; already mirrored versions are skipped.

## License

By contributing, you agree that your contributions will be licensed under the MIT License.
