# e19s09: Pi permission contexts

**Finding:** Pi CLI 1.8.0 supplied a nonempty `sessionManager.getSessionId()` in all four measured `tool_call` contexts, including with `--no-session`. That flag does not make a tool call anonymous. None of the measured contexts supplied a direct `ctx.sessionId`.

## Live evidence

The offline fixture recorded only mode and capability booleans. It did not record the session ID or the tool input. Each run used a scratch project and agent directory.

| CLI mode                | `ctx.mode` | `hasUI` | Session manager ID | Presentation observed                               |
| ----------------------- | ---------- | ------- | ------------------ | --------------------------------------------------- |
| Interactive             | `tui`      | Yes     | Present            | Full Bash review; denied with Ctrl+D                |
| RPC                     | `rpc`      | Yes     | Present            | One RPC confirm; denial returned and audited        |
| Text (`--mode text -p`) | `print`    | No      | Present            | No approval; custom call audited as `deny_no_ui`    |
| JSON (`--mode json -p`) | `json`     | No      | Present            | Explicit block; custom call audited as `deny_no_ui` |

`confirm` and `custom` were callable properties in every mode. This is not a capability test: Pi RPC's `custom` is a stub and the headless runner exposes no-op UI methods. Use `hasUI` and `mode` to interpret the UI, not `typeof ctx.ui.custom` alone.

```sh
npm run build:native
node scripts/smoke-permissions-contexts.mjs
bash scripts/smoke-permissions-tui.sh
```

## SDK dispatch

`native-sdk-context.test.ts` dispatches a tool call through the real Pi SDK extension runner with `SessionManager.inMemory()`, no explicit mode, and the bundled Rust registration. It supplies no TypeScript compatibility authorizer and fails if the rich presenter is invoked.

- Without UI bindings, the SDK supplies `mode: "print"`, `hasUI: false`, and the manager ID. Rust blocks without a prompt.
- With a custom confirmation binding and no mode override, the SDK still supplies `mode: "print"`, now with `hasUI: true` and the ID of the supplied session manager. Rust presents one confirmation and settles its denial. The SDK host does not need to label itself RPC for this route.

Run `node_modules/.bin/tsx --test extensions/tool-permissions/native-sdk-context.test.ts` after building the native bundle. This drives the runner's event dispatch, not a complete assistant turn or an SDK-supplied rich terminal component.

## Boundary and limits

- Pi 1.8.0's `dist/core/extensions/runner.js` creates the callback context from the runner's session manager. `dist/core/session-manager.js` assigns an ID to new sessions, including in-memory sessions. The TUI and RPC bindings supply distinct UI contexts, while print and JSON bind without an interactive UI.
- The result covers the tested CLI modes and the SDK's unlabelled headless and confirmation routes. It does not prove parity for arbitrary rich SDK adapters, malformed native bridge contexts, or session teardown and replacement. The bundled missing-identity fixtures characterize the raw bridge, not a CLI or SDK runtime mode.
- The repository's subagent SDK creates or receives a `SessionManager` and uses `noExtensions: true`; it does not register this presenter inside the child. Its separate parent authorization contract remains deferred to e24.
- The TypeScript legacy review queue required an ID as well, so it could not present a genuinely anonymous request. The follow-up removes that branch from the registered rich presenter: a missing identity now blocks before the bridge is called. The bundled regression gives the anonymous context a presenter that would approve and verifies it is never called. Recognized RPC and confirm-only contexts without a session ID now also block before calling either `ui.confirm` or the compatibility authorizer. The bundled tests cover RPC, confirm-only TUI, the SDK's default `print` mode with a confirmation binding, and an RPC policy warning. Outside TUI and RPC, contexts that request UI but lack a callable `ui.confirm` also block in Rust: the legacy presenter cannot provide a different UI there. This is tested with a missing UI object, a custom-only UI, and a non-callable confirmation property. For TUI contexts, the registered route distinguishes callable `ui.custom`, callable `ui.confirm` with no rich UI, and neither usable surface. Missing or malformed controls now block; a truthy non-callable `custom` does not downgrade to confirmation. Callable rich UI without a registered presenter still delegates. The separate policy compatibility and deferred subagent hooks remain.

The TOML and mixed-regex exceptions are out of scope for this check. Story traceability and story-tag coverage remain skipped under the user-directed waiver.
