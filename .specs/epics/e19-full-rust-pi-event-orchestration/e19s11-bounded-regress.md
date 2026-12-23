# Bounded `regress` authorization

Replace JavaScript `RegExp` and Rust `regex` in permission-rule evaluation with `regress` in ECMAScript UTF-16 code-unit mode. Other internal regexes need not change. A single engine avoids maintaining a second policy dialect. Do not combine this change with the permission reload bug.

1. Prove a killable worker can load the real bundled WASM and run `regress`. Give it a deadline covering startup, compilation, and matching. Abort must settle promptly and terminate the worker; timeout, abort, trap, and transport failure are errors, not `NoMatch`. Test with real WASM and explicit abort, deadline, Unicode, and invalid pattern cases.
2. Move whole per-scope rule evaluation into the worker, including validation. Take ordered policy and argument snapshots once; do not rerun evaluation against mutable input after an await. Keep scope precedence, authorization decisions, and UI ownership in Rust. Bind worker calls to the active invocation and session. Use one cumulative budget for evaluation across scopes and bound worker concurrency.
3. Exercise the registered authorization path, including a terminal failure while evaluating a deny before an allow, malformed-policy diagnostics, ordering, user/project precedence, and review and save behavior. Budget exhaustion and worker failure must block before YOLO, policy-warning override, or TypeScript delegation. After cancellation, a fresh call must still work.
4. Inventory intentional changes from current mixed-engine evaluation against the existing policy corpus. Remove the production host regex capability only after parity gates pass. Keep Node `RegExp` as a test oracle, not an authorization fallback.

## Cutover status

The registered custom-tool fixture exercises the real WASM batch evaluator. A decisive trusted project policy prevents evaluation of a lower-priority user policy; if the project asks, a reached invalid or unreadable user policy reaches the existing warning for that file. A worker timeout blocks before YOLO and is audited separately from a configuration warning.

The production entrypoint now uses the bounded worker for registered custom tools, including MCP tools and the finder tools. Up to four workers may run concurrently and up to 64 jobs may wait; the two-second deadline includes queue wait, startup, parsing, and matching. A worker keeps its slot until exit. A worker-local `smol-toml` adapter handles the known legacy metadata cases without evaluating regexes; Rust still validates and evaluates their rules with `regress`.

Bash submits its full arguments, raw command, and parsed subcommands in one batch with the same deadline. The worker returns the decisive scope with each result. Rust keeps command and subcommand deny ordering, YOLO handling, audits, and review presentation. The deadline never covers user review or tool execution.

`read`, `grep`, `find`, and `ls` now submit canonical arguments under `permissions.read`. Rust still owns path resolution, containment, `.aiignore`, audit identity, and external-path review. A worker failure blocks before a containment or YOLO allow.

Writes and preflighted edits now submit canonical arguments under `permissions.write`. Failed edit preflight blocks before worker evaluation. Rust retains `.aiignore`, path containment, approval decisions, and preview preparation. Containment alone allows ordinary in-project reads, not writes; unmatched local and external writes still require approval.

Context exports now check only the canonical destination under `permissions.write`. Ordinary subagent result lookups do not start a worker. An unmatched export still requires approval, even inside the project; a worker timeout blocks before any prompt or YOLO.

Registered permission reviews now validate edited rules with the bounded worker before saving the exact validated text. A failed check leaves the rule unsaved, and a cancelled review cannot save or approve on a late reply. Rust saves quick rules directly because it constructs them from escaped literals. The standalone save API still uses the old engines.

A registration with a policy worker cannot fall back to either legacy rule evaluation or the TypeScript authorizer when it cannot prepare or present a call. A known unregistered tool still gets native interactive review without policy evaluation. The legacy registration path without a worker and the compatibility callback remain in the code for now. The deferred subagent boundary is unchanged.

## Pause checkpoint

Land the verified worker-backed cutover as a partial delivery. Do not mark e19 complete. At `820afd99`, `npm run check`, `npm test` (47 Rust and 552 TypeScript passed; one skipped), strict Clippy, and installed Pi print/JSON/RPC and two TUI smokes passed. The review-bridge changes in this branch also distinguish cancellation from explicit denial and log a classified cancellation cause. They do not establish the cause of the previously reported `/reload` incident.

1. **e19s06: Make the TypeScript entrypoint loader-only.** `extensions/tool-permissions/index.ts` still has about 690 lines in the general fallback dispatcher and its handler region (read-family, write/edit, Bash, exports, and custom tools, including some shared helpers). This is a first-pass deletion inventory, not a net line-count forecast. Remove the `authorizeToolCall` bridge, move general fallback tests to the real bundled registration, and remove helpers with no remaining callers. Then extract policy-free host setup and presenter wiring from the entrypoint. Keep the worker transport, the legacy TOML parser adapter, the Pi UI primitives, and the explicitly retained e24 subagent checks; do not delete every TypeScript module.
2. **Finish the e19s11 compatibility cleanup alongside e19s06.** Retire the Rust registration's no-worker legacy branch and remove the old matcher from standalone rule saving and migrated policy APIs once their callers are migrated. Keep Node `RegExp` as a parity oracle only after the remaining production callers are gone. Record intentional policy differences against the corpus, especially ordering and legacy metadata; do not count the worker-backed cutover as proof of full parity.
3. **e19s07: Handle WASM traps at the runtime boundary.** Verify fail-closed behavior, cleanup, and recovery separately from the worker's policy timeout. Leave subagent launch and parent/child authorization to e24; Windows remains deferred.

The earlier review's retain recommendation is superseded as a target, not as runtime evidence: its worker isolation, full policy parity, and fail-closed requirements still apply. Skip story traceability generation and story-tag coverage under the user-directed waiver.
