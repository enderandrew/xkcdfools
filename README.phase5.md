# EnderOS Phase 5 — Parody expansion

Cumulative release based on `EnderOS_Phase_4.zip`. Replace the nine source modules and `xkcd_cli_all.min.js`; retain all CSS, images, sounds, and other site assets. `index.html` is unchanged. No new browser/runtime dependencies. The combined file is already minified and requires no rebuild.

## Roadmap

1. Stability and security — implemented.
2. Virtual filesystem — implemented.
3. Shell execution — implemented.
4. Simulated kernel — implemented.
5. Parody expansion — this release.
6. Games and polish — next: foreground application isolation, game mechanics and saves, CRT accessibility, additional performance and regression work.

## Deployment and compatibility

The classic-script load order remains `geo.js`, `modes.js`, `cli.js`, `cli.startrek.js`, `cli.oregontrail.js`, `xkcd_cli.js`, `fs_expansion.js`, `xkcd_more.js`, `enderos.js`. Phase 5 changes only `enderos.js`, `fs_expansion.js`, and `xkcd_cli.js`. `phase5.patch` contains the source diff relative to Phase 4. `SHA256SUMS.txt` includes the individual sources and production bundle. Optional local rebuild: `python build.py --minify` (Terser or Node/Acorn). The shipped bundle was built using Acorn's token and AST-verified lexical minifier; no identifier renaming.

Back up browser localStorage before upgrading. Existing Phase 4 storage keys remain, and package/quest state is an optional `parody` field within `ender_shell_v1`. It is removed by the existing factory reset. The existing shipped files and shell configuration retain their normal persistence behavior. `/var/lib/dpkg/status` and `/var/log/apt/history.log` become generated views; they are not manually writable. The APT history retains the original shipped joke entries and adds the recent simulated transactions. Earlier manual changes to the package database are not imported as installed packages. Generated command files are rebuilt from the installed package state and protected from direct VFS deletion. Normal new files remain writable.

## Local APT and dpkg

All installation and networking occur within the fictional browser environment. There is no remote package repository, executable download, or native installation. `apt` and `apt-get` share the catalog; bare `apt`, `apt-get moo`, and unsupported legacy joke invocations retain their old handlers. Functional package verbs take precedence over older unrelated joke output. Supported:

- `apt list [--installed] [NAME]`, `apt search TERM`, `apt show NAME`, `apt-cache search|show NAME`
- `sudo apt install NAME [NAME ...]`, `sudo apt remove NAME`, `sudo apt purge NAME`, `sudo apt autoremove`, `sudo apt reinstall NAME`
- `apt -s install NAME` (dry run, no state change), `sudo apt update`, `sudo apt upgrade`, `apt check`
- `dpkg -l [NAME]`, `dpkg -s NAME`, `cat /var/lib/dpkg/status`, `cat /var/log/apt/history.log`

Package additions are planned and dependencies resolved before modifying the state. Unavailable or unknown packages fail with status 100; removing a dependency still needed by another package is rejected. Base packages are protected. Automatic dependencies can be removed with `autoremove` after their dependents are removed. Installed optional commands are registered and appear in `/usr/bin` and the live kernel registry; removal unregisters them. This is not Debian's complete package manager: no external repositories, archive files, maintainer scripts, alternate versions, interactive confirmation, conffile prompts, or true upgrading/reinstallation of an already-installed file. `-y` is accepted but there is no confirmation step; `-s` offers an explicit preview. `autoremove` removes currently orphaned dependencies (repeat if necessary). Package selection is intentionally limited to a curated catalog.

| Package | Command / function |
| --- | --- |
| sandwich | Shipped privileged sandwich operation |
| half-life | Shipped version 2.2 |
| standards | Shipped universal standard version 15 |
| bread-common | Sandwich dependency |
| libsudo-sandwich | sandwichctl (depends on bread-common and sandwich) |
| lib42 | answer42 (requires running deep-thought) |
| libimprobability | improbability (depends on lib42) |
| grue-utils | gruecheck (CRT brightness-aware) |
| fluxcapacitor | fluxctl |
| rubber-duck-debugger | duckdebug |
| reticulated-splines | reticulate |
| vim-exit | vim-exit |
| half-life-3 | Deliberately unavailable |
| skynet | Already embedded in PID 1, unavailable for installation |

## Service-dependent parody

`sudo make me a sandwich` retains the original ASCII sandwich/comic if sandwichd is running. If the service is stopped or suspended, the operation reports a failed connection, returns nonzero and writes a journal entry. `/etc/ender/sandwich.conf` with `BREAD=none` also makes the operation fail. `sandwichctl` reports the daemon's availability. `answer42` reports a failed calculation when deep-thought is stopped. `standardsd` logs whether its committee adopts another standard or adjourns (controlled by MODE in `/etc/ender/standards.conf`). Existing Phase 4 WOPR, HAL and GLaDOS remote environments remain intact. `skynet`, `deep-thought`, `lcars` are added to the fictional network with short simulated SSH greetings, DNS, ping and traceroute responses tied to service state. No actual network connections are made by these new commands. These additional SSH hosts are one-shot greetings rather than full remote shells. Phase 4's existing dependency graph remains the basis; this is not full systemd dependency propagation.

