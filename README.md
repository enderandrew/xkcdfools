unixkcd
=========

An interactive web interface for the webcomic [xkcd](http://xkcd.com) resembling a Unix terminal. Comics can be browsed and displayed efficiently via the commands "first", "prev", "next", and "last".

Originally created as a joke for April Fools' 2010, the interface is now available at [http://xkcd.com/unixkcd/](http://xkcd.com/unixkcd/). I have MASSIVELY forked it and written something with considerable Linux versimilitude and hundreds of jokes / easter eggs.

Use the source, Luke.

Credits
-------

* Initial jokes are by Randall Munroe, Davean Scies, Chromakode, and various contributors from IRC.
* Many thanks to [Rod McFarland](http://thrind.xamai.ca/) for his original [CLI2](http://code.google.com/p/wordpress-cli/). The JavaScript CLI implementation in cli.js is a heavily modified version of the CLI2 client-side logic. CLI2 is Copyright © [Rod McFarland](http://thrind.xamai.ca/), 2006, 2007, 2008.
* The bundled version of [YUI Compressor](http://developer.yahoo.com/yui/compressor/) is  Copyright © 2007-2009, [Yahoo! Inc](http://yahoo.com). 
* T. J. Brumfield / Enderandrew rewrote the Adventure game and added hundreds more references and jokes.

License
-------

* The unixkcd code is released under  the [GNU GPLv2](http://www.gnu.org/licenses/gpl-2.0.html).
* YUI Compressor is distributed under a [BSD license](http://developer.yahoo.com/yui/license.html), with [Rhino](http://www.mozilla.org/rhino/) components licensed under [MPL](http://www.mozilla.org/MPL/).

## Text only Counter Strike
The original had a basic text adventure game about playing Counter Strike. I rewrote it to be more meta about streaming the sequel. Type `look` to start the game.

## File system, processes and permissions
You can create, delete, move and rename files (if you have permission). File permissions can be set. There is a built-in filesystem that imitates Linux behavior. You can start and stop procesess/daemons. You can install new packages. You can change users and even have .bashrc settings.

## Editor

`nano`, `vi`, `vim`, `pico`, and `emacs` share the parody nano editor. Ctrl+S saves, Ctrl+X (or Escape) exits. The terminal restores its normal input route and pins the CRT scroll container to the current prompt after layout. The editor still uses nano-style controls; it is not a real modal Vim implementation. Reboot closes the editor. Existing VFS write/permission checks remain in place.

## Showing off key features

`cat /welcome.txt` includes examples for the network, APT, personalities, incident system, service dependencies, GRUB, display modes, mixer/TTY controls and games. `network` (alias `networks`) lists unique virtual hosts, IPs and service availability. `systemctl list-dependencies` defaults to `multi-user.target`, listing enabled units and modeled dependencies. Explicit target and service queries also work, including the HAL pod bay interlock clue.

## AI personality logins

AI accounts have a shipped `.bashrc` with exported `SHELL_AI`, `MOTTO` and a simulated baud setting. `su` and `login` apply the startup profile; exiting a nested `su` restores the parent personality, motto, baud and bell. Historical login aliases resolve to the canonical accounts so file ownership and home paths agree. The accounts have passwd/group entries, home folders and dotfiles.

| `su` alias / user | Home account | Personality | Baud |
|---|---|---|---:|
| `hal`, `hal9000` | hal | hal | 1200 |
| `glados`, `aperture` | aperture | glados | 9600 |
| `wopr`, `joshua` | joshua | wopr | 300 |
| `marvin` | marvin | marvin | 1200 |
| `skynet` | skynet | skynet | 9600 |
| `eddie` | eddie | eddie | 9600 |
| `deep-thought`, `mice` | mice | deepthought | 1200 |
| `smith`, `AgentSmith` | AgentSmith | smith | 9600 |
| `mother`, `weyland` | weyland | mother | 300 |
| `unix`, `rstallman` | rstallman | unix | 9600 |
| `captcrunch` | captcrunch | ender | 300 |

Normal terminal speed is 38400 baud. Test with `su glados`, `echo "$SHELL_AI"`, `echo "$MOTTO"`, `whoami`, `exit`. New profile variables are not leaked into the parent session save when using nested `su`.

## GRUB

`/etc/ender/cross-os.conf` is where you can set new grub start-up options:

```
WINDOWS93=https://enderandrew.com/
RYOS=https://mac.enderandrew.com/
```

The two exact HTTPS URLs are allowed even across subdomains; same-origin relative absolute paths remain allowed. Previously saved blank values fall back to these defaults. Other cross-origin URLs are rejected. Boot target selection is consumed and state saved before navigation. `sudo grub-reboot windows93` or `sudo grub-reboot ryos`, then `sudo reboot`. `memtest` prints a simulated diagnostic and a summary at the end of boot. No host memory or physical devices are accessed. Actual external navigation is restricted in the test environment; URL selection and boot execution are covered, but deployed destinations were not loaded.

## Retro hardware

* `mode c64`, `mode mda`, `mode cga`: retained and strengthened CSS overrides.
* `mode loose-cable`: static color-channel separation/contrast artifact.
* `mode burn-in`: static translucent ghost of login screen.
* `mode list` and `mode off`: discover and reset modes. The two new artifact modes are disabled in reduced-motion safe mode.
* `stty 300`, `stty 1200`, `stty speed`, `stty -a`, `stty sane`: visual serial output pacing below 9600 baud. It approximates ten bits per character using stepped clipping, capped at five seconds per line and twenty seconds queued; large bursts fast-forward rather than block the shell. Commands and redirects still execute immediately, and reduced-motion mode bypasses the reveal. Not a real serial transport.
* `setterm -blength 0` disables the synthesized terminal bell, not keyboard sounds. `setterm -blength 120` enables a 120 ms tone. `beep` and `printf '\a'` exercise the bell; master mute and volume also apply. Browser audio policies may suppress playback.

## Incidents (spoilers below)

`incident list` enumerates all 13 incidents; `incident info ID` shows the selected clue; `sudo incident start ID` initializes the state and sends mail; `quests` reports active/completed cases. The previous three incidents remain. Automatic incidents remain opt-in. All fictional state and logs are local.

| ID | Quest | Completion condition |
|---|---|---|
| lunch | The sandwich emergency | Restore sandwichd and request privileged sandwich |
| standards | One standard too many | Set MODE=freeze and restart standardsd |
| emacs | The editor that ate the disk | Stop Emacs and truncate its log |
| judgment | Stop Judgment Day | Set JUDGMENT_DAY=disarmed in /etc/ender/skynet.conf, run skynetctl status |
| podbay | Open the pod bay doors | Set INTERLOCK=unlocked in /etc/ender/podbay.conf, run sudo podbay open while HAL is running |
| answer | Find the Answer | Restore deep-thought, install lib42, run answer42 |
| bobby | Contain Little Bobby Tables | Set SANITIZE=yes in /etc/ender/database.conf, restart bobby-tables |
| grue | Escape the Grue | Install grue-utils, raise brightness, run gruecheck |
| hl3 | Install Half-Life 3 | Attempt apt install half-life-3 and encounter the deliberate missing-package failure |
| mirror | Reach the Mirror Universe | Select mirror boot and actually reboot |
| floppy | Recover the lost floppy | Move /lost+found/boot-floppy.img into /mnt/floppy/ |
| wopr | Prevent thermonuclear war | SSH to WOPR, log in as joshua, answer prompts, play tic-tac-toe |
| vim | Escape Vim | Discover and read man vim-exit |

Use `sudo -s` before editing protected configs with nano or echo redirection; leave the root shell with exit when finished. Note that `sudo command > file` does not elevate the redirection; use a root shell. The fake Skynet and Bobby Tables scenarios do not act on real systems. The Half-Life 3 and Vim incidents intentionally resolve through discovery, not a real installation or real Vim simulation.
