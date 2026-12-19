# e19s08 security review

Scope: Rust-owned lifecycle startup and shutdown cleanup in `e9a6569c`, including the active native prompt queue and the removed TypeScript shutdown bridge.

- Shutdown authorization: `ScopedPi` revokes the session before cleanup. Tool calls check the active token before dispatch and again after an asynchronous host authorization result, so shutdown cannot authorize late work.
- Prompt settlement: Rust closes only the queue for the current N-API environment and resolves every active or queued deferred prompt with a fail-closed `Deny` response. A late presenter settlement cannot find an active prompt and is ignored.
- Presentation cancellation: TypeScript reacts only to a failed Rust queue result by aborting its local presentation. It does not decide lifecycle behavior or authorization.
- Boundary reduction: `closeSessionPrompts` was removed from the TypeScript bridge. No new filesystem, process, network, deserialization, or shell-input path was introduced.

No finding met the HIGH-confidence reporting threshold. The reviewed lifecycle path fails closed on queue, presenter, and authorization races.
