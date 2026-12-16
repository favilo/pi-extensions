# e19s09 production callback inventory

This inventory covers the production registration bridge and the callback arguments still supplied to standalone WASM exports. Pi’s native `ExtensionAPI` methods and event/context fields are already part of the `ScopedPi`/`Pi` boundary.

| Capability | Current Rust consumer | Classification | Destination |
| --- | --- | --- | --- |
| `authorizeToolCall` | `registration::register_tool_call` | Temporary non-subagent compatibility | Rust handles ordinary `subagent_result` lookups and export decisions, warnings, and reviews. `read`, `grep`, `find`, and `ls` share native path authorization and the `permissions.read` policy. Rust retains each tool's identity in warnings, reviews, and audits. The compatibility decoder preserves legacy date-as-table behavior, rule-key normalization, and ECMAScript argument lookup through `pi_api::JsRegExp`; read-family prechecks stay native when field order cannot change the outcome. Canonical drive-letter paths outside a trusted project scope use Node's `relative`. Confirm-only contexts with session identity use the native queue even without an RPC mode label. UNC paths and trusted non-POSIX containment are deferred. Rust handles ordinary write and edit path resolution, policy decisions, headless denials, and interactive diff review preparation. Rust blocks failed edit preflights before configured authorization or YOLO. Rust also settles ordinary main-session Bash allows and denials, including raw and subcommand denies before YOLO. Rust prepares and settles ordinary Bash reviews and recognized policy diagnostics. Rust also settles ordinary direct custom-tool decisions and reviews. Unsupported review contexts still delegate. The transitional handler covers unsupported arguments and presentation contexts, unmigrated tools, deferred paths, unresolved TOML parser differences, and order-dependent mixed-field rules. Already-native subagent result lookup and ordinary export do not move back. |
| `authorizeSubagentCall` | `registration::register_tool_call` | Deferred subagent authorization | Rust routes only `subagent` and `subagent-tool-request` here, and blocks them if the adapter is absent. Existing launch and parent/child policy remains in TypeScript until e24. |
| Pi `getAllTools` | `tool_call::custom` via `pi_api::ToolCatalog` | Pi tool registration metadata | Read live names on each custom call, so additions and removals are visible. Rust decides whether policy and rule saving apply. |
| `editPreflight` | `tool_call::path::edit` via `pi_api::EditEngine` | Pi edit engine | Dry-runs Pi's edit operation without writing. Returns the exact engine error or the before/after text. Rust decides whether to block, allow, or review. |
| `diffPreview.generate` / `diffPreview.render` | `tool_call::path::preview` via `pi_api::TextDiff` | Pi display primitives | Pi computes and formats diff text. Rust prepares the review and decides authorization. |
| `presentPermissionReview` | `tool_call::review::tui` | Temporary shared TUI presentation adapter | Renders tagged path, Bash, custom-tool, and policy-warning reviews prepared in Rust. Rust queues registered rich reviews when the context supplies a session identity. It supplies the interaction, cancellation signal, and bound preview registration, then closes the interaction when the queue settles, even if the presenter has not returned. Contexts without that identity retain their previous queue route. Registered saves use the tool, working directory, and quick-save rule bound in Rust. Bash subcommand saves use the prepared command list; editor saves additionally take the edited JSON. The presenter displays the choices and routes key input. Rust validates and audits the outcome and attaches approval steering to the matching tool result. Confirm-only TUI contexts use the Rust confirmation queue without calling this adapter. Remove when the remaining shared prompt orchestration moves to Rust. |
| `handleToolResult` (removed) | Formerly the registration result handler | Temporary permission-result state | Rust leaves ordinary results unchanged and consumes invocation-bound steering once. |
| `recordSteering` / `discardSteering` | Rust injects these into the bridge for compatibility and deferred subagent authorization | Temporary reverse policy bridge | Registered rich reviews no longer use these callbacks. Keep them for TypeScript-owned authorization paths that still bind approval steering. |
| `permissionPreviewSummary` (removed) | Formerly the preview renderer | Preview visibility and state | `interactive::preview` reads the specific Rust review for the Pi invocation. |
| `drawPermissionPreviewText` (removed) | Formerly the preview renderer | Pi/TUI drawing | Use `ScopedPi::text_renderer` for generic styled text drawing only. |
| `trackPermissionPreview` | Rust injects this into the temporary authorization bridge | Temporary reverse adapter | Only the compatibility and deferred TypeScript paths still pass a tool-call ID and interaction back to Rust. Activated registered reviews instead receive a no-argument preview registration tied to that review. Parent-side prompts can look up their scoped Rust session registry. |
| `launchExternalEditor` | `interactive::editor` via `ScopedPi::external_editor` | Pi/TUI interaction (stops/restarts the TUI) | Keep behind a typed Pi-specific `ScopedPi` capability. |
| `projectConfig` | `interactive::editor` via `ScopedPi::project_config` | Pi configuration and persisted project trust lookup | Supplies only the agent directory, project configuration directory name, and trust entry. Rust derives and validates the destination. |
| `resolvePermissionEditorTarget` (removed) | Formerly the external editor adapter | Temporary policy/path-trust decision | `interactive::editor` now parses scope, resolves the target, and checks trust. |
| `preparePermissionsFile` (removed) | Formerly the external editor adapter | Generic host filesystem operation | Rust orchestrates `fileSystem.dirname`, `mkdir`, and `appendFile`. |
| `handleSessionStart` (removed) | none | Obsolete declaration | Lifecycle is registered by Rust. |

