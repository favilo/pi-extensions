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
- Port subagent launch authorization or the parent/child permission boundary before [e24](../e24-parallel-subagents-navigable-ui/epic.yaml). Keep the existing TypeScript checks until that epic revisits concurrency and approval routing. Keep the already-native result lookup and export paths in Rust.

## Acceptance criteria
- Each remaining callback is classified as Pi-specific (`ScopedPi`), generic host OS (`NodeHost`), or obsolete.
- NodeHost methods are typed, minimal, and fail explicitly when required capabilities are absent.
- Rust owns the interpretation and policy for every migrated capability.
- Parity tests prove no changed authorization, cancellation, audit, or prompt outcome, except for the approved removal of presentation-only size denials. Active reviews show the complete diff or command, while settled history may remain compact.
- The production tool-permissions bridge contains no callback that combines host access with permission policy, except for the explicitly retained subagent authorization path. This exception must not authorize anything when native initialization fails.

## Implementation status

- [Callback inventory](e19s09-callback-inventory.md) is current. Rust owns host filesystem orchestration for audit storage, path trust, rule writes, and the `/permissions` target. Pi supplies project trust, editor, and terminal capabilities.
- Rust owns ordinary `subagent_result` lookups, export decisions and warnings, and export review preparation and settlement. The shared TUI presenter still runs through a TypeScript adapter. Rust `regex` remains primary; JavaScript-only patterns use the host `RegExp` without delegating the decision. A [Rust-only policy dialect](../../LATER.md#revisit-the-permission-policy-regex-dialect) is deferred.
- Rust owns ordinary path authorization for `read`, `grep`, `find`, and `ls`. All four tools use `permissions.read` and keep their own name in prompts, denials, and audit records. Configured decisions use the canonical path and the remaining tool arguments. Trusted project policy takes precedence over user policy. Rust prepares and settles RPC, TUI, and plain confirmation reviews. A context with `ui.confirm` can use the native confirmation queue even if it has no RPC label. The TUI still uses the shared TypeScript presenter for rich interaction, rule saves, and steering.
- Rust handles ECMAScript-only read regexes through the typed host `RegExp`, including mixed-field rules whose Rust precheck has the same outcome in any field order. Rust preserves legacy containment at the POSIX filesystem root and uses Node's `relative` for canonical drive-letter paths outside a trusted project scope. This does not change path resolution or establish full Windows parity. UNC paths, trusted non-POSIX containment, unresolved TOML differences, genuinely order-dependent rule evaluation, and unsupported presentation contexts still delegate.

- Rust owns ordinary write decisions, including new-file path resolution and configured content denies before YOLO. Read and write authorization share canonical arguments and auditing under `tool_call::path`. Rust prepares a complete write diff through Pi's typed formatting primitive. RPC and TUI presentation live under `tool_call::review`. With the companion renderer loaded, active edit, write, and Bash reviews use one expanded Pi tool card; Pi handles collapse and expand.

- Rust owns ordinary `edit` preflight, authorization, and reviews. A typed Pi edit dry run returns either the engine error or the before/after text without writing the file. Rust blocks preflight errors before configured allow rules or YOLO. Valid edits use the write policy and keep the `edit` review and audit labels. Unsupported policy and presentation cases still delegate.

- Rust settles ordinary main-session Bash allows and denials, including an atomic deny when any parsed subcommand matches a deny. Unparsed syntax still requires explicit approval even under YOLO or a broad allow; headless calls block. Rust prepares and settles ordinary Bash reviews in TUI and RPC. Pi displays the complete command and receives parsed subcommands for rule saves; the prompt no longer repeats the policy-file location. Recognized Bash policy diagnostics use Rust's shared warning: they block headlessly or require one-time approval before any normal Bash outcome. Rust keeps the attempted-command audit ahead of that warning. Unresolved policy compatibility and unsupported presentation contexts still delegate. Child-session Bash policy is unchanged.

- Rust settles direct custom-tool allows, denies, and recognized policy warnings. It reads Pi's current tool catalog on each call: tools absent from that catalog cannot inherit configured allows or YOLO. Rust prepares and settles ordinary interactive custom-tool reviews. The bridge uses named review variants rather than positional unions. Registered custom tools with addressable argument fields offer Ctrl+E to edit a repo rule and Ctrl+Shift+E to edit a user rule, with field names and match-nothing placeholders rather than argument values. The editor requires a nonempty rule with no untouched placeholders; these prompts have no quick-save. Repo edits still require project trust. Unregistered tools do not offer rule saving. This does not change codemode discovery or child-session handling.

- Rust routes deferred subagent launch and parent/child permission events to a dedicated TypeScript authorizer. If that callback is absent, Rust blocks rather than trying the compatibility callback. Both routes retain the session-active checks. This split does not move or change the e24 authorization policy.

## Remaining work

1. Preserve the now-tested TOML compatibility route and the fallback for order-dependent mixed-field rules when narrowing delegation. Do not rewrite policy files or reinterpret metadata. Keep the presentation fallback when the context lacks capabilities or session identity needed by the native review queue.
2. Narrow the remaining compatibility authorizer as parity permits. The subagent path is already separate and remains deferred to e24. Exports share the native compatibility precheck: an already-matched deny does not delegate because of a later, unreachable rule. Keep delegation for unresolved TOML differences and reached mixed-field rules whose behavior depends on field order; do not turn an unsupported deny into a non-match or change the policy dialect.
3. Move shared prompt orchestration into Rust while retaining Pi's presentation and editor primitives. Remove superseded authorization, review, steering, and preview callbacks after parity passes. Keep only the TypeScript paths still required by the deferred subagent behavior.
4. Verify and accept e19s09 before e19s06 (loader-only handoff), then e19s07 (WASM trap handling).

Windows end-to-end verification and changes to UNC and trusted non-POSIX path behavior are deferred at the user's direction. Retain their existing fallback and revisit if a user reports a problem.

## Verification
1. Run `npm run lint:rust -- -- -D warnings`, `npm test -- extensions/tool-permissions`, and `npm run check`.
2. Review the callback inventory against the production bridge.
3. Run `npm run smoke:permissions-tui` and `bash scripts/smoke-permissions-preview-tui.sh`. Confirm lifecycle and permission parity, one complete active preview, and native collapse/expand. Use `just smoke` for a manual pass with the configured plugin set.
4. Story traceability generation and story-tag coverage checks are skipped under the user-directed waiver; they are not passing checks.

Latest slices: RED `e8f3841f` failed in isolation; GREEN `4fa5ad2b` covers the deterministic mixed-field deny. RED `4c886416` failed in isolation for native `grep`, `find`, and `ls` RPC reviews. All three contracts now pass with distinct labels and audit names. Strict Clippy, `npm run check`, and the live Pi TUI smoke passed. The first full regression run stalled after known editor timeouts; the standard retry passed (461 passed, 1 skipped). RED `866caafc` failed in isolation for drive-letter containment. The new contract passed with Node's `win32.relative` and controlled filesystem results: a same-drive child was allowed and a link to another drive was denied headlessly. Strict Clippy, `npm run check`, the standard regression suite (462 passed, 1 skipped), and the live Pi TUI smoke passed. The six-commit squash (`3ee49b7b`) preserved the original tip tree; those RED/GREEN IDs describe pre-squash evidence. After the squash, confirm-only RED `5ad04b6f` failed in isolation for TUI and unlabeled contexts. Both cases passed after the fix. Strict Clippy, `npm run check`, the standard regression suite (464 passed, 1 skipped), and the live Pi TUI smoke passed. This is interim evidence, not story acceptance or Windows end-to-end verification.

Write review REDs `0ba36c1d` and `9bcad537` failed in isolation. Native write reviews now include the full diff. Live single-card RED `1fbd11f0` reproduced the duplicate Bash card after building WASM in isolation. The final `agent-tui` pass used `just smoke` with the installed Pi, configured plugins, and the actual Ctrl+Y submit binding. It confirmed one complete foreground and background Bash command, Pi's native collapse and expand, correct foreground output and background completion, one edit diff, and a write preview visible through line 1,002. Strict Clippy, `npm run check`, both Pi TUI smokes, and the regression suite (473 passed, 1 skipped) passed.

Edit RED `a89212c8` failed in isolation because bundled registration delegated an inapplicable edit instead of enforcing native preflight. GREEN `44035516` passed. Bundled WASM now returns Pi's exact diagnostic, applies configured allow/deny rules to valid edits, and presents the complete diff without writing the file. With the configured plugins and keybindings in `just smoke`, an inapplicable edit showed the Pi error without opening a review. A valid edit showed one complete inline diff; Ctrl+D denied it. Formatting, strict Clippy, `npm run check`, both Pi TUI smoke scripts, and the permission regressions (477 passed, 1 skipped) passed.

Bash RED `d68b7cc2` failed in isolation because registration delegated a denied pipeline to TypeScript. Bundled WASM now settles the raw deny, the subcommand deny, an all-allowed pipeline, and the headless denial for unparsed syntax. Strict Clippy, `npm run check`, both Pi TUI smoke scripts, and the permission regressions (481 passed, 1 skipped) passed. At that stage the TUI smoke verified the then-retained interactive route. Bash review RED `1a131e3d` failed in isolation; the native review now passes the complete command and subcommand list to Pi, and settles denials with command-specific audit and steering. An RPC test confirms unsupported syntax still requires confirmation even under a broad allow and YOLO. GREEN `bad94868` passed both Pi TUI smokes.

Compact prompt RED `1fe97843` failed in isolation: the edit title always used the absolute path and the path was repeated. Edit reviews now put a relative path in the title for targets inside the current directory and the canonical absolute path for external targets. The diff and save shortcuts are unchanged, and the generic rule-saving hint is gone. In the configured offline Pi session, the edit title and full diff appeared together. The Bash review showed both command lines, and Ctrl+S listed both subcommands. Both reviews denied via Ctrl+D. Strict Clippy, `npm run check`, and both Pi TUI smokes passed. The first regression run hit `BUG-2026-12-08-background-bash-cancellation`; the standard retry passed (484 passed, 1 skipped).

Bash diagnostic RED `c72e9990` failed in isolation because the native route delegated an invalid regex policy. Bundled tests now verify the headless denial before YOLO, command audit order, and one-time TUI approval with no rule-saving option. Strict Clippy, `npm run check`, both Pi TUI smoke scripts, and permission regressions (486 passed, 1 skipped) passed. The warning itself was verified through the bundled registration fixture.

Custom-tool RED `26ed8416` failed in isolation and GREEN `0adaa027` settled direct policy in Rust, including tool additions and removals after registration. Review RED `01036c7d` failed in isolation because custom prompts delegated. The interactive slice passed strict Clippy, `npm run check`, permission regressions (488 passed, 1 skipped), and both Pi TUI smokes. The preview smoke verified Ctrl+E with a scratch editor and user policy: the draft contained only a placeholder, the saved rule allowed another matching call, and a different argument still required approval.

Scoped editor RED `8f930eea` reproduced the old Ctrl+E user save in isolated live Pi. The scope smoke now verifies separate repo and user policy files and checks that a user edit does not change the repo file. Both spelled variants of agent-tui's named shifted chord were rejected by the CLI; the test sends the distinct CSI-u Ctrl+Shift+E bytes through agent-tui instead. The same smoke sends CSI-u Ctrl+Shift+A and verifies user-only policy saves in normal review, steering, and Bash subcommand selection. Plain Ctrl+A saves only to repo policy. Subcommand saving leaves the current invocation awaiting approval.

Export compatibility RED `4a0c5301` failed in isolation because an unreachable mixed-field allow caused delegation ahead of a matching deny. Both the deterministic native deny and the reached ambiguous-rule fallback now pass. Strict Clippy, `npm run check`, the Pi lifecycle smoke, and the permission suite (490 passed, 1 skipped) passed.

The TOML compatibility fixtures pin both directions. `smol-toml` accepts `metadata = 1e9999` and `metadata = 1900-02-29` where the bundled Rust parser rejects the file. A trusted project deny in either file delegates before a lower-scope user allow or YOLO; the TypeScript scope resolver still denies. Conversely, the native-first loader accepts `metadata = 9007199254740992` and preserves the deny even though the raw legacy parser rejects the metadata. Keep native-first precedence and retain the syntax fallback; this characterization changes neither parser nor the policy dialect.

Deferred subagent routing RED `a56df16e` failed in isolation. The bundled regression now verifies that subagent events cannot cross into the compatibility callback, that a missing subagent authorizer blocks, and that compatibility calls do not enter subagent authorization. Formatting, strict Clippy, the native build, three targeted bundled tests, `npm run check`, permission regressions (494 passed, 1 skipped), and the Pi lifecycle TUI smoke passed. This is interim evidence, not story acceptance.
