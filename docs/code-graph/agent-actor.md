# agent-actor

## Overview

Community of 153 nodes

- **Size**: 153 nodes
- **Cohesion**: 0.3449
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| encodeVarint | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.js | 13-25 |
| encodeTag | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.js | 27-29 |
| pbVarint | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.js | 31-37 |
| pbBytes | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.js | 39-44 |
| pbString | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.js | 46-49 |
| pbMessage | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.js | 51-57 |
| pbMapStringString | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.js | 59-68 |
| decodeVarint | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.js | 70-86 |
| skipWireType | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.js | 88-115 |
| decodeFields | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.js | 117-157 |
| getString | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.js | 159-164 |
| getStrings | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.js | 166-171 |
| getVarint | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.js | 173-178 |
| getSubmessages | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.js | 180-185 |
| getSubmessage | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.js | 187-190 |
| getMapStringString | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.js | 192-200 |
| frameGrpcMessage | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.js | 204-210 |
| unframeGrpcMessages | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.js | 212-224 |
| test:pbString/pbMessage round-trip through decodeFields@L7 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.test.js | 7-12 |
| test:pbMapStringString encodes entries decoded back to a plain object@L14 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.test.js | 14-19 |
| test:pbVarint + getVarint preserve numeric field values@L21 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.test.js | 21-27 |
| test:grpc frame + unframe is lossless@L29 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.test.js | 29-37 |
| test:empty pbString/pbMessage are elided@L39 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.test.js | 39-43 |
| normalizeRegistryHost | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry-auth.js | 12-16 |
| buildDockerConfigJson | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry-auth.js | 22-35 |
| loadWith | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-atespace.test.js | 19-25 |
| test:a per-tenant stack resolves to the atespace pinned at provision time@L35 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-atespace.test.js | 35-41 |
| test:a shared deployment routes each organization to its bound space@L43 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-atespace.test.js | 43-47 |
| test:an organization that is not bound refuses instead of taking the default@L52 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-atespace.test.js | 52-58 |
| test:a deployment that declared tenancy but bound no organization refuses@L60 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-atespace.test.js | 60-63 |
| test:a settings atespace outside the declared set is ignored@L67 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-atespace.test.js | 67-75 |
| fp | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.js | 29-29 |
| fingerprintOnly | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.js | 31-39 |
| syncSubstrateSecrets | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.js | 55-151 |
| scopeHas | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.js | 65-65 |
| dispatchActorPrompt | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.js | 159-238 |
| runPlanningOnSubstrate | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.js | 324-474 |
| actorJwtAudience | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.js | 484-486 |
| mintRawActorJwt | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.js | 489-499 |
| stubSubstrate | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 16-58 |
| restore | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 54-56 |
| test:START follows actor creation and STOP precedes teardown, even when dispatch fails@L71 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 71-96 |
| test:a substrate run meters exactly one usage record for the dispatching org@L98 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 98-141 |
| test:the runner hands the admitted credential decision to metering@L146 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 146-166 |
| test:a run with no admitted decision reaches metering with none either@L168 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 168-185 |
| test:metering happens on the control plane, not in the actor request body@L187 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 187-206 |
| test:an actor that reports no usage still records exactly one (skipped) attempt@L208 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 208-223 |
| test:traceparent crosses the process boundary when the caller has one@L225 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 225-241 |
| test:the actor is still torn down when dispatch fails@L243 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 243-260 |
| test:a granted scope with no applier refuses before any cluster write@L269 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 269-289 |

*... and 103 more members.*

## Execution Flows

- **childMain** (criticality: 0.75, depth: 10)
- **getActorTemplate** (criticality: 0.71, depth: 8)

## Dependencies

### Outgoing

- `equal` (107 edge(s))
- `String` (55 edge(s))
- `map` (37 edge(s))
- `alloc` (36 edge(s))
- `push` (33 edge(s))
- `concat` (30 edge(s))
- `trim` (23 edge(s))
- `deepEqual` (22 edge(s))
- `require` (15 edge(s))
- `includes` (15 edge(s))
- `Number` (14 edge(s))
- `isBuffer` (12 edge(s))
- `get` (11 edge(s))
- `filter` (10 edge(s))
- `replace` (10 edge(s))

### Incoming

- `equal` (106 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate.js` (79 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/agent/grpc-wire.js` (36 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate.test.js` (25 edge(s))
- `deepEqual` (22 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js` (18 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/store.js` (13 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.js` (12 edge(s))
- `ok` (8 edge(s))
- `includes` (8 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/guardrails/consumers.js` (8 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/guardrails/spec.js` (8 edge(s))
- `rejects` (7 edge(s))
- `map` (7 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-atespace.test.js` (6 edge(s))
