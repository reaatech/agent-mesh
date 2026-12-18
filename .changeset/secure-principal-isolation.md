---
'@reaatech/agent-mesh': major
'@reaatech/agent-mesh-gateway': major
'@reaatech/agent-mesh-mcp-server': major
'@reaatech/agent-mesh-session': major
'@reaatech/agent-mesh-router': minor
'@reaatech/agent-mesh-utils': minor
'@reaatech/agent-mesh-redis': minor
'@reaatech/agent-mesh-postgres': minor
'@reaatech/agent-mesh-classifier': minor
'@reaatech/agent-mesh-observability': minor
'@reaatech/agent-mesh-registry': patch
'@reaatech/agent-mesh-confidence': patch
---

Require authentication and principal/tenant ownership for MCP and session operations, scope circuit breakers by tenant and agent, and retain bounded expiry for closed sessions.

Add secure Host/Origin/listener defaults, safe TLS redirects, nonsecret rate-limit identities, cancellable dispatch, bounded connection waits, and per-connection DNS validation with connectors pinned to validated public addresses. Make library imports side-effect-free and validate standalone credentials at startup.

Modernize dependencies and supported Node versions, isolate optional backends, and add CI security and release verification. Follow the documented staged migration for existing session stores.
