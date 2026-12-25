# Contributing

Use Node 22.18+ and Pi's latest release. pi-extras supports only the latest
Pi: when Pi releases, raise the `@earendil-works/pi-coding-agent` and
`@earendil-works/pi-tui` development pins and peer minimums to it, then run
the checks below and fix what breaks. Install development dependencies with
`npm ci --ignore-scripts` and run `npm run typecheck`, `npm test`,
`npm run test:install` and `npm run audit:package`. Tests must use synthetic inputs and isolated homes.
Run `npm run test:pi -- latest` (or a release number) to typecheck and test
against one Pi release. The script puts the locked Pi back when it ends.
After a change to auto-update's npm or git calls, run
`npm run test:real-tools`. It uses the network and the npm and git on your
`PATH`, so `npm test` does not run it. After a change to the X or Bluesky
adapters of Pull Link, run `npm run test:live-links`, which reads public posts
through the real APIs. CI
does the same for `latest` on every push and every day, so a new Pi release
fails CI the same day. When you raise the minimum, change the development
pins, the peer minimums and the README together. A test checks that they
agree.
Never add account credentials, real authenticated HTML, raw session recordings
or personal machine configuration to fixtures.

Runtime source is TypeScript loaded directly by Pi. Keep all runtime dependencies
in `dependencies`; Pi-provided libraries belong in `peerDependencies`. There must
be no install/prepare lifecycle hooks. Keep the Pi resource manifest and package
file allowlist explicit. Do not bundle Pi itself.

CI splits `npm test` over shards: `PI_TEST_SHARD=2/4 npm test` runs the second
of four parts of `test:unit` (local `npm test` and shard 1 without
`PI_TEST_UNIT_ONLY=1` also run `lint:slop` and `test:kagi`; CI runs those in a
parallel `checks` job and sets `PI_TEST_UNIT_ONLY=1` on test shards). To run
fast local checks (< 9 s) before each push, enable the bundled hook once:

```sh
git config core.hooksPath .githooks
```

`scripts/test-files.mjs` packs the files by the seconds in `.ci/timings.json`.
A new test file gets the median time, so an old timings file is slower, never
wrong. To refresh it, download the timings of a recent green `main` run and
commit the result:

```sh
gh run download <run-id> --pattern 'test-timings-macos-latest-node24-*' --dir ~/.cache/pi-extras-timings
node skills/speed-up-ci/scripts/ci.mjs timings ~/.cache/pi-extras-timings/*/test-timings.xml --out .ci/timings.json
```

The default branch is consumed by unpinned Git installs. Review changes and pass
CI before merging. A tag is an optional pin, not the update mechanism for
unpinned users.

## Reaching into Pi

Some extensions patch Pi internals: the transcript's mouse dispatch, the tool
row and the assistant message. Two things about how Pi runs extensions have
caused real bugs:

- `ctx.ui`, and the `tui` a `custom` factory gets, are Proxies. Each read of a
  method returns a new wrapper, and own-property checks and deletes reach an
  empty target. Never compare, check or delete methods through them. Patch the
  class that defines the method, found with `Reflect.getPrototypeOf`, and keep
  the patch's state in a `Symbol.for` slot so a copy loaded by `/reload` shares
  it.
- Pi takes overlays off screen without closing them on `/reload` and session
  switches: no `done`, no `dispose`. Anything an overlay starts (a timer, a
  patch, a one-at-a-time flag) must let go by itself once `OnScreen` in
  `lib/band/modal.ts` says the overlay is gone.

Test such code against Pi's own classes. `tests/support/tui-reference.ts`
copies Pi's Proxy, and `tests/support/fullscreen.ts` runs Pi's real fullscreen
TUI with its mouse handling and text selection.

## Versioning

Bump once per push batch; the largest change in the batch decides.

- Minor (`0.1.0` to `0.2.0`): an extension added or removed, or a breaking
  change to an existing one (a removed or renamed tool, command or config key,
  or a changed default that users rely on).
- Patch (`0.2.0` to `0.2.1`): a fix or compatible change to how an existing
  extension works.
- None: docs, tests, CI or tooling only.

## Definition of done

A change that ships to `main` is done when:

1. `npm run typecheck`, `npm test`, `npm run test:install` and
   `npm run audit:package` pass.
2. `package.json` and `package-lock.json` carry the bumped version, and
   `CHANGELOG.md` has a matching top entry (a contract test enforces this).
3. README and `docs/` describe any new or changed behavior and config.
4. The release commit is tagged `vX.Y.Z` and pushed together with the tag.
5. The running Pi has reloaded the pushed commit and the change was checked
   live.
6. For a minor or major release, and for any release that changes something
   the preview shows (the transcript, jobs, phase row, voice row or footer), the
   preview image is re-rendered from the release candidate (`npm run
   preview:render`) and reviewed: the title, voice row, jobs and footer are
   legible in the 4:3 crop and at README width (`npm run preview:check --
   --open`), and nothing personal is on screen.
   Commit the WebP and `meta.json` with the release. A contract test fails
   until the committed image was rendered for the current minor version.
7. After the push, `npm run preview:upload` brings GitHub's social preview
   (Settings > General > Social preview) up to date. GitHub has no API for it,
   so the script renders `.github/preview/pi-extras.png` from the committed
   frame, compares it with the image GitHub serves, and only when they differ
   uploads it through the settings page in headless Chromium, then confirms
   GitHub serves it. `-- --check` only reports whether an upload is due.
   The script uses a saved GitHub web session in
   `~/.local/state/pi-extras/github-session.json` (mode 0600, outside the
   repository; treat it as a credential). GitHub ends the session two weeks
   after the login, and a visit did not extend it, so every run, and the
   preview review in step 6, prints when it expires and warns 5 days before.
   Then, or when it is missing or expired, the user logs in again with
   `npm run preview:upload -- --login`, which opens a browser window.

Before publication, inspect `git ls-files`, run a secret scanner across the full
history, inspect `npm pack --dry-run --json`, and inspect the actual archive.
Review licenses and third-party notices when copying or adding dependencies.
