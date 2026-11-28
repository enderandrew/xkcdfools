# EnderOS Phase 6 — Games, accessibility and polish

Cumulative release based on the exact `EnderOS_Phase_5.zip` (SHA-256 `efbb7bfabca8260a538565a6b80f86678573fca91b90cba57f2aa12491247980`). The nine individual JavaScript sources and the ready-to-deploy `xkcd_cli_all.min.js` are provided. Existing `index.html` is unchanged. Retain your existing CSS, fonts, sounds, comic assets, and backend. No new runtime dependencies or build step are required.

## Deployment

Back up your existing browser localStorage and deployed files, then extract the ZIP over the EnderOS directory. Source order: `geo.js`, `modes.js`, `cli.js`, `cli.startrek.js`, `cli.oregontrail.js`, `xkcd_cli.js`, `fs_expansion.js`, `xkcd_more.js`, `enderos.js`. Optional local rebuild: `python build.py --minify` (Terser or Node/Acorn). The supplied bundle uses Acorn-verified lexical minification, preserving raw tokens and the AST. No global names are mangled. `phase6.patch` is a diff against the exact Phase 5 sources; `SHA256SUMS.txt` covers all nine sources and the combined bundle. `README.phase5.md` retains the earlier phase documentation.

## Roadmap

1. Stability and security — retained.
2. Virtual filesystem — retained.
3. Shell execution — retained.
4. Simulated kernel — retained.
5. Parody expansion — retained.
6. Games and polish — implemented in this release, with remaining limitations below.

## Foreground applications and saves

The two BASIC-style games use a shared `EnderApplications` lifecycle rather than replacing individual global shell commands. The tactical command table remains local to Star Trek. Launch menus and active games temporarily route input to the game; normal Linux shell dispatch and prompt are restored on quit, suspend, Ctrl+C, exceptions, or kernel boot. Game launch aliases are rejected in captured pipelines and scripts; the actual launcher checks for the interactive terminal. Other historical interactive applications still use their own existing mechanisms.

- `trek` / `startrek`: universe selection menu. `trek prime`, `trek mirror`, or `trek resume` are shortcuts.
- `oregon` / `oregontrail` / `oregon-trail`: text, graphics, or resume menu. `oregon text` starts the text game; `oregon resume` restores it. The graphical launcher still opens the existing Oregon Trail site, using `noopener`.
- In either game: `save` writes a checkpoint and continues; `suspend` saves and exits; `quit` exits without changing the saved checkpoint. Ctrl+C returns to the shell without autosaving. `help` describes the game controls.

Saves are versioned JSON in `~/.ender-games/trek.json` and `~/.ender-games/oregon.json` (per simulated account). The directory is created with requested mode 0700 and files are set to 0600. Existing save locations must be owned by the active user and cannot be final-component symlinks. Files are written using the Phase 2 VFS, validated on read, bounded to 128 KiB, and immediately passed to the persistent storage layer. Invalid saves do not replace active game state. Browser save failures are reported rather than claiming a durable save. A previous checkpoint can be resumed even after losing or winning a later unsaved session. No random-number-generator state is stored, so future rolls after resume may differ. Virtual permissions are not a real security boundary.

## Super Star Trek

- Existing 8x8 galaxy, persistent sector maps, Prime/Mirror modes, torpedoes, phasers, docking and enemy damage are preserved.
- Strict whole-number phaser/shield/direction parsing and bounded numeric warp input prevent partial inputs such as `pha 100abc`.
- Sector object placement samples a finite free-cell list instead of repeated random attempts.
- Waiting, holding position, firing weapons and docking advance the stardate; reaching the deadline is a loss.
- Damage is rounded to integer units; hull energy is clamped at zero. Damage ranges are slightly reduced. Docking restores energy and torpedoes, resets ship shields, and takes time.
- `hail` requests up to 300 energy units from an adjacent Vulcan vessel, after which that vessel leaves the quadrant. Enemy response and time advance still occur. This is a one-time encounter per vessel, not unlimited energy.
- Saved games preserve galaxy layouts, enemy energy, current location, ship supplies, scan state and universe selection.

## Oregon Trail

