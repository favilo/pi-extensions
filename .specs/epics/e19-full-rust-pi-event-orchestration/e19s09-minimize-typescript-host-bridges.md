# Story e19s09: Refactor TypeScript callbacks into minimal NodeHost capabilities

## Outcome
Rust owns tool-permissions policy and orchestration. TypeScript supplies only minimal typed host operations that the WASI runtime cannot perform.

## Problem
The Rust registration bridge still carries TypeScript callbacks that mix host OS access with permission policy, rendering, lifecycle decisions, or state management. This enlarges the TypeScript dependency surface and obscures ownership.

## Scope
- Inventory every remaining tool-permissions Rust-to-TypeScript callback.
- Move generic Node/host-OS operations into `pi_api::NodeHost` with narrow typed methods.
- Keep Pi-specific APIs in `ScopedPi`.
- Move policy, parsing, path derivation, lifecycle decisions, rendering decisions, and state transitions into Rust.
- Remove superseded lifecycle-specific and extension-specific bridge callbacks after parity contracts pass.

## Non-goals
- Change visible permission behavior, shortcuts, policy syntax, audit schema, or trust boundaries.
- Replace Pi-owned terminal UI primitives.
- Make NodeHost a broad untyped callback bag.

## Acceptance criteria
- Each remaining callback is classified as Pi-specific (`ScopedPi`), generic host OS (`NodeHost`), or obsolete.
- NodeHost methods are typed, minimal, and fail explicitly when required capabilities are absent.
- Rust owns the interpretation and policy for every migrated capability.
- Parity tests prove no changed authorization, cancellation, audit, or prompt outcome.
- The production tool-permissions bridge contains no callback that combines host access with permission policy.

## Implementation status

- [Callback inventory](e19s09-callback-inventory.md) is current. Rust owns host filesystem orchestration for audit storage, path trust, rule writes, and the `/permissions` target. Pi supplies project trust, editor, and terminal capabilities.
- Rust owns ordinary `subagent_result` lookups, export decisions and warnings, and export review preparation and settlement. The shared TUI presenter still runs through a TypeScript adapter. Rust `regex` remains primary; JavaScript-only patterns use the host `RegExp` without delegating the decision. A [Rust-only policy dialect](../../LATER.md#revisit-the-permission-policy-regex-dialect) is deferred.
- Rust owns ordinary path authorization for `read`, `grep`, `find`, and `ls`. All four tools use `permissions.read` and keep their own name in prompts, denials, and audit records. Configured decisions use the canonical path and the remaining tool arguments. Trusted project policy takes precedence over user policy. Rust prepares and settles RPC, TUI, and plain confirmation reviews. A context with `ui.confirm` can use the native confirmation queue even if it has no RPC label. The TUI still uses the shared TypeScript presenter for rich interaction, rule saves, and steering.
- Rust handles ECMAScript-only read regexes through the typed host `RegExp`, including mixed-field rules whose Rust precheck has the same outcome in any field order. Rust preserves legacy containment at the POSIX filesystem root and uses Node's `relative` for canonical drive-letter paths outside a trusted project scope. This does not change path resolution or establish full Windows parity. UNC paths, trusted non-POSIX containment, unresolved TOML differences, genuinely order-dependent rule evaluation, and unsupported presentation contexts still delegate.

- Rust owns ordinary write decisions, including new-file path resolution and configured content denies before YOLO. Read and write authorization share canonical arguments and auditing under `tool_call::path`. RPC and TUI presentation live under `tool_call::review`.

## Remaining work

1. Resolve the remaining read-family policy fallbacks (TOML dialect differences and order-dependent mixed-field rules) before removing delegation. Keep the fallback when the context lacks the presentation capabilities or session identity needed by the native review queue.
2. Migrate the unmatched `write` content review, `edit` preflight and authorization, Bash, subagent launches, other registered tools, and the shared parent/child permission boundary. Resolve export fallback cases (TOML parser differences and order-sensitive mixed-field rules) without turning an unsupported deny into a non-match or changing the policy dialect.
3. Move shared prompt orchestration into Rust while retaining Pi's presentation and editor primitives. Remove the temporary authorization, review, steering, and preview callbacks only after their parity contracts pass.
4. Verify and accept e19s09 before e19s06 (loader-only handoff), then e19s07 (WASM trap handling).

Windows end-to-end verification and changes to UNC and trusted non-POSIX path behavior are deferred at the user's direction. Retain their existing fallback and revisit if a user reports a problem.

## Verification
1. Run `npm run lint:rust -- -- -D warnings`, `npm test -- extensions/tool-permissions`, and `npm run check`.
2. Review the callback inventory against the production bridge.
3. Run `npm run smoke:permissions-tui`. Exercise a permission prompt, policy save, path/trust decision, startup lifecycle, and shutdown; confirm parity.
4. Story traceability generation and story-tag coverage checks are skipped under the user-directed waiver; they are not passing checks.

Latest slices: RED `e8f3841f` failed in isolation; GREEN `4fa5ad2b` covers the deterministic mixed-field deny. RED `4c886416` failed in isolation for native `grep`, `find`, and `ls` RPC reviews. All three contracts now pass with distinct labels and audit names. Strict Clippy, `npm run check`, and the live Pi TUI smoke passed. The first full regression run stalled after known editor timeouts; the standard retry passed (461 passed, 1 skipped). RED `866caafc` failed in isolation for drive-letter containment. The new contract passed with Node's `win32.relative` and controlled filesystem results: a same-drive child was allowed and a link to another drive was denied headlessly. Strict Clippy, `npm run check`, the standard regression suite (462 passed, 1 skipped), and the live Pi TUI smoke passed. The six-commit squash (`3ee49b7b`) preserved the original tip tree; those RED/GREEN IDs describe pre-squash evidence. After the squash, confirm-only RED `5ad04b6f` failed in isolation for TUI and unlabeled contexts. Both cases passed after the fix. Strict Clippy, `npm run check`, the standard regression suite (464 passed, 1 skipped), and the live Pi TUI smoke passed. This is interim evidence, not story acceptance or Windows end-to-end verification.
