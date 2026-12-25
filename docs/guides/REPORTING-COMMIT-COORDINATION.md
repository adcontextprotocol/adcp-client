# Coordinated consumer effects

The reliable-reporting consumer runtime supports opt-in coordination of application
writes performed inside its client calls. Enable `commitCoordination: { namespace,
store }` on `createReliableReportingConsumerV1`, provide an
`accountGenerationToken` on every account, and declare `commitCoordination: 'v1'`
on each participating reconciliation client. These types are exported by
`@adcp/sdk/reporting/consumer`.

Legacy clients keep their existing behavior with this option absent. The runtime
does not claim to track their unregistered effects. A coordinated client must not
perform an application write outside this contract, including refusal records,
predecessors, empty batches, nested transactions, financial corrections,
warehouse publication, attribution follow-ups, and background dispatch.

## Origin and deadlines

The SDK freezes one `ReportingCommitOriginV1` per execution after claiming the
work lease. It contains `namespace`, `consumerScope`, `scopeKey`, `accountId`,
`ownerToken`, `generation`, `accountGenerationToken`, `readDeadline`, and
`settlementDeadline`. Deadlines are epoch milliseconds. The namespace must name
the same durable fence domain used by the adopter; it is not inferred from a
later account or owner lookup.

The opt-in execution budget starts after the original claim and includes adapter
admission and ledger/probe work. The SDK uses the configured `maxLoadMs`, default
60 seconds, without refreshing it during continuation. With 180 seconds, new
reads and root effects close at 165 seconds. The reserve is the smaller of 15
seconds and one twelfth of the budget. Already accepted effects, their nested
work, and reserved empty batches may finish within the same 180-second bound.
Renewal changes expiry only, never origin identity.

`getMediaBuyDelivery` and `commitEmptyRevisions` receive `options.commit`, a
`ReportingCommitHandleV1`. Its `signal` represents settlement expiry or actual
lease loss; it is distinct from the ordinary read/transport signal. Stop and
roster replacement close read/root admission while accepted work retains its
original origin. Actual lease loss also closes nested submission. Neither a
signal nor a preflight ownership check replaces fencing at the authoritative
effect boundary.

## Registration and evidence

Call `commit.run(operationId, submit)` before submitting each effect. The SDK
durably registers the operation before invoking `submit`, which receives a child
handle for nested `run` calls. IDs must uniquely identify durable operations
within the execution. An asynchronous submission must retain and observe its
result promise while it prepares its returned submission object.

`submit` returns `ReportingCommitSubmissionV1<T>` with independent
`result: Promise<T>` and `settle(): Promise<ReportingCommitSettlementV1>`. The SDK
joins both and every registered descendant, even if the client returns early or
the result rejects. Settlement evidence is one of:

| Evidence | Meaning | SDK behavior |
| --- | --- | --- |
| `terminal`, `committed`, `proof` | Authoritative completion and known committed outcome | May return the result value after settlement. |
| `terminal`, `rolled_back`, `proof` | Authoritative terminal rollback | Rejects successful consumption; no outstanding effect. |
| `terminal`, `unknown`, `proof` | Proven quiescence, but commit outcome remains unknown | Rejects consumption and retains durable execution blocking for outcome reconciliation. |
| `excluded`, `proof` | Later effects are irrevocably excluded under the original identity | Rejects successful consumption; no outstanding effect. |
| `unresolved`, `operationId` | Terminal quiescence is unproved | Rejects consumption and retains durable execution blocking. |

The adapter defines and validates each proof against authoritative durable
receipts. A nonempty string is only its reference, not evidence by itself. The SDK
creates no effect proof from client return, throw, abort, connection discard,
idempotency, or outer rollback. A registered operation whose submission throws,
whose settlement fails, or whose callback is never dispatched remains unresolved.
Only adapter-owned reconciliation can establish exclusion for such a record.

## Required durable adapter

`ReportingCommitStoreV1` must declare `durability: 'durable'`. This is an adopter
contract, not a durability check or a supplied storage implementation. The SDK
does not create a database schema or implement cloud/financial effect fencing.

| Method | Required authoritative behavior |
| --- | --- |
| `begin(origin)` | Atomically verify the original authority and persist conflict blocking for this namespace/scope/account before any client call. Refuse an execution conflicting with unresolved or outcome-restricted work, including after lease expiry or process restart. |
| `register(origin, registration)` | Persist the unique operation ID, kind, parent and immutable origin before dispatch. Verify the original authority and applicable admission/deadline rules. A rejected registration must never authorize submission. |
| `recordSettlement(origin, id, evidence)` | Verify exact-origin effect receipts or authoritative exclusion; otherwise retain unresolved status. Preserve terminal-unknown outcome/replay restrictions independently of quiescence. |
| `completeInvocation(origin, id)` | Close invocation bookkeeping only after its registration is sealed and all durable descendants have terminal/excluded evidence. Client return is not effect evidence. Refuse closure over unresolved descendants. |
| `complete(origin)` | Atomically verify sealed invocations and known terminal/excluded effects before clearing the execution conflict block. Never discard receipts or infer permission to replay a write. |

The SDK does not call `complete` for terminal-unknown or unresolved outcomes. The
adapter must keep their execution blocked until authoritative reconciliation
resolves the restriction. Retained retry debt is not permission to replay a
possibly committed operation. Recovery is adapter-owned and must not borrow a
later lease to certify the original effect. Every competing writer must honor
the same authoritative fences and durable restrictions.

## Finalization and shutdown

The runtime joins the raw client invocations before reconciliation timeout
wrappers can detach them. It seals and drains accepted work before status/proof,
checkpoint and result finalization and again before normal lease release. A read
timeout with a later terminal commit retains retry state instead of publishing
the timeout as successful consumption. Outstanding renewal is joined before
finalization; late or identity-changing renewal fails closed. Concurrent stop
callers share completion, including retired-generation callbacks.

Subscription and optional pending-count summaries share the original read cutoff;
the optional count is sampled before read admission closes, before status writes.
Receipt and status submissions share the original settlement cutoff and retain
their raw promises through acknowledgement validation and drain. Failed,
aborted or ambiguously acknowledged submissions leave their durable invocation
open for adapter-owned reconciliation. Confirmed entries in a partial status
batch remain recorded; an ambiguous sibling prevents positive acknowledgement.
Client rejection does not certify that the remote write stopped. The optional
count read is still joined when it times out but does not fail settled work.
Positive account results require
successful coordinated completion and a current original lease after awaited
finalization. Failure paths retain fenced retry state before propagating the
original error. A rejected durable completion is shared with cleanup and never
automatically attempted again. Stop also joins generation holders awaiting error
callbacks.

At the settlement bound the SDK stops submissions and further renewal attempts.
It does not race away from pending client promises or settlement callbacks.
Unresolved durable registrations continue blocking across expiry/restart;
withholding lease release is not the protection by itself. An adapter that never
settles can keep the run or stop pending. There is no 180-second completion
guarantee. No success, replay, or automatic handoff is inferred at that bound.

Support must be established before dispatch. A client or effect that cannot
register, fence and supply authoritative settlement or durable unresolved
recovery must remain disabled. In particular, deterministic warehouse job IDs,
an abort-raced COMMIT, and a successful outer transaction do not prove that all
independent effects have stopped.