- The 2,040-mile trail has 16 named river crossings, forts and landmarks (approximate game distances, not a historical route survey). Travel stops exactly at each location rather than skipping it.
- A shared daily time accounting function consumes food during travel, hunting, rest, river crossing, and repairs. Seven consecutive hungry days are fatal. Viewing menus, checking supplies and changing rations do not advance time.
- Pace is steady or grueling; grueling travel is faster but increases breakdown risk. New travel speed and ration rates make the trek more feasible.
- Spare parts are consumed to repair breakdowns; otherwise repairs cost time. Forts allow resupply via the existing shopping menu. Hunting consumes ammunition and food during its two days.
- River depth is sampled once when arriving, retained through unsuccessful ferry payment attempts, and persisted when saving. Fording and caulking probabilities depend on depth; ferry crossings cost $5. Disasters cause supply loss and a three-day delay.
- Menu option 5 rests for two days, option 6 changes pace, and option 7 appears at forts. The unimplemented ATTACK dispatch was removed. Shopping rejects unsafe integer quantities.

## CRT and audio controls

```
mode c64
mode mda
mode cga
mode off
amixer sget Master
amixer sset Master 35%
amixer sset Master mute
amixer sset Master unmute
accessibility on
accessibility off
accessibility safe
```

The three additional modes provide CSS-scoped retro palettes without requiring edits to the external stylesheet. They are inspired by C64, monochrome and CGA displays; they do not emulate the graphics hardware. Original mode behavior is retained when reduced motion is off. Reduced motion defaults to the browser's `prefers-reduced-motion` setting, unless an explicit preference has been saved. It turns off active effects, restricts selectable modes, suppresses CSS animation/transition durations and known scanline/glow overlays, reduces JS smooth scrolling and typed command animation, keeps the cursor visible, and skips degauss effects. `accessibility safe` also mutes audio. **Ctrl+Alt+M** enables safe mode from the keyboard, including when a game owns the prompt. Browser/OS shortcuts may intercept it. Audio and motion preferences persist independently in `ender_audio_v1` and `ender_reduced_motion_v1`; factory reset removes them.

`EnderAudio` provides a shared master volume and mute for existing HTML audio playback, retaining per-effect gain. It tracks up to 24 live voices, evicts older non-looping sounds under load, and releases ended, failed or paused voices. Keyboard sounds reuse idle pooled elements instead of unlimited clones. Optional joke sounds load on first use rather than all being downloaded during idle startup. The generated degauss sound honors the mixer when started. Existing audio decoding still uses browser HTML audio; a full Web Audio buffer engine was not introduced. An already-running synthesized degauss burst is not interrupted by subsequent mute.

## Performance and compatibility

- `Terminal.printLines` builds a DocumentFragment for literal output, used by process and journal lists and legacy captured streams. Capture adapters preserve stream semantics rather than bypassing output redirection. Large scrollback remains bounded even if the visitor has scrolled up; exceptionally large output can discard old lines while reading them.
- Spring mode caches the current comic on scroll and uses an elapsed-time accumulator with a bounded number of fixed-rate physics steps. It no longer searches all comic nodes every animation frame.
- No new dependencies, no changes to Phase 5 boot entries or deployment paths, and no additional external requests. Cross-OS integration remains configurable through `/etc/ender/cross-os.conf` from Phase 5.

## Deliberate limitations

The full external CSS/media and deployed website were not provided, so the visual appearance, sound quality, external navigation, and live networking cannot be comprehensively verified. Browser tests use an isolated Chromium document with mocked localStorage and blocked network requests. The graphical Oregon Trail is outside this release's scope. This is a practical polish pass, not a complete rewrite of every legacy game/application; other legacy games and remote shells are not migrated to the foreground manager. Game balancing is heuristic, not the result of extensive full-campaign playtesting. Reduced motion covers the implemented controls and known animation paths, but is not a guarantee that every legacy CSS/script effect is flash-free. A complete hardware emulator, exact POSIX shell, byte-oriented streams, concurrent arbitrary jobs, full Web Audio decoding, virtualized terminal scrollback, and stained-glass flood-fill rewrite are not included. The Windows 93 and RyOS deployment URLs remain intentionally blank until configured by the site owner.

## Regression tests

Tests are developer-only Python Playwright scripts in `tests/`, with individual results. Run `python tests/phase6_regression.py`; earlier suites are named `phase1_regression.py` through `phase5_regression.py`, with a separate `phase5_regression.py --persistence` run. `CHROMIUM` can point to an installed Chromium executable. See result files for exact checks and outcomes.

Final build: 53 + 124 + 124 + 118 + 117 + 30 + 76 = **642 checks passed**. All suites ran against the shipped minified bundle. All nine scripts and the combined bundle passed `node --check`.
