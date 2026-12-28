# Quick mode: compose a screen walkthrough

`wv compose` makes a plain screen walkthrough from a capture and a shot list. It plans the
camera, cursor, captions, voice timing and intro and outro cards. `wv gates` checks the result.
Use it for a tutorial, a README clip or a feature video with a voiceover. It is not a launch
film: for that, use the film path in [SKILL.md](../SKILL.md).

Write the flow first ([capture.md](capture.md)).

## The work loop

1. **Read the app.** Find the flow's selectors in the source. With no source, open the page with
   a short Playwright script and list the elements you need. Take the brand colours (CSS variables
   such as `--bg`, `--text`, `--accent`) and the font family.
2. **Write `flow.mjs`** (see [capture.md](capture.md)). Use seeded, fake data: no real names,
   emails, tokens, host names or IP addresses.
3. **Capture:** `APP_URL=http://localhost:3000 wv capture flow.mjs --out cap` (defaults: 1280 x
   720 CSS px, scale 2, 60 fps). Keep the size 16:9 (for example 1024 x 576); compose refuses
   another aspect ratio. The flow reads `process.env`; set what it needs on the command
   line. Open `cap/poster.png` (the first frame after the first page load settles) and read
   `cap/events.json`. Click, type and hover events have a `target` box; goto, wait and key events
   do not. `settleFrame - startFrame` stays under about 200 frames; the settle stops at 3 s, so a
   longer span means the action itself was slow. A capture writes into a staging folder and moves
   files into `--out` on success. A failed round never deletes the last good capture. The last
   lines of `wv capture` print the host load and two warnings. One warns when fewer than 5 % of
   frames show a new image; the other warns when the flow idles for over 10 s. The first is fine
   for a calm UI and a problem for a canvas or WebGL view; the `smoothness` gate tells the two
   apart. The second means a `wait` or a `waitFor` took very long: shorten it, or give the idle
   screen a shot.
4. **Write `shots.json`** (see "Shots") and, for a voiceover, `voice-script.json`:
   `[{ "id": "l1", "text": "One short sentence." }, ...]`.
5. **Voice (optional):** `wv voice voice-script.json --out voice` (default voice `am_michael`).
6. **Compose:** `wv compose cap --shots shots.json --out proj [--voice voice]`. Compose into the
   same folder each round; do not delete it, because the review sheets of earlier rounds live in it.
7. **Gates:** `wv gates proj --capture cap`. Fix every FAIL with its `Fix:` line, then run it
   again. A SKIP means the video has nothing for that gate to check (for example, no clicks).
   Change the flow, `shots.json` or the voice script; do not edit `plan.json` or `index.html`.
8. **Review:** `wv review proj` writes the beat sheet, the phone sheet and one seam sheet per shot
   cut, prints their paths, and takes seconds. Follow [review.md](review.md). When a subagent is
   available, send a fresh one only the sheets and `shots.json`. Ask for P0 and P1 lines in the
   same format.
9. **Preview, then render:** `wv preview proj` writes `proj/preview.mp4` at 640x360 and 30 fps in
   about a minute: watch the whole video and fix what the sheets hid. Then
   `wv render proj --out walkthrough.mp4` (60 fps, PNG frame extraction). `--gif` makes a 15 fps
   GIF for a README. Check the render itself ([review.md](review.md), step 6).
10. **Deliver** the MP4 path, the gate result, and the review notes you kept. Publish it as an
    artifact only when the user asks for a link.

## Shots

```json
{
  "look": { "ground": "#faf5f2", "ink": "#3a2e28", "accent": "#bd5937", "font": "Karla" },
  "intro": { "title": "Pointer", "sub": "Scrum poker in twenty seconds" },
  "outro": { "title": "example.com", "sub": "Free. No sign-up." },
  "shots": [
    { "events": ["e2", "e3"], "caption": "Name yourself and the round", "voice": "l1" },
    { "events": ["e4"], "caption": "Create the room", "voice": "l2" }
  ]
}
```

- 3 to 7 shots. One shot is one idea: the events that make it, in order. Leave out events that
  are not part of any shot; the composer speeds up the time between shots.
- A caption shows for its whole shot. A caption that names a result ("No match") belongs to a
  shot that starts when the result appears. Put the `mark` and the hold in their own shot, and
  caption the action before it ("Reveal the cards").
- Caption: 2 to 6 words. Start with a verb, or name the result. It stays on screen at least
  0.5 s + 0.3 s a word; the composer holds the picture when it needs more time. A caption ends
  with its own shot, never in the next one. Captions sit at the bottom, and move to the top when
  a control of their shot is under them. To fix the place yourself, write
  `"caption": {"text": "Create the room", "place": "top"}`; the composer then keeps it there.
- Voice line (`voice` names an id in the voice script): one or two short sentences, 19 words or
  fewer. Say why, not what the viewer already sees. The composer holds the picture for the line,
  plus 0.45 s.
- `look.cursor` is `"dark"` (default, for a light page) or `"light"` (for a dark page). It sets
  the drawn cursor fill, not the app's own cursor. `look.ground`, `look.ink` and `look.accent`
  must be 3-, 6- or 8-digit `#hex` colours. The page writes them directly into CSS, so any other
  value raises a validation error. `look` comes from the app's CSS. `font` is a Google Fonts
  family of up to 60 letters, digits and spaces, downloaded into the project. For a system font,
  pick the nearest Google family (Georgia: `Gelasio`; Helvetica, Arial or `system-ui`: `Inter`).
  Offline, it falls back to Inter and warns.
