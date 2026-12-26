# Fix guards

Checks made from repeated fix commits across the owner's repositories. Each rule catches a
recurring defect pattern with `ast-grep` and enforces a per-file ratchet.

The command comes from `fix-guards` (`uv tool install -e ~/dev/fix-guards`, installed in
`~/.local/bin/fixguard`). This directory holds only this repository's configuration and baseline:

- `fixguard.toml`: the 13 `fixguard` rules active for this repository.
- `baseline.json`: the recorded site counts per rule and file. Lower counts with
  `fixguard --update`.

Existing sites stay in `baseline.json`; any new site or unrecorded rule change fails
`tests/fix-guards.test.ts` and `fixguard --root .`.
