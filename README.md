# MacroCut

A phone-first video editor for handheld macro footage (jumping spiders, mostly). Runs entirely in the browser; nothing is uploaded.

**Live:** https://themoojuice.github.io/macro-cut/

## Use

1. **Open** a clip (MP4/MOV straight from the phone camera; H.264 or HEVC, HDR is fine).
2. **Trim** → **✨ Cut out the blurry & searching bits** to keep only the good part in one tap (Undo if you disagree), or drag the white handles / Split + Delete yourself.
3. **Stabilise** → switch on, pick **Mild**, **Medium** or **Max**. Tap **❖** to flip between before and after.
4. **Frame** (rotate, crop, zoom, aspect), **Look** (sharpen, colour), **Speed** (0.1×–2×) as you like. Once you split the clip, Look and Speed change just the part under the playhead (or flip to *Whole clip*). In Look, **Natural** and **Spood pop** are starting points (tap the lit one again to switch it off); every slider starts at 0 = the preset as-is and moves it either way. **Off** shows the clip as filmed and tap it again to get your look back. Double-tap a slider to put it back to 0. Save looks you like under **My looks**.
5. **Sound** → switch on **Clean up sound** when you talk to the camera or something bangs in the background:
   - **Bangs & knocks: Find & remove** takes out a repeating bang (hammering, a ball, a door) and leaves everything else. If it misses one, play, pause just after you hear a bang and tap **👆**: every hit like that one goes.
   - **Hiss & hum: Less / Much less** turns steady background (hiss, hum, an insect chorus) down without ever making it dead quiet.
   - **Clear, even voice** brings quiet speech up and holds loud bits back, at a standard loudness.
   - If one of the phone's two mics only hears hiss (a lens clip over it), the other one is used on its own. Tap **❖** to hear the original. The preview plays the cleaned sound, and the export uses it.
6. **Export** → Render MP4 → Save / Share. Slowed parts get smooth slow motion (Speed tab switch, on by default). Tick **✨ Extra clean** for grainy (low-light) footage.
   **Focus build-up** (for a still spider filmed while you lean in and out): *Build up* keeps every part sharp once it has been in focus, so the whole animal sharpens as the focus moves through it; *Sharp from the start* makes each still pose sharp from its first frame (the clip is read twice). Anything that moves (palps, legs, a head turn) shows as filmed instead of leaving a ghost.
7. **📸** → *Find the sharpest shots* for full-resolution stills (for iNaturalist), or save the current frame. **Stack this moment** fuses the frames within ±0.3 s into one still, taking each region from whichever frame had it sharpest (tap the result to compare with the single frame).

**Trimming:** drag near either end of a part (slide your finger up while dragging for up to 10× finer control), or put the playhead on the exact frame and tap **Start here** / **End here**.

**↶ / ↷** (top bar, or Ctrl+Z / Ctrl+Shift+Z) undo and redo any edit: cuts, looks, framing, speed, stabilise settings. One slider drag or pinch is one step; the shake measurement is never thrown away.

Your edit saves automatically on the phone; open the same clip again and it's all back (Trim → *Start this clip over* to reset).

## What's under the hood

