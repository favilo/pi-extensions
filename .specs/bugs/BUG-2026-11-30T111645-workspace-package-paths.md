# BUG-2026-11-30T111645: Workspace Pi loses relative package paths

## Problem and root cause

- **Reproduce:** Run `just pi` with account-switcher configured by a path relative to the normal agent directory. The command is missing in workspace Pi.
- **Isolate:** A stand-in Pi process receives the temporary agent directory and the unchanged account-switcher source. The original directory resolves the source; the overlay does not.
- **Hypothesize:** The launcher changes the base for package paths, rather than dropping the package entry or failing inside account-switcher.
- **Verify:** The entry is present in both configurations. Only the original base resolves it to the installed package.

Risk and security impact: low. No security exploit path identified. Do not modify global Pi settings or credentials.

## TDD fix plan

1. **RED:** Launch the workspace script with a temporary agent directory and stand-in Pi. Check that string and object package sources still resolve to their original targets, object filters survive, and the checkout replaces the configured extension package.
2. **GREEN:** Resolve non-replaced relative local package sources against the original agent directory before writing the overlay. Preserve absolute and remote sources and object metadata.
3. Run the launcher regression and the full project check.