## Personalities

`personality --list`, `personality hal`, `personality ender`, or `export SHELL_AI=glados`. Eight profiles: ender, hal, glados, marvin, wopr, skynet, eddie, unix. `/etc/ender/personality.conf` provides the default when SHELL_AI is unset. Selected personalities add character-specific commentary to interactive `whoami`, `help`, `uname`, and `false`, not every possible command. Captured output stays clean. `personality ender` restores ordinary behavior. The setting persists using the existing shell variables. The mirror boot temporarily uses HAL; a subsequent normal boot restores the chosen profile. The quiet boot mode suppresses this additional commentary (not all legacy jokes).

## Administrative incidents

`incident list`, `sudo incident start lunch|standards|emacs`, `quests`, `mail`, `journalctl -u UNIT`. Incidents actually change service state, file contents or both, generate mail and journal clues and record persistent quest completion. They can be replayed manually. Automatic incidents are opt-in: `sudo incident auto on` checks approximately every 120 seconds while the kernel is running, the tab is visible, and the console is interactive; `sudo incident auto off` stops this. Normal boot is not disrupted by automatic incidents unless enabled. An incident's active state survives a reload, but the kernel still restores configured boot-time service state on reboot; this may partially repair an incident. Three scenarios:

- Lunch: restore sandwichd and successfully request a sandwich.
- Standards: set `MODE=freeze` in `/etc/ender/standards.conf` and restart standardsd.
- Emacs: stop the emacs service and empty its runaway `/var/log/emacs.log`. The file contains a bounded simulated log, not gigabytes of real browser storage; df is not artificially inflated.

Example (run one line at a time):

```
sudo incident start lunch
mail
journalctl -u sandwichd -n 10
sudo systemctl start sandwichd
sudo make me a sandwich
quests
sudo incident start standards
sudo -s
echo MODE=freeze >/etc/ender/standards.conf
systemctl restart standardsd
incident start emacs
systemctl stop emacs
echo "" >/var/log/emacs.log
exit
quests
```

## GRUB and cross-OS integration

`grub` lists the ten boot entries. `sudo grub menu` opens a keyboard- and pointer-operable boot selector (up/down, Enter, Escape; 8-second default). It selects the *next* simulated boot; run `sudo reboot` to apply. Alternatively `sudo grub-reboot mirror` or `sudo grub-reboot 1`. `sudo update-grub` regenerates the fictional configuration listing. To show the actual menu on each startup, edit `/etc/default/grub` and set `ENDER_MENU=1` (off by default). The menu uses a fixed eight-second countdown rather than parsing all GNU GRUB settings. One-time selections take precedence over the optional menu. Boot mode is runtime-only, not a permanent change to service enablement.

Normal, recovery (stops most optional daemons, preserves files, no root bypass), quiet personality mode, Mirror Universe (HAL commentary), Windows 93, RyOS, GNU Hurd, memory test, sandwich, and kernel panic demonstration. The last four are bounded joke/fallback entries, not destructive operations. The menu also uses the existing kernel reboot animation. Actual interactive menu layout is inline-styled; deployed CSS was not available.

Windows 93 and RyOS deployment paths were not supplied. Set them in `/etc/ender/cross-os.conf` as same-origin absolute URL paths (not filesystem paths), e.g. replace the following illustrative paths with your actual paths:

```
WINDOWS93=/your-windows93-path/
RYOS=/your-ryos-path/
```

The fields ship empty. An unconfigured entry reports how to configure it and falls back to EnderOS. External origins and protocol-relative URLs are rejected. The selected, configured target navigates the browser after saving state; cross-OS data sharing, real dual boot, and a RyOS implementation are not included. These paths must refer to your own deployed web applications.

## Tests

Run with Python Playwright and installed Chromium; these are developer-only dependencies. External requests are blocked, browser storage mocked, and the actual minified bundle loaded with the supplied HTML. `python tests/phase5_regression.py` runs main integration and boot checks; `python tests/phase5_regression.py --persistence` separately exercises state restoration. Phases 1–4 suites are retained. Results are in `tests/*_results.txt`. Live site CSS, media assets, cross-OS target navigation, real provider APIs, and exhaustively all legacy commands were not verified. See the result files for executed check counts.

Final test run: Phase 1 53/53, Phase 2 124/124, Phase 3 124/124, Phase 4 118/118, Phase 5 main 117/117, Phase 5 persistence 30/30. Total 566 executed checks (some setup checks are repeated between runs). All nine sources and the combined minified bundle pass Node syntax checks. SHA256 verification passed.
