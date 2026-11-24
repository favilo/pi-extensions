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

## Verification
1. Run `npm test -- extensions/tool-permissions` and `npm run check`.
2. Review the callback inventory against the production bridge.
3. Exercise a permission prompt, policy save, path/trust decision, startup lifecycle, and shutdown; confirm parity.
