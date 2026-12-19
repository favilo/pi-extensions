# Story e19s05: Move interactive permission surfaces into Rust

## 1. Business narrative
Rust must own the production permission prompt, steering, command, and preview callbacks. TypeScript may supply Pi and Node host operations; it must not own the migrated interaction decisions.

## 2. Actors
- Interactive Pi user
- Pi TUI host APIs
- Tool-permissions Rust runtime

## 3. Problem
TypeScript owns prompt serialization, steering-editor state, permission command behavior, and preview renderer logic.

## 4. Outcome
Rust-owned callbacks use Pi host capabilities to preserve the interactive permission experience.

## 5. Happy path
Rust queues a permission prompt, presents it through Pi UI, accepts allow/deny/steering input, records the result, handles `/permissions`, and renders permission previews.

## 6. Alternative flows
- Noninteractive sessions use the existing confirmation fallback.
- Prompt cancellation denies and clears state.
- Failed rule save informs the user and does not authorize a call.

## 7. Scope
Prompt serialization, steering, queue ownership, command behavior, and preview rendering.

## 8. Non-goals
Replacing Pi TUI/editor runtime or changing shortcuts, rule syntax, and visible interaction semantics.

## 9. Dependencies
- e19s01 through e19s04.
- e19s02 Miri validation.
- Pi UI, command, and renderer APIs [OK: existing local host API].

## 10. Assumptions
Rust can invoke the necessary Pi host capabilities through safe adapters without retaining borrowed JS values.

## 11. Data model
Owned prompt identity, queue state, steering text, rule-save request, editor state, preview model, and settled permission result.

## 12. Interfaces
Typed Rust prompt, command, and renderer services call narrow Pi capability adapters.

**Reason for Depth:** Narrow capability adapters keep UI-host values at the NAPI edge while interactive state remains owned Rust data.

## 13. Security and safety
Cancellation, unavailable UI, malformed input, and save failures deny or preserve existing fail-closed behavior.

## 14. Observability
Parity tests cover prompts, steering association, command actions, renderer registration, and denial behavior.

## 15. Compatibility
Preserve visible prompts, keyboard shortcuts, command name, preview identifier, rule destinations, and audit effects.

## 16. Requirements
#### MODIFIED: Interactive permission behavior implementation owner
**Before:** TypeScript callbacks own prompts, steering, command handling, and preview rendering.
**After:** Rust callbacks own those behaviors while Pi supplies terminal UI and editor capabilities.

## 17. Acceptance criteria
```gherkin
Scenario: Rust presents and settles a permission prompt
  Given an interactive permission request
  When a user allows, denies, or provides steering
  Then Rust returns the corresponding existing permission result
  And steering remains bound to that invocation

Scenario: Prompt cancellation fails closed
  Given a queued prompt
  When the session cancels
  Then Rust resolves the prompt as denial
  And removes pending queue state

Scenario: Rust handles permissions command and preview
  Given Pi invokes the registered command or renderer
  When Rust handles it
  Then the existing command and preview outcomes are preserved
```

## 18. Out of scope
Deleting final TypeScript loader glue and changing Pi's own UI runtime.

## 19. Risks
TUI API gaps may expose a host capability unavailable through the current Rust wrapper. Detect via feature-parity integration tests before deleting TypeScript logic.

## 20. Implementation steps
1. Add parity contracts for prompt queue, steering, command, and renderer behavior → verify: `npm test -- extensions/tool-permissions`
2. Implement Rust-owned interactive services using narrow Pi host adapters → verify: `npm test -- extensions/tool-permissions`
3. Remove superseded production TypeScript callbacks while preserving the interaction contract → verify: `npm run check`
4. Add and run a deterministic live Pi smoke fixture → verify: the checks under **Automated TUI smoke coverage** below.

## Current implementation and remaining work

Implementation is in place through `1d1429d4`. The live WASM path owns prompt ordering, custom dialog construction, rendering and input dispatch, steering navigation and submission, and rule-save outcomes. Rust also registers the permission preview renderer and `/permissions`.

TypeScript still supplies Pi key decoding, terminal styling and wrapping, editor widgets, live preview lookup, trust and filesystem calls, and the external editor launcher. A separate no-WASM fallback remains; it does not replace individual callbacks in a loaded WASM prompt.

The full `npm run check` passed at `1d1429d4`: 410 preflight tests passed with no failures, and the Rust workspace tests passed. Focused tests exercise the built WASM package, real editor subprocesses, persisted rules, denial, cancellation, and settled-preview hiding.

The user completed a manual `just pi` smoke pass earlier in the migration. The automated PTY smoke below verifies the final dialog factory revision.

Final session lifecycle and shutdown cleanup belong to **e19s08**. Final loader/bridge reduction belongs to **e19s06**, after e19s08. WASM trap recovery belongs to **e19s07**. Do not treat those as e19s05 failures or mark e19s05 passing before its own live verification.

Story traceability generation and story-tag checks are waived per the user directive; they were not run.

## Verification script
1. Run permission extension tests.
2. In a TUI session, trigger a permission prompt, deny with steering, and invoke `/permissions`.
3. Confirm preview rendering and cancellation behavior match baseline.

### Automated TUI smoke coverage

Run `npm run build:native`, then `npm run smoke:permissions-tui` with `agent-tui` and `jq` installed. The fixture uses Pi's normal input and tool dispatcher with a fixed offline provider. It uses a temporary home, project, and agent directory. It does not use a real model or policy file.

The smoke passed twice against Pi 0.82.1 and the built WASM package (`f2bd9f9e`):

1. Ctrl+O collapsed and expanded the permission preview.
2. Tab and Ctrl+D denied the tool with the entered steering text. The tool did not run, and the settled permission preview disappeared while Pi's Bash card remained.
3. The fixture sent an agent abort during review. The tool did not run, and another review opened afterward.
4. `/permissions user` wrote the editor sentinel to the temporary policy file. Pi then accepted input again.

The isolated RED change `a8a40284` reached the offline provider but did not present a permission review. The fixture change `35fee460` made that assertion pass. No production code changes were required.
