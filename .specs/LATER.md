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

## Preserve shell quoting in the subcommand rule preview

Subcommand Rule Saving Mode drops the outer single quotes around this `jq`
filter. Reproduce with:

```sh
jq -r '.balances | to_entries[] | "\(.key)\t\(.value.balance)"' documents/simplefin/latest.json
```

The preview shows:

```text
Subcommand Rule Saving Mode:
  [x] 1. jq -r .balances | to_entries[] | "\(.key)\t\(.value.balance)"
… documents/simplefin/latest.json
```

Preserve the original quoting in the preview. Without it, the displayed `|`
characters appear to be shell pipes instead of part of one `jq` argument.
Add a regression test for this example and check separately whether saving and
matching the rule retain the argument boundaries. The display alone does not
show whether rule matching or execution is affected.

## Verify and align permission review rendering across tools

Defer to a follow-up story after e19s09. Add an installed-Pi smoke with two
streamed `edit` calls. Verify their order, that only one approval is active,
that each prompt references the correct diff, and that denying one and
approving the other changes only the approved file.

Capture offline screenshots or terminal transcripts in a design note for
Bash, read-family, write, edit, custom-tool, and export reviews, plus policy
warnings. Show the original tool card, active preview, and approval controls
before and after settlement. Document which differences are intentional before
making a consistency pass. Include the tool call's `reason` in the inventory:
record where it is shown or hidden for each card type. The Bash **Active review**
currently hides it. As part of unifying the displays, make a supplied reason
visible in the active review, with the full command or diff and separate approval
controls. Record durable design decisions in an ADR if needed.

Current distinction to verify: Bash can pin a separate **Active review** card;
`edit` normally shows the diff in the original tool card with the companion
renderer. The shared queue does not imply identical rendering.

## Permissions editor improvements

For Edit Only permissions editors, I want the regexes to be filled with the current
pattern, and let the user delete the ones they don't care about.

Also I want the cursor to be located on the pattern line for ease of editing
