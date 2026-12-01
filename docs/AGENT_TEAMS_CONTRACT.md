# AgentTeams Router State Machine

The router chooses a route. AgentTeams applies it. This 0.18.1 integration uses:

```text
contractVersion: 1
mode: "agent-teams-complex"
```

The router exports and reports that identity. Lifecycle events without a version
are accepted as legacy input. Any other version or mode returns
`contract-incompatible` and no route; it is never implicitly upgraded.

## Router Enablement

Automatic planning and member routes require both:

- the global router switch to be enabled; and
- the captain session not to be explicitly disabled.

A per-session enable cannot override a global disable. Router-disabled requests
return `{ ok: false, reason: "router-disabled" }` without `model.select()`.
Explicit member routes are still validated and returned. Decoupled roles return
`source: "role"` with no route. Managed children remain outside every toggle.

## Planning

```text
agent-teams/planning-requested
{
  contractVersion: 1,
  mode: "agent-teams-complex",
  captainSessionId,
  teamName,
  description?,
  phase: "create" | "edit"
}

ack {
  contractVersion: 1,
  mode: "agent-teams-complex",
  ok,
  route?,
  attemptedRoute?,
  decisionId?,
  reason?,
  ready?
}
```

An enabled router resolves `targets.high` with `forceTier: true` and no
baseline, so an inherited `max` route cannot select `advancedSupport`. The
target is validated, then selected on the live captain. Unavailable or
unverified targets return `attemptedRoute`, `decisionId`, and a failure reason;
the current captain model is kept. No lower tier is substituted.

## New Member

```text
agent-teams/member-route-request
{
  contractVersion: 1,
  mode: "agent-teams-complex",
  captainSessionId,
  teamId,
  memberName,
  role?,
  task?: { taskId?, subject?, description?, judgement? },
  explicit?: { provider, model, reasoningEffort? },
  fallback?: { provider, model, reasoningEffort? }
}

ack {
  contractVersion: 1,
  mode: "agent-teams-complex",
  ok,
  route?: { provider, model, reasoningEffort? },
  source?: "explicit" | "role" | "task" | "team-default" | "captain",
  decisionId?,
  reason?,
  ready?
}
```

Precedence is explicit route, decoupled role, fixed/per-tier role, structured
task judgement or classifier, then no route. A known-unavailable or unverified
target, failed selection, or failed readiness is a visible route failure; the
router never silently returns a cheaper fallback.

## Spawn Freeze

```text
agent-teams/member-started
{
  contractVersion: 1,
  mode: "agent-teams-complex",
  teamId,
  sessionId,
  name,
  role?,
  task?,
  route?,
  routeSource?,
  routeDecisionId?,
  decisionId?
}
```

`state.json.managed[sessionId]` records:

```text
{
  owner: "agent-teams",
  mode: "agent-teams-complex",
  teamId,
  name,
  role?,
  routeDecisionId?,
  createdAt,
  updatedAt,
  at
}
```

Managed records merge by their logical timestamp and share the bounded state
eviction. `enabledFor(sessionId)` is always false for a managed child. Inbox
insertion, turn stopping, restore, toggles, overrides, and restart cannot call
`model.select()` for it.

If activation fails after registration:

```text
agent-teams/member-aborted
{
  contractVersion: 1,
  mode: "agent-teams-complex",
  teamId,
  sessionId,
  reason
}
```

The router removes the managed record and writes `managedTombstones[sessionId]`.
The tombstone prevents a stale peer or restart from resurrecting the reserved
id. A legacy activation host without a reserved id keeps the previous behavior.