- `focus` on a shot (`auto`, `target`, `caret`, `changed`, `overview`) overrides the camera's
  choice for the shot's actions, marks included. Omit it unless review shows a wrong frame.
  Compose prints a warning when the mode changes nothing (such as `"caret"` on an event without a
  caret).
- `speed` on a shot (for example 2) plays a slow but needed step faster.
- `trim` on a shot keeps part of its picture. `"trim": {"start": 0.5, "end": 2.5}` removes the
  first and last seconds of the shot as it plays. Use it for a blank launch frame or a slow tail.
  A trim that cuts an event away prints a warning.
- `cut`: `true` on a shot starts it on a hard cut: the camera is in place on its first frame, with
  no 0.7 s move. Use it when the app jumps to a new screen and a camera move would show it half
  painted.
- `cursor: "hide"` on a shot keeps the drawn cursor off screen. Use it for a payoff shot with no
  pointer action, or an unclicked control.
- Length: intro 2.2 s, outro 2.4 s, and the shots. Do not add actions only to make the video
  longer: the length follows the story.

## What the composer decides (do not fight it)

- Zoom: at least 1.25 on a focused control, and enough to bring its text to 28 px at 1080. It
  never exceeds real capture pixels (1.33 at scale 2 and 1280 px) or pushes the box outside the
  title-safe area. The `text_readable` Fix line says which limit applied, and how wide a box
  still fits at the zoom the text needs. Compose and the gates share a 0.2 px margin, so a size
  that compose accepts never fails the gate on rounding.
- Camera moves: 0.7 s, `power3.inOut`, straight paths, no move when the next target is already
  framed. A click, key or scroll that fills the screen pulls back to the whole page after the
  caption and voice line end. If another focus window starts within 1.5 s, the camera moves
  straight to the next target instead. A wait keeps the last focus. The gates read the same eased
  move the render makes, so their zoom numbers match the picture.
- The last shot keeps its focus until the outro card, so the payoff stays on screen to the end.
- Cursor: travels 0.45 s, lands 0.12 s before the action, presses with a ripple in the accent. It
  fades out 1.5 s after the last pointer event and fades in before the next. It does not park on
  the payoff.
- Gaps: idle time up to 0.5 s plays at 1x; longer gaps are sped up to 0.4 s.
- Repeated frames: the same rule applies inside a shot. A busy host, slow WebGL draw or large
  `--scale` causes repeated frames. A run of repeated frames between two actions compresses to
  0.4 s, like a gap. Runs touching an action, a mark or the planned part of a `wait` stay intact.
  A `wait(400)` keeps its 400 ms, while extra host delay compresses. Compression never cuts time
  needed for captions, voice lines or 0.8 s of picture. The camera, cursor, captions and voice
  read the compressed clock.
- The last result stays on screen for at least 2 s.

## Rendering

`wv render` writes a progress line every percent (the frame counter of HyperFrames) and one every
10 s, so a long render is not silent. Before it starts, it estimates the HyperFrames frame cache
(frames x output pixels x 4 bytes). It refuses if the temp filesystem is too small, reporting the
cache path (`/tmp is full: 4.8 GB needed, 1.9 GB free`). Each render extracts into its own folder
there (`wv-<pid>-<time>`), and wv deletes only that folder, after a good render and after a
failure. `--keep-cache` keeps it for a look inside; no later render reads it, so delete it by
hand. The other entries belong to other programs. A render that fails with
`Unknown system error -122` is the same full disk (EDQUOT), and wv says so.

`wv preview` renders the same composition at 640x360 and 30 fps with quality draft and no page
motion blur, into `proj/preview.mp4`. Use it for a first look at the video, to inspect a gate fix
in motion, or to check voice timing. It writes a temporary `preview.html` beside `index.html` and
removes it again, because HyperFrames refuses a project with two root compositions. It is not the
delivery file: its text is small, so read the captions on the beat sheet and the render, not on
the preview.

## Gates

`cursor_on_target`, `focus_in_safe`, `no_upscale`, `text_readable`, `blank_frame`,
`dead_stretch`, `camera_churn`, `voice_fits`, `caption_clear`, `smoothness`, `camera_scale`,
`hyperframes_check`. They measure the plan and the frames. `camera_scale` loads `index.html` in
Chromium, seeks the real timeline and reads the zoom at every key. It fails if the page does not
match `plan.json`, catching bad cameras in a second. Gates do not check outside focus windows.
Full-page shots are checked only by review (the phone sheet). `cursor_on_target` and `voice_fits`
check that the plan agrees with the capture; they do not look at the picture. `dead_stretch`
allows a still picture up to 6 s under voice, or 3 s without voice. Do not add hovers or moves to
fill time. `camera_churn` fails when the camera makes more than two moves inside 2 s. `smoothness`
counts the new images a shot shows per second of its picture: a shot with motion needs 20 or
more. A stepped UI with pauses of 0.5 s or more is not motion, so the gate skips it. It also skips
shots with one picture. A capture with frame draw p95 at 150 ms or more counts as motion even
during long still runs. That shows a stalled host or page. Its Fix line names the cause (host
load, draw time or app animation) and the way out.

## Rules for the quick mode

- Do not edit `index.html` by hand for timing. Change the flow, `shots.json` or the voice script,
  and compose again. A one-off style change (a colour) is fine; say so.
- The gates and the review are the check. "It looks right" is not a check.
- Read [review.md](review.md) before step 8, and [troubleshooting.md](troubleshooting.md) when a
  capture or a gate fails.
