# Security Policy

## Supported Versions

Security fixes are provided for the latest published release of each `@reaatech/agent-mesh-*` package. Upgrade to the current release before requesting support.

## Reporting a Vulnerability

Do not create public issues for security vulnerabilities. Use [GitHub private vulnerability reporting](https://github.com/reaatech/agent-mesh/security/advisories/new) or email security@reaatech.dev with the affected package/version, reproduction steps, impact, and available mitigations.

Maintainers will coordinate a fix, release, and advisory before public disclosure. No bug bounty is currently offered.

## Security Model

- The reference server binds to loopback by default. Non-loopback binding requires explicit opt-in and an exact Host allowlist; wildcard binding requires an explicit allowlist.
- Browser Origins are denied unless explicitly configured.
- Every MCP method and orchestration request requires authentication. API-key identities map to nonsecret principals and tenant scopes; credentials are never logged or used as storage keys.
- Sessions are scoped to their authenticated principal and tenant. Supplied session IDs require an ownership check, and closed sessions retain a bounded expiration.
- Remote agent endpoints require HTTP(S) URL validation, validation of every DNS answer, and a connector pinned to one validated public address for each pooled connection. Original URL authority and TLS SNI are preserved, redirects are rejected, and dispatch retains bounded waits, timeouts, retries, and cancellation.
- Circuit breakers are scoped by tenant and agent instead of sharing one tenant's failures globally.
- In-process consumers do not need standalone server or classifier credentials, and importing library packages does not terminate the host process.

## Deployment Requirements

- Generate unique API keys and Google Cloud credentials per environment.
- Use `API_KEY_IDENTITIES_JSON` when multiple principals share a deployment; each entry contains `apiKey`, `principalId`, and `tenantId`.
- Publish local service ports only on loopback. Set remote listener and allowlist variables explicitly in container environments.
- Use TLS at the ingress and configure the public base URL rather than trusting arbitrary forwarding or Host headers.
- Keep dependencies and container bases updated, and run CI audit, CodeQL, and Trivy checks before release.