The [deferred regex dialect decision](../../LATER.md#revisit-the-permission-policy-regex-dialect) is separate from the callback migration.

## Standalone WASM callback arguments

| Export or binding | Callbacks | Classification and destination |
| --- | --- | --- |
| `evaluatePathTrust` | Positional canonicalize/read/directory callbacks (removed) | Rust uses `NodeHost.fileSystem` for generic filesystem operations. `native-path-trust.test.ts` covers canonicalization, directory-only patterns, and `.aiignore` enforcement through the host. |
| `writeAudit` | `append` (removed) | Rust uses `audit::storage` with the shared `NodeHost` primitives. `native-audit-write.test.ts` covers dated writes, legacy fallback, and denial if neither destination is writable. |
| `executeTool` | `execute` supplied by the caller | Pi-specific tool execution (including parent-side execution for a child). Keep a typed adapter without permission decisions. |
| `decidePrompt` | `present` | Pi UI presentation plus temporary outcome/state translation. Retain Pi UI primitives; remove translation when Rust owns presentation. |
| `PromptInteraction.presentCustom` | `setup`, `cancelled`, returned `render` and `handleInput` | Mixed Pi UI and temporary review state. Split Pi primitives from Rust presenter and state. |
| `PromptInteraction.createInputHandler` | `decode`, `editorMode`, `cancelled`, `dispatch` | Keep Pi key decoding, editor integration, and abort signals behind typed adapters. Rust owns input routing and action policy. |
| `PromptInteraction.createRenderer` | `styled`, `body`, `editor`, `editorMode`, `hasMessage` | Pi typography/editor primitives plus temporary rendering decisions. Rust owns content and rendering choices. |
| `PromptInteraction.persistRule` | `persist` (removed) | Rust checks review state, selects subcommand rules, resolves the policy destination, and writes through `NodeHost`. Pi supplies project configuration and trust facts. |

`saveRule` and `PromptInteraction.persistRule` share Rust policy-file storage. The prompt and `/permissions` also share Rust policy destination checks; the command still exposes `user` and `local`.

## NodeHost capabilities already separated

- `environment`: `get`, `homedir`.
- `time`: `nowIso`, `parseIso`.
- `fileSystem`: `dirname`, `join`, `relative`, `tmpdir`, `mkdtemp`, `mkdir`, `appendFile`, `exists`, `link`, `readFile`, `readFileIfExists`, `writeFile`, `realpath`, `lstat`, `isDirectory`, `readdir`, `readlink`, `rename`, `rm`, `symlink`, and `unlink`.

`createPrivateTempDir` and startup `appendAuditLine` have been removed. Rust owns the startup debug destination and audit storage policy. The legacy TypeScript debug writer reads the announced destination via a temporary read-only WASM export.

## Parity contracts

- `native-registration.test.ts`: separate host registration, policy file preparation, preview and tool-result behavior, `mkdtemp`, startup audit migration/rotation, and shutdown.
- `index.test.ts`: production registration and writing to the private debug destination announced by Rust.
- `native-audit-write.test.ts`, `native-path-trust.test.ts`, `native-rule-save.test.ts`, `native-tool-execution.test.ts`, and `native-prompt-queue.test.ts`: existing behavior contracts for standalone exports. Expand these in each migration slice; the presence of a contract does not imply migration is complete.

## Boundary rule

`NodeHost` must contain only generic Node/OS operations. `ScopedPi` contains Pi session, command, and TUI integration. Neither receives permission policy, trust decisions, renderer decisions, or authorization state from TypeScript.
