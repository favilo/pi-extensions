# Later

Unfinished ideas. Add the next idea at the bottom. This file is a holding list,
not a plan, and it does not start work.

## Revisit the permission policy regex dialect

**Deferred during e19s09 (2026-12-09).** Do not change which configured rules
match during the Rust ownership migration. Use Rust `regex` as the primary
engine and preserve ECMAScript-only patterns, such as lookbehind and
backreferences, through the host `RegExp` engine where needed. The host performs
regex operations only; Rust owns permission decisions, precedence, and audit.

[e19s10](epics/e19-full-rust-pi-event-orchestration/e19s10-review-regress-regex-compatibility.md) will review `regress` as a replacement for the host regex fallback. That review does not change the policy dialect.

Treat a Rust-only dialect as a separate policy-format change. Before removing
compatibility, identify rules that use ECMAScript-only syntax or match
differently between engines. Provide a way to validate and migrate those rules,
and verify that an unsupported deny rule cannot silently become a non-match.

