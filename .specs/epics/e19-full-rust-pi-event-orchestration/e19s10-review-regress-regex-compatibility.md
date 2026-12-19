# Story e19s10: Review `regress` for permission regex compatibility

## Outcome

Recommend whether `regress` can replace the host `RegExp` fallback in permission rules without changing authorization decisions. This story records evidence and an adopt, retain, or defer decision; it does not change the production engine or policy format.

## Scope

- Keep Rust `regex` as the primary engine. Compare `regress` only as a candidate fallback with the host `RegExp` used today.
- Use synthetic TOML policies and arguments. Cover lookaround, backreferences, malformed expressions, Unicode and UTF-16 differences, and multi-field allow and deny rules. Record cases in which the current engines disagree instead of assuming ECMAScript parity.
- Exercise the candidate in the project's bundled WASM runtime. Check bounded matching on long tool arguments and backtracking-heavy patterns; identify how a timeout, limit, or engine error would block authorization rather than count as a non-match.
- Do not change TOML parser compatibility, rule precedence, or the current compatibility fallback in this story.

## Acceptance criteria

1. **Given** the same policy and input, **when** the current and candidate paths run the parity corpus, **then** the review records parse and match differences and their effect on allow, deny, or review decisions, including order-sensitive multi-field cases.
2. **Given** the project WASM target and a fixed test budget, **when** normal and backtracking-heavy cases run, **then** the review records build compatibility and measured worst cases, and states whether a failure can be handled without authorizing the call.
3. **Given** the parity and runtime results, **when** the review is complete, **then** it records an adopt, retain, or defer recommendation in `.specs/verifications/e19s10-regress-review.md`. Any adoption or policy-format change requires a separate implementation decision.

This review can run alongside e19s09. It does not replace that story or automatically gate e19s06.
