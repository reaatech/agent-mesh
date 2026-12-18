# @reaatech/agent-mesh-gateway

## 2.0.0

### Major Changes

- [#150](https://github.com/reaatech/agent-mesh/pull/150) [`215da1f`](https://github.com/reaatech/agent-mesh/commit/215da1f26723b4cd090c76c438c9fdbbc32f34d1) Thanks [@reaatech](https://github.com/reaatech)! - Require authentication and principal/tenant ownership for MCP and session operations, scope circuit breakers by tenant and agent, and retain bounded expiry for closed sessions.
  
  Add secure Host/Origin/listener defaults, safe TLS redirects, nonsecret rate-limit identities, cancellable dispatch, bounded connection waits, and per-connection DNS validation with connectors pinned to validated public addresses. Make library imports side-effect-free and validate standalone credentials at startup.
  
  Modernize dependencies and supported Node versions, isolate optional backends, and add CI security and release verification. Follow the documented staged migration for existing session stores.

### Patch Changes

- Updated dependencies [[`215da1f`](https://github.com/reaatech/agent-mesh/commit/215da1f26723b4cd090c76c438c9fdbbc32f34d1)]:
  - @reaatech/agent-mesh@2.0.0
  - @reaatech/agent-mesh-session@2.0.0
  - @reaatech/agent-mesh-router@1.2.0
  - @reaatech/agent-mesh-classifier@1.2.0
  - @reaatech/agent-mesh-observability@1.1.0
  - @reaatech/agent-mesh-registry@1.0.3
  - @reaatech/agent-mesh-confidence@1.0.3

## 1.0.2

### Patch Changes

- Updated dependencies [[`420c0f8`](https://github.com/reaatech/agent-mesh/commit/420c0f8be17446810124a4fb4073e455a6a4c900)]:
  - @reaatech/agent-mesh@1.2.0
  - @reaatech/agent-mesh-router@1.1.0
  - @reaatech/agent-mesh-classifier@1.1.1
  - @reaatech/agent-mesh-confidence@1.0.2
  - @reaatech/agent-mesh-observability@1.0.2
  - @reaatech/agent-mesh-registry@1.0.2
  - @reaatech/agent-mesh-session@1.1.1

## 1.0.1

### Patch Changes

- Updated dependencies [[`00427b3`](https://github.com/reaatech/agent-mesh/commit/00427b32ce7da4ab1037d7a20d1b071dc6a3279e)]:
  - @reaatech/agent-mesh@1.1.0
  - @reaatech/agent-mesh-classifier@1.1.0
  - @reaatech/agent-mesh-session@1.1.0
  - @reaatech/agent-mesh-confidence@1.0.1
  - @reaatech/agent-mesh-observability@1.0.1
  - @reaatech/agent-mesh-registry@1.0.1
  - @reaatech/agent-mesh-router@1.0.1