| Part | How |
|---|---|
| Motion measuring | Frame-exact WebCodecs decode → GPU downscale → ~180 features tracked with pyramidal Lucas–Kanade on a background thread → robust (RANSAC) similarity fit: shift + rotation + zoom per frame. Anchored to keyframes (no drift), sticks to one motion layer (spider vs leaf), re-acquires after focus loss. |
| Steadying | Mild/Medium = low-pass of the camera path (keeps deliberate moves), Max = tripod lock. Auto-zoom never shows black edges; where shake exceeds the zoom budget it eases to lighter smoothing for just those moments, so tremor is still removed. |
| HDR | HLG/PQ clips are detected from the file; if the browser uploads them as plain video, the shader converts properly (HLG OOTF / PQ EOTF, BT.2020→709, highlight roll-off). |
| Look | Bicubic warp → contrast-adaptive sharpening + halo-limited fine detail + background smoothing → grading in OKLab. |
| Auto-cut | Keeps stretches that are in focus and not mid-sweep (sweep = camera motion well above the clip's normal handheld following). Gaps under 0.6 s are kept to avoid jump cuts. |
| Best shots | Ranks frames by focus (Laplacian on a noise-robust half-res grid), picks the 6 sharpest well-separated moments, renders each at full resolution with all settings applied. |
| Smooth slow motion | For parts slowed below the source frame rate, the export measures how every part of the picture moves between two real frames (grid Lucas–Kanade both ways, consistency-checked, gaps filled) and creates the in-between frames by moving both frames along that motion and blending. On a 60 fps ground truth, created frames are within ~1 dB of real ones (vs ~4.5 dB worse when repeating frames). |
| Extra clean (export switch) | Each frame is blended with its ±2 neighbours, lined up along measured motion (chained from one motion measurement per frame). Per pixel, neighbours that don't match the centre (moving legs, bad motion) get zero weight. The blend threshold adapts to the clip's measured grain, and softer neighbours are down-weighted, so clean footage is left alone. Grainy test clip: 32.3 → 36.7 dB vs noise-free truth. Spec: `docs/SPEC-multiframe.md`. |
| Stacked stills | Frames within ±0.3 s are lined up on the chosen frame by measured motion. The chosen frame is the base; another frame only replaces a region where it is clearly sharper (2–6 px detail band, so compression blocking doesn't count) *and* its structure correlates with the base (so a moved leg isn't pasted in). Worst case you get the single frame back. Spec and honest results: `docs/SPEC-multiframe.md`. |
| Focus build-up (export) | The tracker's camera maps every frame onto a canvas fixed to the spider (anchored on one frame, re-anchored only if the view moves too far), so stored pixels are resampled once in and once out. Per frame, on a ~540p decision grid: sharpness of the new frame (2–6 px detail band, minus grain), and a *still the same thing?* test (some blur of the stored view, no more than the sharpness drop allows, must match the new view in colour). The new frame replaces the stored view where it is clearly sharper, where the stored view no longer matches (moved palp: grown a little so edges go too), or where nothing is stored yet. Output shows the stored view where valid, the live frame elsewhere. *Sharp from the start* runs this twice and starts each pose from the first pass's result. Spec and results: `docs/SPEC-multiframe.md` (C). |
| Sound clean-up | The clip's sound is decoded once (WebCodecs) and cleaned on a background thread; changing a setting re-runs only the clean-up. **Mic:** if one channel's speech-band level hardly moves while the other's swings with the voice, that mic is hearing hiss and the good one is used alone. **Bangs:** onsets (sudden rises across many bands) are grouped by how alike they look; a group counts as banging only if its hits die away fast (≥ 6.5 dB within 0.15 s, where a voice starting a word keeps going) *and* keep a beat, or die away very fast. Each hit's removable sound is learned from its closest look-alikes (median, frequency-smoothed, fitted to the hit's level) and capped there, so speech over a bang survives. 👆 seeds the group from the hit just before the playhead. **Hiss & hum:** steady background from the quietest moments (low percentile per frequency over ~3 s), turned down with a smoothed Wiener gain (decision-directed), never below −10 / −18 dB. **Voice:** BS.1770 loudness, gentle levelling (2.5:1 on 0.4 s stretches, speech only), −16 LUFS, −1 dBFS peak limiter. Export stitches the kept parts (5 ms fades at joins) and encodes AAC, or Opus where the phone has no AAC encoder. Synthetic bangs mixed into a real talking clip: 2.6 → 10.5 dB (thuds), 1.4 → 8.7 dB (fast thuds); a clip without bangs is left bit-identical. |
| Saving | Each clip's edit (cuts, per-part looks and speeds, framing, stabilisation and the shake measurement) autosaves to IndexedDB on the phone. |
| Export | Sizes named for where the video goes: **YouTube 4K** (full size), **YouTube fast · 1440p**, **Reddit · 1080p** (20 Mbps ceiling: Reddit shrinks and re-encodes every upload anyway) and **Small · 720p**, each with a one-line hint and an estimated MB a minute; sizes bigger than the clip aren't offered. Offline, frame-accurate render → H.264 MP4 (VP9 fallback), constant frame rate, the clip's own sound passed through untouched (re-encoded only when it is cleaned up or some parts play at another speed, which are then silent). Screen kept awake while working. Built so every stage overlaps: the phone's hardware encoder is picked first (software only if there is none); the decoder is kept fed while frames are worked on; each frame goes to the GPU once; finished frames are converted to the encoder's own format (I420, BT.709) on the GPU and read back without waiting, a few frames in flight; motion for in-between frames and Extra clean is worked out on background threads a few frames ahead; the MP4 is written as it goes (index reserved up front, so it still starts playing straight away, and the finished file isn't copied in memory). The done message says how fast it went and the three biggest shares of the time: every moment of the export is counted in exactly one bucket (reading the clip, loading frames onto the GPU, drawing, waiting for the GPU, copying frames off it, packaging them, waiting for and feeding the encoder, writing the file, …; `js/stopwatch.js`), so the shares add up to 100%. **📋 Copy speed report** copies one line of JSON with all of it, the size asked for vs what the encoder produced, and what this phone's encoders could do instead (hardware HEVC, strict size control, AAC). **`bench.html`** is a self-running speed benchmark for a phone (or a remote test phone): it makes its own 4K60 test clip with the device's encoder, exports it as route A, route B, strict size, 1440p and 1080p, each twice in mirrored order (A B S Q F F Q S B A) so a device slowing as it warms up affects every setting about equally, times the bare H.264 and HEVC encoders, and shows one table plus a copyable JSON line; nothing to tap, nothing saved. Hold the word *Export* for hidden speed test settings: frames route A (GPU → I420, default) or B (the browser's own canvas conversion), file size usual (variable bitrate) or strict (constant); they stay set until changed back and the summary says so while they are on. If the phone takes the video hardware back partway (it does this to pages left off screen), a new decoder or encoder picks up where the old one stopped once MacroCut is back on screen, so the video still comes out whole; a graphics chip reset stops the export with a message instead of writing blank frames. |

## Limits

- Needs WebCodecs + WebGL2 (Chrome/Edge on Android or desktop).
- Smooth slow motion is created on export (the preview shows the real frames). Very fast movement, like a jump, can smear slightly in created frames; filming at 60/120 fps always helps.
- Parts at other speeds are silent in the export (their sound can't be slowed without sounding wrong); the rest keeps its sound, re-encoded (AAC, or Opus if the phone has no AAC encoder).
- Sound clean-up targets bangs that repeat and steady noise. One-off noises (a single door slam) and changing noise (traffic, wind gusts) stay; other voices stay too, since it doesn't separate voices.
- Rolling-shutter wobble isn't corrected.

## Code

```
index.html, css/app.css   UI
js/app.js                 starts the app: runs each part's init() below in order
js/app/base.js            shared state, small helpers, preview drawing, the edit plan (framing, looks, speeds)
js/app/clip.js            opening a clip, the preview video (watchdog, seeking, keeping awake), playback
js/app/timeline.js        timeline: playhead, parts, trim handles, motion graph, focus heatmap
js/app/controls.js        tabs; Steady / Frame / Look / Speed controls and gestures
js/app/sound.js           Sound clean-up controls and the cleaned-sound preview player
js/app/stills.js          sharpest-shot stills (plain and stacked), automatic trim
js/app/export.js          export sheet, last video kept, speed test settings, speed report
js/app/history.js         undo / redo, saved edits per clip, saved looks
js/app/boot.js            start-up, test hooks
bench.html, js/bench.js   self-running export speed benchmark
js/core.js                tracking, stabilisation, auto-cut maths (pure, Node-testable)
js/track-worker.js        background-thread tracker
js/gpu.js                 WebGL2: orientation, HDR, warp, sharpen, grade
js/media.js               mp4box demux (header only, streamed reads) + WebCodecs decode
js/engine.js              analysis + export pipelines (incl. in-between frames)
js/motion-worker.js       background threads for export-time motion (in-between frames, Extra clean)
js/focus.js               focus build-up: canvas geometry, anchors, per-frame driver (pure parts Node-testable)
js/store.js               saved edits (IndexedDB) and saved looks
js/look.js                looks: preset + slider tweaks → renderer settings
js/sound.js               sound clean-up: mic check, bangs, hiss & hum, voice level (pure, Node-testable)
js/sound-worker.js        background thread for the sound clean-up
js/soundctl.js            reads the clip's sound (WebCodecs), drives the thread, plays the cleaned sound in step
vendor/                   mp4box.js (BSD-3), mp4-muxer (MIT)
test/                     synthetic clip generators, Node scoring, headless-browser end-to-end tests
```

Tests: `sh test/unit.sh` runs every Node unit test (it makes the synthetic clips they need). `test/make_hard.py` (realistic hard synthetic clip with ground truth) + `test/score.mjs` (tracking error and jitter), `test/real_track.mjs` (real footage), `test/features.py` (every control measured on exported files), `test/e2e.py`, `test/hdr_e2e.py`, `test/hang.py` (simulated dead decoders), `test/upgrades.py` (auto-cut + best shots), `test/parts.py` (per-part look/speed), `test/look.test.mjs` + `test/look_ui.py` (Look presets, Off, sliders, old saved looks), `test/flow.test.mjs` + `test/slowmo.py` (in-between frames vs real 60 fps frames), `test/save.py` (save/restore), `test/undo.py` (undo/redo steps), `test/export_save.py` (finished video saves itself and is never lost), `test/stall.py` (preview recovers when the phone takes the video decoder away), `test/denoise.proto.py` + `test/clean.py` (Extra clean vs noise-free truth), `test/make_focus.py` + `test/stack.py` (stacked still vs all-sharp truth), `test/stackreal.py` + `test/stackui.py` (stacking on real footage), `test/focus.test.mjs` (focus build-up geometry), `test/make_buildup.py` + `test/buildup.py` (focus build-up vs all-sharp truth, incl. a moving object: no ghost), `test/buildup_real.py` (focus build-up on real footage, comparison video), `test/copy_lost.py` (working copy cleared mid-session: reading carries on from the picked file), `test/sound.test.mjs` (FFT, transparent analysis/resynthesis, clean-up on PCM files), `test/sound_e2e.py` (Sound tab end to end: mic choice, bangs found, preview in step, 👆, undo, reopen, two-part export carries the cleaned sound with the bangs gone vs a bang-free truth), `test/slow_sound.py` (videos with slowed parts keep the sound of the normal-speed parts, in place, slowed parts silent; cleaned sound too; normal-speed sound still passed through untouched), `test/reclaim.py` (the phone takes the decoder or encoder back mid-export or mid-measurement: every frame still comes out, exactly the same pictures; a decoder that keeps being taken fails with a message; a graphics reset writes no blank frames), `test/stopwatch.test.mjs` (time buckets add up to the total with callbacks interleaved), `test/speed_report.py` (speed report adds up, names the right route and size, test settings, report on a failed export), `test/presets.py` (destination sizes: four on a 4K clip, Reddit 1080p under 20 Mbps, 1440p, kept across a reload, no upscaling), `test/bench.py` (speed benchmark page runs to the end on its own and reports every export), `test/fresh.py` (after an update a reload runs every new file, never an old one cached by the browser; still opens offline), `test/pipeline.py` (export pipeline: GPU-converted frames vs the browser's own conversion — same frames and colour, valid fast-start MP4 with sound, speed of each).
