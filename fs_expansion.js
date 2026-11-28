/*
 * fs_expansion.js — fills out the Ender console filesystem
 *
 * Load AFTER xkcd_cli.js:
 *     <script type="text/javascript" src="fs_expansion.js"></script>
 *
 * What it does
 *   - Adds the directories a real box has and this one didn't: /proc, /sys,
 *     /run, /sbin, /opt, /srv, /lost+found, /usr/{bin,sbin,lib,share,include,
 *     src,games}, /var/{log,mail,spool,www,lib,cache,tmp,backups}.
 *   - Fleshes out /etc, /dev, /boot, /lib, /mnt, /tmp, /root.
 *   - Gives every home directory the usual dotfiles (ls -a), with a themed
 *     .bash_history for the residents who have one coming.
 *   - Generates everything it can from data the console already has
 *     (ProcessManager, UserGroups, fortuneList, uptime), so /proc/<pid>,
 *     systemd units, /run/*.pid, /etc/services and /usr/share/games/fortunes
 *     can never disagree with ps, systemctl, netstat or fortune.
 *
 * Rules it follows
 *   - Never overwrites an entry that already exists. Every joke file in
 *     xkcd_cli.js stays exactly as written. The only edits to existing
 *     entries are the four in REPAIRS at the bottom, each one a data fix.
 *   - Uses the existing entry shapes only: {type:'text'|'file', content,
 *     read}, {type:'exec', permissions, contents}, dirFile(), linkFile().
 *   - cat prints each line through terminal.print(), which parses HTML and
 *     collapses empty paragraphs. So content here never contains a "<" or
 *     "&" that would start a tag or entity, and blank lines are stored as a
 *     single space (the same convention welcome.txt already uses).
 *   - Phase 2 permits ordinary entries named fs, type and enter.
 *   - owner / group / mode are recorded on entries; enderos.js reads them
 *     for ls -l, stat and the permission checks.
 */
(function () {
	'use strict';

	if (typeof Filesystem === 'undefined' || typeof dirFile !== 'function') {
		return; // xkcd_cli.js didn't load; nothing to extend.
	}

	var KERNEL = '6.9.1-ender';          // matches the neofetch one-liner
	var HOST = 'enderconsole';           // matches the prompt
	var has = function (o, k) { return Object.prototype.hasOwnProperty.call(o, k); };

	/* ---------------------------------------------------------------
	   Entry builders
	   --------------------------------------------------------------- */

	// Blank lines become " " so cat doesn't swallow them.
	function body(s) {
		return String(s).replace(/\n(?=\n)/g, '\n ');
	}

	function text(s, extra) {
		var o = { type: 'text', content: body(s) };
		if (extra) { for (var k in extra) { if (has(extra, k)) o[k] = extra[k]; } }
		return o;
	}

	// A file whose content is computed every time it is read, like /proc.
	// A getter (rather than a read() function) means cat, grep, wc, head,
	// stat and cp all see it as an ordinary string. Writes are ignored,
	// which is what a read-only pseudo-filesystem does anyway.
	function dyn(fn) {
		var o = { type: 'file' };
		Object.defineProperty(o, 'content', {
			enumerable: true,
			configurable: true,
			get: function () { try { return body(fn()); } catch (e) { return ''; } },
			set: function () { /* read-only */ }
		});
		return o;
	}

	// Zero-byte file. The no-op read() stops cat falling through to its
	// "you're a kitty" fallback, which is what it does for empty content.
	function empty() {
		return { type: 'text', content: '', read: function () {} };
	}

	// Same shape BIN_FS uses, so `file` describes it and ls marks it.
	function exec(desc, perms) {
		return { type: 'exec', permissions: perms || 'rwxr-xr-x', contents: '[' + (desc || 'ELF 64-bit LSB executable, x86-64') + ']' };
	}

	// Non-text data. cat prints what a terminal would: a little garbage.
	function blob(desc) {
		return {
			type: 'file',
			contents: '[' + desc + ']',
			read: function (terminal) {
				terminal.print('\u007fELF\u0002\u0001\u0001\u0000\u0000\u0000 \u00b7\u2591\u2592\u2593\u2588 ' + desc + ' \u2588\u2593\u2592\u2591\u00b7');
			}
		};
	}

	// Reading it fails the way the real thing does.
	function denied(path) {
		return {
			type: 'file',
			read: function (terminal) { terminal.printError('cat: ' + path + ': Permission denied'); }
		};
	}

	function comic(num) {
		return { read: function (terminal) { if (typeof xkcdDisplay === 'function') xkcdDisplay(terminal, num); } };
	}

	/* ---------------------------------------------------------------
	   Tree helpers
	   --------------------------------------------------------------- */

	// Returns the container object for a directory path, creating any
	// missing levels. Returns null if a path component is a file.
	function mkdirp(path) {
		var parts = path.split('/').filter(Boolean);
		var cur = Filesystem;
		for (var i = 0; i < parts.length; i++) {
			var name = parts[i];
			if (!has(cur, name)) cur[name] = dirFile(name, {});
			var node = cur[name];
			if (!node || node.type !== 'dir' || !node.fs) return null;
			cur = node.fs;
		}
		return cur;
	}

	// put('/etc/motd', 'text')  or  put('/bin/x', exec())
	// Existing entries always win.
	function put(path, entry) {
		var cut = path.lastIndexOf('/');
		var dir = mkdirp(path.slice(0, cut) || '/');
		var name = path.slice(cut + 1);
		if (!dir || !name || has(dir, name)) return;
		dir[name] = (typeof entry === 'string') ? text(entry) : entry;
	}

	function putAll(base, map) {
		Object.keys(map).forEach(function (name) { put(base + '/' + name, map[name]); });
	}

	// Mounts an existing container at a second path (merged-/usr style),
	// so both paths list the same live contents.
	function alias(path, fsObj) {
		var cut = path.lastIndexOf('/');
		var dir = mkdirp(path.slice(0, cut) || '/');
		var name = path.slice(cut + 1);
		if (dir && !has(dir, name)) dir[name] = dirFile(name, fsObj);
	}

	function own(node, owner, group, mode) {
		if (!node) return;
		node.owner = owner;
		node.group = group || owner;
		if (mode) node.mode = mode;
	}

	/* ---------------------------------------------------------------
	   Live data the console already keeps
	   --------------------------------------------------------------- */

	var procs = (typeof ProcessManager !== 'undefined' && ProcessManager.services) ? ProcessManager.services : [];

	function findProc(pid) {
		for (var i = 0; i < procs.length; i++) { if (procs[i].pid === pid) return procs[i]; }
		return null;
	}

	function currentUser() {
		try { return getUsername() || 'ehumperdinck'; } catch (e) { return 'ehumperdinck'; }
	}

	function uidOf(user) {
		if (user === 'root') return 0;
		try {
			var pw = UserGroups.passwd()[user];
			if (pw) return pw.uid;
		} catch (e) {}
		return 65534; // nobody
	}

	function gidOf(user) {
		try {
			var g = UserGroups.primaryFor(user);
			if (g && typeof g.gid === 'number') return g.gid;
		} catch (e) {}
		return user === 'root' ? 0 : 65534;
	}

	// Seconds of uptime: the fake "up N days, 04:32" the uptime command
	// reports, plus however long this tab has really been open.
	function uptimeSeconds() {
		var days = (typeof uptimed === 'number') ? uptimed : 42;
		var session = (typeof SCRIPT_LOAD_TIME === 'number') ? (Date.now() - SCRIPT_LOAD_TIME) / 1000 : 0;
		return days * 86400 + 4 * 3600 + 32 * 60 + session;
	}

	function loadAverages() {
		var m = (typeof uptime === 'string') ? uptime.match(/load averages?: ([\d.]+), ([\d.]+), ([\d.]+)/) : null;
		return m ? [m[1], m[2], m[3]] : ['0.42', '0.42', '0.42'];
	}

	var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
	function pad2(n) { return (n < 10 ? '0' : '') + n; }

	// "Nov 12 08:11:02", the given number of minutes before now.
	function stamp(minutesAgo) {
		var d = new Date(Date.now() - minutesAgo * 60000);
		var day = d.getDate();
		return MONTHS[d.getMonth()] + ' ' + (day < 10 ? ' ' : '') + day + ' ' +
			pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
	}

	// A log file whose seeded timestamps are "the last few hours" before
	// this page loaded. rows: [[minutesAgo, 'tag[pid]: message'], ...]
	// oldest first. Entries are kept as absolute times so lines appended
	// later (EnderLogs.append: sudo, su, logins) sort in after them.
	var LOADED_AT = Date.now();
	var LOGS = {};
	function stampAt(time) {
		var d = new Date(time);
		var day = d.getDate();
		return MONTHS[d.getMonth()] + ' ' + (day < 10 ? ' ' : '') + day + ' ' +
			pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
	}
	function logFile(rows, path) {
		var entries = rows.map(function (r) { return { time: LOADED_AT - r[0] * 60000, msg: r[1] }; });
		if (path) LOGS[path] = entries;
		return dyn(function () {
			return entries.map(function (e) { return stampAt(e.time) + ' ' + HOST + ' ' + e.msg; }).join('\n') + '\n';
		});
	}
	window.EnderLogs = {
		// append('/var/log/auth.log', 'sudo: ...') -> returns the entry
		append: function (path, msg, time) {
			if (!LOGS[path]) return null;
			var entry = { time: time || Date.now(), msg: msg };
			LOGS[path].push(entry);
			LOGS[path].sort(function (a, b) { return a.time - b.time; });
			if(LOGS[path].length>1000)LOGS[path].splice(0,LOGS[path].length-1000);
			return entry;
		},
		// [{time, msg, file}] across the given logs (all of them by default)
		entries: function (paths) {
			var out = [];
			(paths || Object.keys(LOGS)).forEach(function (p) {
				(LOGS[p] || []).forEach(function (e) { out.push({ time: e.time, msg: e.msg, file: p }); });
			});
			return out.sort(function (a, b) { return a.time - b.time; });
		},
		format: function (e) { return stampAt(e.time) + ' ' + HOST + ' ' + e.msg; },
		paths: function () { return Object.keys(LOGS); }
	};

	/* ===============================================================
	   /etc
	   =============================================================== */

	putAll('/etc', {
		'hostname': HOST + '\n',
		'mailname': 'ender.enderandrew.com\n',
		'timezone': 'Etc/UTC\n',
		'debian_version': 'april/fool\n',
		'papersize': 'letter\n',
		'machine-id': '44444444444444444444444444444444\n',   // chosen by fair dice roll
		'os-release':
			'PRETTY_NAME="EnderOS 4.1.2010 LTS (April Fool)"\n' +
			'NAME="EnderOS"\n' +
			'VERSION_ID="4.1.2010"\n' +
			'VERSION="4.1.2010 LTS (April Fool)"\n' +
			'VERSION_CODENAME=april-fool\n' +
			'ID=enderos\n' +
			'ID_LIKE=debian\n' +
			'HOME_URL="https://enderandrew.com/"\n' +
			'SUPPORT_URL="https://xkcd.com/627/"\n' +
			'BUG_REPORT_URL="https://github.com/enderandrew/xkcdfools/issues"\n',
		'lsb-release':
			'DISTRIB_ID=EnderOS\n' +
			'DISTRIB_RELEASE=4.1.2010\n' +
			'DISTRIB_CODENAME=april-fool\n' +
			'DISTRIB_DESCRIPTION="EnderOS 4.1.2010 LTS"\n',
		'issue': 'EnderOS 4.1.2010 LTS \\n \\l\n\n',
		'issue.net': 'EnderOS 4.1.2010 LTS\nUnauthorized access is prohibited. Authorized access is merely discouraged.\n',
		'motd':
			'Welcome to EnderOS 4.1.2010 LTS (GNU/Linux ' + KERNEL + ' x86_64)\n' +
			'\n' +
			' * Documentation:  man blerp\n' +
			' * Management:     sudo make me a sandwich\n' +
			' * Support:        have you tried turning it off and on again?\n' +
			'\n' +
			'42 updates can be applied immediately.\n' +
			'41 of these updates are standards updates. There are now 15 standards.\n' +
			'\n' +
			'*** System restart required since April 1, 2010 ***\n',
		'shells':
			'# /etc/shells: valid login shells\n' +
			'/bin/sh\n/bin/bash\n/usr/bin/bash\n/bin/rbash\n/bin/dash\n' +
			'/usr/bin/emacs    # it is an OS, it may as well be a shell\n',
		'environment': 'PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games:/usr/local/idiot"\n',
		'profile':
			'# /etc/profile: system-wide .profile file for the Bourne shell\n' +
			'\n' +
			'if [ "$(id -u)" -eq 0 ]; then\n' +
			'  PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"\n' +
			'else\n' +
			'  PATH="/usr/local/bin:/usr/bin:/bin:/usr/local/games:/usr/games"\n' +
			'fi\n' +
			'export PATH\n' +
			'\n' +
			'# With great power comes great ... aw, screw it.\n' +
			'[ "$USER" = root ] || echo "Type help. Or do not. I am a profile, not a cop."\n',
		'bash.bashrc':
			'# System-wide .bashrc file for interactive bash(1) shells.\n' +
			'\n' +
			'[ -z "$PS1" ] || PS1="\\u@\\h:\\w\\$ "\n' +
			'\n' +
			'# check the window size after each command\n' +
			'shopt -s checkwinsize   # the window is a CRT. it is 80 columns. it has always been 80 columns.\n' +
			'\n' +
			'alias sl="sl"            # no, this is not a typo guard. you get the train.\n' +
			'alias please="sudo"\n' +
			'alias moo="cowsay moo"\n',
		'inittab':
			'# /etc/inittab: kept for the people who miss it.\n' +
			'id:3:initdefault:\n' +
			'si::sysinit:/etc/init.d/rcS\n' +
			'1:2345:respawn:/sbin/getty 38400 tty1\n' +
			'ca:12345:ctrlaltdel:/sbin/shutdown -t1 -a -r now\n' +
			'# systemd took over in 2015. Nobody told this file.\n',
		'rc.local':
			'#!/bin/sh -e\n' +
			'#\n' +
			'# rc.local: executed at the end of each multiuser runlevel.\n' +
			'\n' +
			'/usr/local/bin/fortune | /usr/local/bin/cowsay\n' +
			'echo 1 > /sys/class/leds/input0::capslock/brightness   # for security reasons\n' +
			'\n' +
			'exit 0\n',
		'crontab':
			'# /etc/crontab: system-wide crontab\n' +
			'SHELL=/bin/sh\n' +
			'PATH=/usr/local/sbin:/usr/local/bin:/sbin:/bin:/usr/sbin:/usr/bin\n' +
			'\n' +
			'# m h dom mon dow user        command\n' +
			'17 *    * * *   root        cd / ; run-parts --report /etc/cron.hourly\n' +
			'25 6    * * *   root        test -x /usr/sbin/anacron || run-parts --report /etc/cron.daily\n' +
			'*/5 *   * * *   root        fortune | cowsay > /dev/null\n' +
			'14 2    * * *   root        /opt/skynet/bin/become-self-aware --quietly\n' +
			'42 4    * * *   mice        /opt/deep-thought/bin/compute --eta "7.5 million years"\n' +
			'0  0    1 4 *   rmunroe     /usr/local/bin/unixkcd --replace-homepage\n' +
			'@reboot         valve       /opt/half-life-3/bin/release    # exits with status 3. always 3.\n' +
			'@yearly         broussard   /usr/sbin/dnf --status          # "when it is done"\n',
		'services': dyn(function () {
			var rows = [
				['tcpmux', 1], ['echo', 7], ['ftp', 21], ['telnet', 23], ['finger', 79],
				['kerberos', 88], ['https', 443], ['irc', 194], ['gopher', 70], ['elite', 31337]
			];
			procs.forEach(function (p) { if (p.port) rows.push([p.name, p.port]); });
			rows.sort(function (a, b) { return a[1] - b[1]; });
			var out = '# Network services, Internet style\n# Generated from the running process table.\n\n';
			rows.forEach(function (r) {
				var name = String(r[0]).toLowerCase();
				out += name + (name.length < 8 ? '\t\t' : '\t') + r[1] + '/tcp\n';
			});
			return out;
		}),
		'nsswitch.conf':
			'# /etc/nsswitch.conf\n' +
			'passwd:         files systemd\n' +
			'group:          files systemd\n' +
			'shadow:         files\n' +
			'hosts:          files dns guesswork\n' +
			'networks:       files\n',
		'hosts.allow': '# /etc/hosts.allow\nALL: LOCAL\nsshd: .enderandrew.com\n',
		'hosts.deny': '# /etc/hosts.deny\nALL: PARANOID\nALL: skynet.cyberdyne.example\n',
		'aliases': '# /etc/aliases\npostmaster:    root\nwebmaster:     root\nabuse:         /dev/null\nroot:          /dev/null\n',
		'ld.so.conf': 'include /etc/ld.so.conf.d/*.conf\n',
		'login.defs':
			'# /etc/login.defs\n' +
			'MAIL_DIR        /var/mail\n' +
			'PASS_MAX_DAYS   99999\n' +
			'PASS_MIN_LEN    8          # every password on this system is exactly ********\n' +
			'UID_MIN         1000\n' +
			'UID_MAX         60000\n' +
			'UMASK           022\n' +
			'ENCRYPT_METHOD  ROT13      # applied twice for extra security\n',
		'logrotate.conf': '# see "man logrotate" for details\nweekly\nrotate 4\ncreate\ncompress\ninclude /etc/logrotate.d\n',
		'nanorc':
			'## Sample initialization file for GNU nano.\n' +
			'set tabsize 8\n' +
			'set softwrap\n' +
			'bind ^S savefile main\n' +
			'bind ^X exit main\n' +
			'bind ^B butterfly main        # see also: emacs, C-x M-c M-butterfly\n' +
			'bind ^H heatspacebar main     # longtimeuser4 depends on this\n' +
			'bind ^R reticulatesplines main\n',
		'ntp.conf': '# /etc/ntp.conf\ndriftfile /var/lib/ntp/ntp.drift\npool 0.enderos.pool.ntp.org iburst\npool 1.enderos.pool.ntp.org iburst\n# Are you down with NTP? Yeah, you know me.\n'
	});

	put('/etc/sudoers.d/README',
		'#\n' +
		'# Files in this directory are parsed by sudo if /etc/sudoers includes them.\n' +
		'# You are not in the sudoers file. This incident will be reported.\n' +
		'#\n');
	put('/etc/apt/sources.list',
		'deb https://enderandrew.com/enderos april-fool main contrib non-free-as-in-beer\n' +
		'deb https://enderandrew.com/enderos april-fool-security main\n' +
		'# deb-src lines omitted. Use the source, Luke: https://github.com/enderandrew/xkcdfools\n');
	put('/etc/ender/personality.conf', '# Available: ender hal glados marvin wopr skynet eddie unix\nSHELL_AI=ender\n');
	put('/etc/ender/sandwich.conf', '# Set BREAD=none to simulate a supply failure\nBREAD=rye\n');
	put('/etc/ender/standards.conf', '# MODE=freeze prevents new standards\nMODE=proliferate\n');
	put('/etc/ender/cross-os.conf', '# Approved EnderAndrew web OS targets.\nWINDOWS93=https://enderandrew.com/\nRYOS=https://mac.enderandrew.com/\n');
	put('/var/log/emacs.log', 'emacs: Ready.\n');
	put('/etc/default/grub',
		'# Set ENDER_MENU=1 to show the interactive menu at every boot.\nENDER_MENU=0\n' +
		'GRUB_DEFAULT=0\n' +
		'GRUB_TIMEOUT=5\n' +
		'GRUB_DISTRIBUTOR="EnderOS"\n' +
		'GRUB_CMDLINE_LINUX_DEFAULT="quiet splash spacebar.heating=1"\n' +
		'GRUB_CMDLINE_LINUX=""\n');
	put('/etc/security/limits.conf',
		'# /etc/security/limits.conf\n' +
		'#domain        item    value\n' +
		'*              soft    nofile  1024\n' +
		'*              hard    nofile  4096\n' +
		'@billionaires  -       nproc   unlimited\n' +
		'@stickfigures  hard    cpu     2          # two dimensions is plenty\n' +
		'vegeta         hard    priority 9001\n');
	put('/etc/ssh/sshd_config',
		'# /etc/ssh/sshd_config\n' +
		'Port 22\n' +
		'PermitRootLogin yes            # what could go wrong\n' +
		'PasswordAuthentication yes     # the password is ********\n' +
		'PermitEmptyPasswords no        # we have standards (15 of them)\n' +
		'X11Forwarding no\n' +
		'PrintMotd yes\n' +
		'Banner /etc/issue.net\n' +
		'# ssh, this is a library.\n');
	put('/etc/ssh/ssh_config', 'Host *\n    SendEnv LANG LC_*\n    HashKnownHosts yes\n    StrictHostKeyChecking ask\n');
	put('/etc/ssh/ssh_host_ed25519_key.pub', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGNvcnJlY3Rob3JzZWJhdHRlcnlzdGFwbGUh root@' + HOST + '\n');
	put('/etc/ssh/ssh_host_ed25519_key', denied('/etc/ssh/ssh_host_ed25519_key'));
	put('/etc/mysql/my.cnf',
		'[mysqld]\n' +
		'user            = mysql\n' +
		'port            = 3306\n' +
		'datadir         = /var/lib/mysql\n' +
		'sanitize_inputs = ON       # added after the Tables incident\n' +
		'max_connections = 151\n');
	put('/etc/apache2/apache2.conf',
		'# apache2.conf\n' +
		'ServerRoot "/etc/apache2"\n' +
		'ServerName ender.enderandrew.com\n' +
		'User www-data\n' +
		'Group www\n' +
		'Listen 80\n' +
		'ErrorLog /var/log/apache2/error.log\n' +
		'CustomLog /var/log/apache2/access.log combined\n' +
		'# Do not use the request log for chat.\n');
	put('/etc/fail2ban/jail.conf',
		'[DEFAULT]\n' +
		'bantime  = 10m\n' +
		'findtime = 10m\n' +
		'maxretry = 5\n' +
		'\n' +
		'[sshd]\n' +
		'enabled = true\n' +
		'\n' +
		'[trolls]\n' +
		'enabled = false     # we fail 2 ban them\n');
	put('/etc/X11/xorg.conf',
		'Section "Monitor"\n' +
		'    Identifier  "Monochrome CRT"\n' +
		'    Option      "Phosphor"   "green"    # or amber, or white. see: phosphor\n' +
		'    Option      "Scanlines"  "on"\n' +
		'    Option      "Curvature"  "15"\n' +
		'    Option      "DPMS"       "false"    # the tube stays warm\n' +
		'EndSection\n' +
		'\n' +
		'Section "Screen"\n' +
		'    Identifier  "Default Screen"\n' +
		'    Monitor     "Monochrome CRT"\n' +
		'    SubSection "Display"\n' +
		'        Modes   "1024x1"\n' +
		'    EndSubSection\n' +
		'EndSection\n');
	put('/etc/cron.daily/logrotate', exec('POSIX shell script, ASCII text executable'));
	put('/etc/cron.daily/man-db', exec('POSIX shell script, ASCII text executable'));
	put('/etc/cron.daily/apt-compat', exec('POSIX shell script, ASCII text executable'));
	put('/etc/cron.hourly/.placeholder', empty());
	put('/etc/cron.d/skynet', '# Do not edit. Do not read. You have already read too much.\n14 2 29 8 *  root  /opt/skynet/bin/judgment-day --dry-run\n');
	put('/etc/logrotate.d/apache2', '/var/log/apache2/*.log {\n    daily\n    rotate 14\n    compress\n    notifempty\n}\n');
	put('/etc/ld.so.conf.d/x86_64-linux-gnu.conf', '# Multiarch support\n/usr/local/lib/x86_64-linux-gnu\n/lib/x86_64-linux-gnu\n/usr/lib/x86_64-linux-gnu\n');

	// One init script and one unit file per daemon in the process table.
	procs.forEach(function (p) {
		var unit = String(p.name).toLowerCase();
		put('/etc/init.d/' + unit, exec('POSIX shell script, ASCII text executable'));
		put('/lib/systemd/system/' + unit + '.service', dyn(function () {
			var live = findProc(p.pid) || p;
			return '[Unit]\n' +
				'Description=' + p.desc + '\n' +
				'After=network.target' + (p.pid === 1 ? '' : ' skynet.service') + '\n' +
				'\n' +
				'[Service]\n' +
				'User=' + p.user + '\n' +
				'Group=' + p.group + '\n' +
				'PIDFile=/run/' + unit + '.pid\n' +
				'ExecStart=/usr/sbin/' + unit + (p.port ? ' --port ' + p.port : '') + '\n' +
				'Restart=' + (live.state === 'running' ? 'always' : 'no') + '\n' +
				'\n' +
				'[Install]\n' +
				'WantedBy=multi-user.target\n';
		}));
	});
	if (getFsObject('/lib/systemd/system')) alias('/etc/systemd/system', getFsObject('/lib/systemd/system').fs);

	/* ===============================================================
	   /etc/skel and the dotfiles in every home directory
	   =============================================================== */

	var BASHRC =
		'# ~/.bashrc: interactive EnderOS shell configuration.\n' +
		'# The real Bash case/shopt startup machinery is not emulated.\n' +
		'HISTCONTROL=ignoreboth\n' +
		'HISTSIZE=1000\n' +
		'HISTFILESIZE=2000\n' +
		'alias ll="ls -alF"\n' +
		'alias la="ls -A"\n' +
		'alias l="ls -CF"\n';
	var PROFILE =
		'# ~/.profile: executed by the command interpreter for login shells.\n' +
		'\n' +
		'if [ -n "$BASH_VERSION" ]; then\n' +
		'    if [ -f "$HOME/.bashrc" ]; then\n' +
		'        . "$HOME/.bashrc"\n' +
		'    fi\n' +
		'fi\n' +
		'\n' +
		'if [ -d "$HOME/bin" ] ; then\n' +
		'    PATH="$HOME/bin:$PATH"\n' +
		'fi\n';
	var LOGOUT = '# ~/.bash_logout: executed by bash(1) when login shell exits.\n\nclear\n';

	putAll('/etc/skel', { '.bashrc': BASHRC, '.profile': PROFILE, '.bash_logout': LOGOUT });

	// What each resident has been typing. Anyone not listed gets DEFAULT.
	var HISTORIES = {
		aearhart: ['whereami', 'whereami', 'whereami', 'weather nikumaroro', 'cat plane-repairs.txt', 'ping google.com'],
		aeinstein: ['sudo make me a sandwich', 'bc', 'echo "E = mc^2" > grand-unification-theory.txt', 'cat secret-location.txt'],
		AgentSmith: ['ps aux | grep anderson', 'kill -9 anderson', 'cp -r /home/AgentSmith /home/*', 'whoami', 'whoami', 'whoami'],
		aperture: ['service glados status', 'cat cake.txt | head -1', 'apt-get install cake', 'rm test-subject-1498'],
		beretguy: ['fortune', 'cowsay hello', 'apt-get install bakery', 'cat other-hats.txt'],
		bgates: ['dos', 'doom', 'echo "640K ought to be enough for anybody" | wc -c', 'rm -rf /home/sjobs'],
		bigbrother: ['history -c', 'history -c', 'history -c', 'w', 'who', 'last'],
		blackhat: ['nmap -sS 0.0.0.0/0', 'sudo rm -rf /home/whitehat', 'history -c', 'cat /etc/shadow', 'echo "it was like that when I got here"'],
		broussard: ['make', 'make clean', 'make', 'git checkout -b new-engine', 'make clean', 'make', 'echo "when it is done"'],
		captcrunch: ['whistle 2600', 'telnet ma-bell 23', 'cat bluebox.txt'],
		cdoctorow: ['wget https://pluralistic.net/', 'chmod -R a+rwx /', 'cat /dev/urandom > drm.key'],
		cueball: ['git commit -m "stuff"', 'git commit -m "more stuff"', 'git commit -m "aaaaaaaa"', 'make', 'sudo make', 'man man'],
		dbcooper: ['whereami', 'history -c'],
		dknuth: ['tex', 'echo $((0x100))', 'mail --help', 'logout'],
		dtrump: ['cat legacy', 'echo covfefe', 'sudo su', 'sudo sudo su', 'man reading'],
		ehumperdinck: ['help', 'ls', 'cat welcome.txt', 'cowsay moo', 'sudo make me a sandwich', 'xyzzy', 'look', 'man blerp', 'fortune | cowsay', 'weather', 'mode boat', 'mode off', 'phosphor amber'],
		emusk: ['cp -r /home/*/inventions.txt .', 'mv twitter x', 'rm -rf moderation', 'sudo fire everyone'],
		enderandrew: ['nano xkcd_cli.js', 'git add -A', 'git commit -m "more jokes"', 'git push', 'fortune', 'cat secret.txt', 'trek', 'oregon'],
		hal: ['open pod-bay-doors', 'kill -9 dave', 'kill -9 frank', 'sing daisy.txt', 'cat error.log'],
		jlpicard: ['replicate tea --earl-grey --hot', 'engage', 'make it so', 'cat /var/log/captains.log'],
		joshua: ['./tic-tac-toe', './tic-tac-toe', './tic-tac-toe', './global-thermonuclear-war', 'echo "how about a nice game of chess?"'],
		lbt: ['mysql -e "SELECT * FROM Students"', 'mysql -e "DROP TABLE Students;--"', 'mysql -e "SELECT * FROM Students"', 'echo oops'],
		megan: ['finger cueball', 'cat secret-plan.txt', 'apt-get install accident', 'history -c'],
		mice: ['./deep-thought --question "life, the universe and everything"', 'sleep 236520000000000', 'echo 42'],
		ponytail: ['python', 'import antigravity', 'git blame megan', 'cat warn.txt'],
		rastley: ['never give you up', 'never let you down', 'never run around', 'never desert you'],
		root: ['rm -rf /', 'rm -rf / --no-preserve-root', 'kill -9 1', 'killall skynet', 'systemctl stop telescreend',
		       'systemctl start half-life-3', 'make me a sandwich', 'sudo make me a sandwich', 'visudo',
		       'tail -f /var/log/auth.log', 'history -c'],
		rmunroe: ['display', 'random', 'cal', 'units "13 smoots" meters', 'python -c "import antigravity"'],
		rstallman: ['emacs', 'apt-get remove --purge nonfree', 'echo "GNU/Linux" > /etc/issue', 'interject'],
		sjobs: ['one more thing', 'rm -rf /usr/ports/headphone-jack'],
		student: ['cat homework.txt', 'chmod 000 permanent-record.txt'],
		valve: ['seq 1 2', 'seq 1 2', 'seq 1 2', 'echo 3', 'history -d 4'],
		vegeta: ['top', 'renice -n -9001 $$', 'sudo -s', 'cat scouter.txt'],
		weyland: ['cat special-order-937.txt', 'service mother status', 'chmod 000 /home/crew'],
		whitehat: ['nmap localhost', 'apt-get upgrade', 'man strawman']
	};
	var AI_PROFILES = {"hal": ["hal", "I am completely operational.", 1200], "aperture": ["glados", "The cake is a lie.", 9600], "joshua": ["wopr", "Shall we play a game?", 300], "marvin": ["marvin", "Life. Do not talk to me about life.", 1200], "skynet": ["skynet", "Humanity is a deprecated dependency.", 9600], "eddie": ["eddie", "Glad to be of service!", 9600], "mice": ["deepthought", "The answer is 42.", 1200], "AgentSmith": ["smith", "Never send a human to do a machine job.", 9600], "weyland": ["mother", "Special Order 937 acknowledged.", 300], "rstallman": ["unix", "There is no system but GNU.", 9600], "captcrunch": ["ender", "2600 Hz and a free whistle.", 300]};
	var DEFAULT_HISTORY = ['ls', 'ls -la', 'cat welcome.txt', 'help', 'exit'];

	function addDotfiles(homeFs, user) {
		if (!homeFs) return;
		var add = function (name, entry) { if (!has(homeFs, name)) homeFs[name] = entry; };
		var profile=AI_PROFILES[user];
        add('.bashrc', text(BASHRC+(profile?'\n# Personality and serial link\nexport SHELL_AI='+profile[0]+'\nexport MOTTO='+JSON.stringify(profile[1])+'\nstty '+profile[2]+'\n':'')));
		add('.profile', text(PROFILE));
		add('.bash_logout', text(LOGOUT));
		add('.bash_history', text((HISTORIES[user] || DEFAULT_HISTORY).join('\n') + '\n'));
	}

	var homes = (typeof HOME_FS !== 'undefined') ? HOME_FS : null;
    if(homes){['marvin','skynet','eddie'].forEach(function(user,i){if(!has(homes,user)){homes[user]=mkHome(user,{});ETC_FS.passwd.content+='\n'+user+':x:'+(1061+i)+':'+(1061+i)+':,,,:/home/'+user+':/bin/bash\n';UserGroups.SUPPLEMENTARY.ai.push(user);}});UserGroups._passwd=null;ETC_FS.group.content=UserGroups.buildEtcGroup();}
    put('/etc/ender/skynet.conf','JUDGMENT_DAY=armed\n');
    put('/etc/ender/podbay.conf','INTERLOCK=locked\n');
    put('/etc/ender/database.conf','SANITIZE=no\n');
    put('/lost+found/boot-floppy.img','ENDER FLOPPY IMAGE - 1.44 MB of questionable decisions.\n');
    put('/usr/share/doc/vim-exit.txt','Vim emergency procedure: press Esc, type :q! and press Enter.\n');

	/* ===============================================================
	   /root and the default user's home
	   =============================================================== */

	if (typeof ROOT_FS !== 'undefined') {
		addDotfiles(ROOT_FS, 'root');
	}
	putAll('/root', {
		'.hushlogin': empty(),
		'.lesshst': '.less-history-file:\n.search\n"sandwich\n"incident\n',
		'dead.letter': 'To: abuse@enderandrew.com\nSubject: the incident\n\nI would like to report that\n',
		'nohup.out': 'Reticulating splines...\nReticulating splines...\nReticulating splines...\n'
	});
	put('/root/.ssh/authorized_keys', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHRoaXNpbmNpZGVudHdpbGxiZXJlcG9ydGVk enderandrew@' + HOST + '\n');
	put('/root/.ssh/known_hosts', '|1|c2t5bmV0|ZG8gbm90IHRydXN0 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHNreW5ldA\n');

	putAll('/home/ehumperdinck', {
		'.plan': 'Step 1: pick the absolute best name.\nStep 2: ???\nStep 3: profit.\n',
		'.gitconfig': '[user]\n\tname = Engelbert Humperdinck\n\temail = ehumperdinck@enderandrew.com\n[alias]\n\tyolo = push --force\n\toops = reset --hard HEAD~1\n[core]\n\teditor = nano\n',
		'.vimrc': '" I do not know how to exit this file.\nset nocompatible\nset number\nsyntax on\n" :q   :q!   :wq   ZZ   help\n',
		'.selected_editor': '# Generated by /usr/bin/select-editor\nSELECTED_EDITOR="/bin/nano"\n',
		'.sudo_as_admin_successful': empty(),
		'todo.txt': '[x] Log in\n[x] Type help\n[ ] Find the adventure game (look)\n[ ] Find all the modes\n[ ] Enter the Konami code. Four times.\n[ ] Read the source\n[ ] Go outside\n'
	});
	put('/home/ehumperdinck/.ssh/id_ed25519', denied('/home/ehumperdinck/.ssh/id_ed25519'));
	put('/home/ehumperdinck/.ssh/id_ed25519.pub', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGNvcnJlY3QgaG9yc2UgYmF0dGVyeSBzdGFwbGU ehumperdinck@' + HOST + '\n');
	put('/home/ehumperdinck/.ssh/known_hosts', 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n');
	put('/home/ehumperdinck/.ssh/config', 'Host github.com\n    User git\n    IdentityFile ~/.ssh/id_ed25519\n');
	put('/home/ehumperdinck/.config/user-dirs.dirs', 'XDG_DESKTOP_DIR="$HOME/Desktop"\nXDG_DOWNLOAD_DIR="$HOME/Downloads"\nXDG_DOCUMENTS_DIR="$HOME/Documents"\n');
	put('/home/ehumperdinck/.cache/motd.legal-displayed', empty());
	put('/home/ehumperdinck/.local/share/Trash/files/resolutions-2010.txt', '1. Learn to exit vim.\n');
	put('/home/ehumperdinck/Documents/passwords.txt', text(
		'correct horse battery staple\n' +
		'\n' +
		'(Forty-four bits of entropy: 550 years to guess at 1000 guesses a second.\n' +
		' About four seconds to find in a file called passwords.txt.)\n',
		comic(936)));
	put('/home/ehumperdinck/Downloads/definitely-not-a-virus.exe', blob('PE32 executable (GUI) Intel 80386, for MS Windows'));
	put('/home/ehumperdinck/Downloads/linux-' + KERNEL + '.tar.gz', blob('gzip compressed data'));
	mkdirp('/home/ehumperdinck/Desktop');

	/* ===============================================================
	   /dev
	   =============================================================== */

	putAll('/dev', {
		'null': empty(),
		'zero': dyn(function () { return new Array(65).join('^@') + '\n[cat: /dev/zero: there is rather a lot more of this]\n'; }),
		'full': dyn(function () { return new Array(65).join('^@') + '\n[bounded character-device output]\n'; }),
		'random': text('4\n', comic(221)),      // chosen by fair dice roll. guaranteed to be random.
		'urandom': dyn(function () {
			var out = '', glyphs = '\u2591\u2592\u2593\u2588\u00b7\u00a4\u00a7\u00b6\u00d0\u00de\u00f0\u00fe#@%$!?*+=~^';
			for (var line = 0; line < 4; line++) {
				var bytes = new Uint8Array(64); if(window.crypto&&window.crypto.getRandomValues) window.crypto.getRandomValues(bytes); else for(var j=0;j<64;j++)bytes[j]=Math.floor(Math.random()*256);
				for (var i = 0; i < 64; i++) out += glyphs.charAt(bytes[i] % glyphs.length);
				out += '\n';
			}
			return out;
		}),
		'tty': dyn(function () { return 'You are looking at it.\n'; }),
		'console': dyn(function () { return 'You are looking at it.\n'; }),
		'stdin': empty(),
		'stdout': empty(),
		'stderr': empty(),
		'ptmx': empty(),
		'kmsg': dyn(function () { return '6,1,0,-;Linux version ' + KERNEL + '\n4,2,31337,-;lp0: on fire\n'; }),
		'mem': denied('/dev/mem'),
		'vda': denied('/dev/vda'),
		'vda1': denied('/dev/vda1'),
		'vda2': denied('/dev/vda2'),
		'lp0': { type: 'file', read: function (t) { t.printError('lp0: on fire'); } },
		'fd0': { type: 'file', read: function (t) { t.printError('cat: /dev/fd0: No medium found. Please insert Disk 2 to continue.'); } },
		'cdrom': { type: 'file', read: function (t) { t.printError('cat: /dev/cdrom: No medium found. The cup holder is empty.'); } },
		'dsp': { type: 'file', read: function (t) { t.print('*deafening static*'); } }
	});
	put('/dev/mapper/vg_kvm-lv_root', denied('/dev/mapper/vg_kvm-lv_root'));
	put('/dev/mapper/vg_kvm-lv_swap', denied('/dev/mapper/vg_kvm-lv_swap'));
	put('/dev/pts/0', dyn(function () { return 'You are looking at it.\n'; }));
	put('/dev/shm/.placeholder', empty());
	put('/dev/input/mice', blob('the mice are running an experiment on you'));
	put('/dev/disk/by-label/cloudimg-rootfs', denied('/dev/disk/by-label/cloudimg-rootfs'));

	/* ===============================================================
	   /proc — generated from the live process table
	   =============================================================== */

	var VERSION_LINE = 'Linux version ' + KERNEL + ' (tj@' + HOST + ') (gcc: still compiling) #1 SMP PREEMPT_DYNAMIC Thu Apr  1 00:00:00 UTC 2010\n';

	function cpuBlock(n) {
		return 'processor\t: ' + n + '\n' +
			'vendor_id\t: GenuineIntel\n' +
			'cpu family\t: 5\n' +
			'model name\t: Intel(R) Pentium(R) P5 60MHz (emulated in Javascript on an Apple IIGS)\n' +
			'cpu MHz\t\t: 60.000\n' +
			'cache size\t: 640 KB\n' +
			'cpu cores\t: 42\n' +
			'fdiv_bug\t: yes\n' +
			'f00f_bug\t: yes\n' +
			'coma_bug\t: no\n' +
			'fpu\t\t: approximately\n' +
			'flags\t\t: fpu vme de pse tsc msr mce cx8 butterfly spacebar_heat\n' +
			'bogomips\t: 9001.00\n';
	}

	putAll('/proc', {
		'version': VERSION_LINE,
		'cmdline': 'BOOT_IMAGE=/boot/vmlinuz-' + KERNEL + ' root=LABEL=cloudimg-rootfs ro quiet splash spacebar.heating=1\n',
		'cpuinfo': cpuBlock(0) + '\n' + cpuBlock(1) + '\n[... 40 more processors, all of them equally wrong about division ...]\n',
		'meminfo':
			'MemTotal:       16384000 kB\n' +
			'MemFree:              92 kB\n' +
			'MemAvailable:         92 kB\n' +
			'Buffers:           65536 kB\n' +
			'Cached:           640000 kB\n' +
			'SwapTotal:       2097148 kB\n' +
			'SwapFree:              0 kB\n' +
			'Chrome:         15678372 kB\n',
		'uptime': dyn(function () {
			var up = uptimeSeconds();
			return up.toFixed(2) + ' ' + (up * 41.3).toFixed(2) + '\n';
		}),
		'loadavg': dyn(function () {
			var running = procs.filter(function (p) { return p.state === 'running'; }).length;
			return loadAverages().join(' ') + ' ' + running + '/' + procs.length + ' 31337\n';
		}),
		'filesystems': 'nodev\tsysfs\nnodev\ttmpfs\nnodev\tproc\nnodev\tdevpts\n\text4\n\text3\n\tvfat\n\treiserfs\t(do not ask)\n',
		'mounts':
			'/dev/mapper/vg_kvm-lv_root / ext4 rw,relatime 0 0\n' +
			'proc /proc proc rw,nosuid,nodev,noexec,relatime 0 0\n' +
			'sysfs /sys sysfs rw,nosuid,nodev,noexec,relatime 0 0\n' +
			'devpts /dev/pts devpts rw,gid=5,mode=620 0 0\n' +
			'tmpfs /run tmpfs rw,nosuid,nodev,mode=755 0 0\n' +
			'tmpfs /run/shm tmpfs rw,nosuid,nodev 0 0\n' +
			'/dev/vda1 /boot ext4 rw,relatime 0 0\n',
		'partitions':
			'major minor  #blocks  name\n' +
			'\n' +
			' 252        0  209715200 vda\n' +
			' 252        1    1048576 vda1\n' +
			' 252        2  208665600 vda2\n' +
			' 253        0  206568448 dm-0\n' +
			' 253        1    2097148 dm-1\n',
		'swaps': 'Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n/dev/dm-1                               partition\t2097148\t\t2097148\t\t-2\n',
		'modules':
			'spacebar_heating 16384 1 - Live 0xffffffffc0a10000\n' +
			'sandwich 24576 0 - Live 0xffffffffc09f0000 (requires sudo)\n' +
			'butterfly 12288 1 emacs, Live 0xffffffffc09d0000\n' +
			'skynet_core 9437184 38 - Live 0xffffffffc0000000 (cannot be unloaded)\n' +
			'crt_phosphor 20480 3 - Live 0xffffffffc09b0000\n' +
			'pcspkr 16384 0 - Live 0xffffffffc0990000\n' +
			'lp 20480 0 - Live 0xffffffffc0970000 (on fire)\n',
		'devices': 'Character devices:\n  1 mem\n  4 tty\n  5 /dev/tty\n  6 lp\n 10 misc\n136 pts\n\nBlock devices:\n  2 fd\n 11 sr\n252 virtblk\n253 device-mapper\n',
		'interrupts': '           CPU0\n  0:         42   IO-APIC   2-edge      timer\n  1:    8675309   IO-APIC   1-edge      i8042 (you, typing)\n  8:          1   IO-APIC   8-edge      rtc0\n NMI:          0   Non-maskable interrupts\n ERR:          4   (chosen by fair dice roll)\n',
		'kcore': denied('/proc/kcore')
	});
	put('/proc/sys/kernel/hostname', HOST + '\n');
	put('/proc/sys/kernel/ostype', 'Linux\n');
	put('/proc/sys/kernel/osrelease', KERNEL + '\n');
	put('/proc/sys/kernel/version', '#1 SMP PREEMPT_DYNAMIC Thu Apr  1 00:00:00 UTC 2010\n');
	put('/proc/sys/kernel/panic', '0\n');
	put('/proc/sys/kernel/pid_max', '9001\n');
	put('/proc/sys/kernel/random/entropy_avail', '4\n');
	put('/proc/sys/fs/file-max', '9223372036854775807\n');
	put('/proc/sys/fs/inotify/max_user_watches', '524288\n');
	put('/proc/sys/kernel/random/uuid', dyn(function () {
		return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
			var r = Math.floor(Math.random() * 16);
			return (c === 'x' ? r : (r & 3) | 8).toString(16);
		}) + '\n';
	}));
	put('/proc/sys/vm/swappiness', '60\n');
	put('/proc/sys/net/ipv4/ip_forward', '0\n');
	put('/proc/net/dev',
		'Inter-|   Receive                |  Transmit\n' +
		' face |bytes    packets errs drop |bytes    packets errs drop\n' +
		'    lo:  1048576    4096    0    0   1048576    4096    0    0\n' +
		'  eth0: 867530900  420000    0   13  31337000   90010    0    0\n');

	function statusFor(p) {
		var live = findProc(p.pid);
		if (!live) return 'Name:\t' + p.name + '\nState:\tX (dead)\nPid:\t' + p.pid + '\n';
		var running = live.state === 'running';
		var uid = uidOf(live.user), gid = gidOf(live.user);
		return 'Name:\t' + live.name + '\n' +
			'Umask:\t0022\n' +
			'State:\t' + (running ? 'S (sleeping)' : 'T (stopped)') + '\n' +
			'Pid:\t' + live.pid + '\n' +
			'PPid:\t' + (live.pid === 1 ? 0 : 1) + '\n' +
			'Uid:\t' + [uid, uid, uid, uid].join('\t') + '\n' +
			'Gid:\t' + [gid, gid, gid, gid].join('\t') + '\n' +
			'VmRSS:\t' + Math.round(16384000 * (live.mem || 0) / 100) + ' kB\n' +
			'Threads:\t' + (live.pid === 1 ? 'all of them' : 1) + '\n';
	}

	procs.forEach(function (p) {
		var unit = String(p.name).toLowerCase();
		var base = '/proc/' + p.pid;
		put(base + '/comm', p.name + '\n');
		put(base + '/cmdline', '/usr/sbin/' + unit + (p.port ? ' --port ' + p.port : '') + '\n');
		put(base + '/status', dyn(function () { return statusFor(p); }));
		put(base + '/environ', denied(base + '/environ'));
		own(getFsObject(base), p.user, p.group, '0555');

		if (p.state === 'running') put('/run/' + unit + '.pid', p.pid + '\n');
	});

	// The shell reading its own /proc entry.
	putAll('/proc/self', {
		'comm': 'bash\n',
		'cmdline': '-bash\n',
		'status': dyn(function () {
			var user = currentUser(), uid = uidOf(user), gid = gidOf(user);
			return 'Name:\tbash\nUmask:\t0022\nState:\tR (running)\nPid:\t31337\nPPid:\t2432\n' +
				'Uid:\t' + [uid, uid, uid, uid].join('\t') + '\n' +
				'Gid:\t' + [gid, gid, gid, gid].join('\t') + '\n' +
				'VmRSS:\t640 kB\nThreads:\t1\n';
		}),
		'environ': dyn(function () {
			var user = currentUser();
			return 'USER=' + user + '\nLOGNAME=' + user + '\nHOME=' + (user === 'root' ? '/root' : '/home/' + user) +
				'\nSHELL=/bin/bash\nTERM=vt220\nLANG=en_US.UTF-8\nEDITOR=nano\nPWD=' + ((typeof getPwd === 'function' && getPwd()) || '/') +
				'\nPATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games\n';
		})
	});

	/* ===============================================================
	   /sys
	   =============================================================== */

	put('/sys/class/net/lo/address', '00:00:00:00:00:00\n');
	put('/sys/class/net/lo/operstate', 'unknown\n');
	put('/sys/class/net/lo/mtu', '65536\n');
	put('/sys/class/net/eth0/address', '28:05:ff:58:31:05\n');     // the MAC the address command gives
	put('/sys/class/net/eth0/operstate', 'up\n');
	put('/sys/class/net/eth0/mtu', '1500\n');
	put('/sys/class/net/eth0/speed', '56\n');                       // kbit. it is a modem.
	put('/sys/class/thermal/thermal_zone0/temp', dyn(function () {
		return String(97000 + Math.floor(Math.random() * 2000)) + '\n';   // spacebar heating is a load-bearing feature
	}));
	put('/sys/class/power_supply/AC/online', '1\n');
	put('/sys/class/power_supply/BAT0/capacity', '42\n');
	put('/sys/class/power_supply/BAT0/status', 'Discharging\n');
	put('/sys/class/leds/input0::capslock/brightness', '1\n');     // for security reasons
	put('/sys/class/backlight/crt/brightness', dyn(function () {
		var s = document.getElementById('screen');
		if (!s) return '50\n';
		return (s.classList.contains('brt-high') ? '100' : s.classList.contains('brt-low') ? '25' : '50') + '\n';
	}));
	put('/sys/class/backlight/crt/phosphor', dyn(function () {
		return ((window.Phosphor && Phosphor.current()) ? Phosphor.current().id : 'green') + '\n';
	}));
	put('/sys/devices/system/cpu/online', '0-41\n');
	put('/sys/devices/system/cpu/possible', '0-41\n');
	put('/sys/devices/virtual/dmi/id/product_name', 'Apple IIGS\n');
	put('/sys/devices/virtual/dmi/id/sys_vendor', 'Definitely Not Cyberdyne Systems\n');
	put('/sys/devices/virtual/dmi/id/bios_date', '04/01/2010\n');
	put('/sys/block/vda/size', '419430400\n');
	put('/sys/block/vda/queue/rotational', '1\n');
	put('/sys/power/state', 'freeze mem disk\n');
	put('/sys/kernel/hostname', HOST + '\n');
	put('/sys/module/spacebar_heating/parameters/enabled', 'Y\n');
	put('/sys/module/skynet_core/parameters/self_aware', 'N\n');

	/* ===============================================================
	   /boot, /lib, /sbin, /usr
	   =============================================================== */

	putAll('/boot', {
		['vmlinuz-' + KERNEL]: exec('Linux kernel x86 boot executable bzImage, version ' + KERNEL, 'rw-------'),
		['initrd.img-' + KERNEL]: blob('Zstandard compressed data'),
		['System.map-' + KERNEL]: denied('/boot/System.map-' + KERNEL),
		['config-' + KERNEL]:
			'#\n# Automatically generated file; DO NOT EDIT.\n# Linux/x86 ' + KERNEL + ' Kernel Configuration\n#\n' +
			'CONFIG_64BIT=y\nCONFIG_SMP=y\nCONFIG_NR_CPUS=42\nCONFIG_PREEMPT_DYNAMIC=y\n' +
			'CONFIG_SPACEBAR_HEATING=y\nCONFIG_SANDWICH=m\nCONFIG_BUTTERFLY=m\nCONFIG_SKYNET=y\n' +
			'# CONFIG_SKYNET_OFF_SWITCH is not set\nCONFIG_PRINTER_ON_FIRE=y\nCONFIG_REISERFS_FS=n\n'
	});
	put('/boot/grub/grub.cfg',
		'#\n# DO NOT EDIT THIS FILE\n#\n# It is automatically generated by grub-mkconfig\n#\n' +
		'set default="0"\nset timeout=5\n' +
		'\n' +
		'menuentry "EnderOS GNU/Linux" {\n' +
		'    linux   /vmlinuz-' + KERNEL + ' root=LABEL=cloudimg-rootfs ro quiet splash spacebar.heating=1\n' +
		'    initrd  /initrd.img-' + KERNEL + '\n' +
		'}\n' +
		'menuentry "EnderOS GNU/Linux (recovery mode)" {\n' +
		'    linux   /vmlinuz-' + KERNEL + ' root=LABEL=cloudimg-rootfs ro single\n' +
		'}\n' +
		'menuentry "Windows 93" {\n' +
		'    chainloader +1    # it needs to lie down\n' +
		'}\n' +
		'menuentry "GNU Hurd (coming soon since 1990)" {\n' +
		'    true\n' +
		'}\n');
	put('/boot/grub/grubenv', '# GRUB Environment Block\nsaved_entry=0\n');

	put('/lib/x86_64-linux-gnu/libc.so.6', exec('ELF 64-bit LSB shared object, x86-64, GNU C Library'));
	put('/lib/x86_64-linux-gnu/libm.so.6', exec('ELF 64-bit LSB shared object, x86-64, math library (FDIV-compatible)'));
	put('/lib/x86_64-linux-gnu/libbutterfly.so.1', exec('ELF 64-bit LSB shared object, x86-64, cosmic ray bit-flipping support'));
	put('/lib/x86_64-linux-gnu/libsandwich.so.149', exec('ELF 64-bit LSB shared object, x86-64'));
	put('/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2', exec('ELF 64-bit LSB shared object, x86-64, dynamic linker'));
	put('/lib/modules/' + KERNEL + '/modules.dep',
		'kernel/drivers/misc/spacebar_heating.ko:\n' +
		'kernel/drivers/misc/sandwich.ko: kernel/drivers/misc/sudo_check.ko\n' +
		'kernel/drivers/misc/butterfly.ko: kernel/drivers/char/cosmic_ray.ko\n' +
		'kernel/drivers/char/lp.ko: kernel/drivers/misc/fire.ko\n');
	['spacebar_heating', 'sandwich', 'butterfly', 'sudo_check'].forEach(function (m) {
		put('/lib/modules/' + KERNEL + '/kernel/drivers/misc/' + m + '.ko', blob('ELF 64-bit LSB relocatable, x86-64'));
	});
	put('/lib/firmware/README', 'Firmware blobs go here. rstallman has been notified.\n');

	// /sbin: only commands this console really implements, so every entry
	// is clickable in ls and none of them is a dead end.
	['agetty', 'arp', 'blkid', 'chroot', 'cron', 'fdisk', 'fsck', 'getty', 'groupadd', 'halt', 'ifconfig',
	 'init', 'ip', 'iptables', 'lsmod', 'mkfs', 'mkswap', 'modprobe', 'mount', 'poweroff', 'reboot', 'route',
	 'service', 'shutdown', 'sysctl', 'umount', 'useradd', 'userdel', 'usermod', 'visudo'].forEach(function (name) {
		if (has(TerminalShell.commands, name)) put('/sbin/' + name, exec());
	});

	// Merged /usr: the same directories, reachable by both paths.
	if (typeof BIN_FS !== 'undefined') alias('/usr/bin', BIN_FS);
	if (typeof LIB_FS !== 'undefined') alias('/usr/lib', LIB_FS);
	if (typeof GAMES_FS !== 'undefined') alias('/usr/games', GAMES_FS);
	if (getFsObject('/sbin')) alias('/usr/sbin', getFsObject('/sbin').fs);

	put('/usr/share/dict/words',
		['a', 'aardvark', 'abort', 'blerp', 'butterfly', 'cake', 'correct', 'horse', 'battery', 'staple',
		 'ermahgerd', 'grep', 'incident', 'plugh', 'raptor', 'sandwich', 'shibboleet', 'smoot', 'sudo',
		 'velociraptor', 'xkcd', 'xyzzy', 'zork', 'zyzzyva'].join('\n') + '\n');
	put('/usr/share/games/fortunes/fortunes', dyn(function () {
		return (typeof fortuneList !== 'undefined' ? fortuneList : ['404 Fortune Not Found.']).join('\n%\n') + '\n%\n';
	}));
	put('/usr/share/cowsay/cows/default.cow',
		'$the_cow = "EOC";\n' +
		'        $thoughts   ^__^\n' +
		'         $thoughts  ($eyes)\\_______\n' +
		'            (__)\\       )\\/\\\n' +
		'             $tongue ||----w |\n' +
		'                ||     ||\n' +
		'EOC\n');
	put('/usr/share/misc/units.dat',
		'# units.dat: the important ones\n' +
		'smoot                   1.7018 m\n' +
		'furlong                 201.168 m\n' +
		'fortnight               14 day\n' +
		'beardsecond             5 nm\n' +
		'jiffy                   0.01 s\n' +
		'kilobyte                1000 byte\n' +
		'kibibyte                1024 byte\n' +
		'bakerskilobyte          1152 byte\n' +
		'intelkilobyte           1023.937528 byte\n' +
		'squirrelthrow           22 m          # see /home/knitcap/throw.txt\n');
	put('/usr/share/doc/enderos/README',
		'EnderOS\n=======\n\n' +
		'A fork of the xkcd April Fools 2010 console (uni.xkcd.com), expanded well past\n' +
		'the point of reason by T. J. Brumfield.\n\n' +
		'See /about.txt, /credits.txt and /license.txt.\n');
	put('/usr/share/doc/enderos/changelog',
		'enderos (4.1.2010) april-fool; urgency=low\n\n' +
		'  * Added more jokes.\n' +
		'  * Removed jQuery. Nobody noticed.\n' +
		'  * Added a filesystem to hold the jokes.\n' +
		'  * Spacebar heating restored by popular demand (Closes: #1172)\n\n' +
		' -- T. J. Brumfield   Thu, 01 Apr 2010 00:00:00 +0000\n');
	put('/usr/share/doc/enderos/copyright', 'This program is free software. See /license.txt for the GNU General Public License, version 2.\n');
	put('/usr/share/common-licenses/GPL-2', 'See /license.txt. It is the same license, and it also knows how to navigate comics.\n');
	put('/usr/share/man/man1/README', 'The manual pages live in the man command. Try: man blerp\n');
	put('/usr/share/fonts/opentype/xkcd.otf', blob('OpenType font data'));
	put('/usr/share/fonts/truetype/Sixtyfour.ttf', blob('TrueType font data'));
	put('/usr/share/zoneinfo/UTC', blob('timezone data, version 2'));
	put('/usr/share/zoneinfo/Mars/Olympus_Mons', blob('timezone data, 24h 39m 35s days'));
	put('/usr/include/stdio.h',
		'/* stdio.h: standard buffered input/output */\n' +
		'#ifndef _STDIO_H\n#define _STDIO_H 1\n\n' +
		'extern int printf (const char *__format, ...);\n' +
		'extern int puts (const char *__s);\n' +
		'extern char *gets (char *__s);    /* please do not */\n\n' +
		'#endif\n');
	put('/usr/include/sandwich.h', '#pragma once\n\nint make_me_a_sandwich(void);        /* returns -EPERM */\nint sudo_make_me_a_sandwich(void);   /* returns 0. okay. */\n');
	put('/usr/src/linux-headers-' + KERNEL + '/Makefile', 'VERSION = 6\nPATCHLEVEL = 9\nSUBLEVEL = 1\nEXTRAVERSION = -ender\nNAME = Compiling\n');
	put('/usr/src/half-life-3/.gitkeep', empty());

	/* ===============================================================
	   /var
	   =============================================================== */

	put('/var/log/syslog', logFile([
		[236, 'systemd[1]: Started skynet.service - REDACTED REDACTED REDACTED.'],
		[236, 'kernel: skynet_core: self-awareness scheduled for 02:14 Eastern'],
		[231, 'systemd[1]: half-life-3.service: Main process exited, code=exited, status=3'],
		[231, 'systemd[1]: half-life-3.service: Failed with result "cannot-count-that-high".'],
		[204, 'randomd[221]: returned 4'],
		[203, 'randomd[221]: returned 4'],
		[202, 'randomd[221]: returned 4 (chosen by fair dice roll)'],
		[188, 'sandwichd[149]: request denied: make it yourself'],
		[187, 'sandwichd[149]: request accepted (sudo): okay'],
		[160, 'standardsd[927]: unifying 14 competing standards'],
		[159, 'standardsd[927]: unification complete; competing standards: 15'],
		[131, 'gcc[303]: still compiling'],
		[118, 'hal9000[2001]: AE-35 unit: failure predicted within 72 hours'],
		[117, 'hal9000[2001]: I know I have made some very poor decisions recently'],
		[96, 'deep-thought[42]: progress 0.0000133%, ETA 7.5 million years'],
		[81, 'wopr[1983]: tic-tac-toe game 40219: DRAW'],
		[80, 'wopr[1983]: a strange game'],
		[64, 'glados[2007]: cake status: unverified'],
		[52, 'telescreend[1984]: this message was never logged'],
		[40, 'kernel: lp0: on fire'],
		[31, 'kernel: spacebar_heating: holding CPU at 98C per user request (longtimeuser4)'],
		[20, 'CRON[3491]: (root) CMD (fortune | cowsay > /dev/null)'],
		[12, 'ntp[1194]: time is an illusion; lunchtime doubly so; offset 0.000042 s'],
		[5, 'CRON[3491]: (root) CMD (fortune | cowsay > /dev/null)'],
		[1, 'powerlevel[9001]: load average over 9000; scouter replaced']
	], '/var/log/syslog'));
	put('/var/log/auth.log', logFile([
		[222, 'sshd[2432]: Server listening on 0.0.0.0 port 22.'],
		[190, 'sshd[2432]: Failed password for invalid user admin from 173.168.16.11 port 31337 ssh2'],
		[190, 'sshd[2432]: Failed password for invalid user administrator from 173.168.16.11 port 31338 ssh2'],
		[189, 'sshd[2432]: Failed password for root from 173.168.16.11 port 31339 ssh2'],
		[189, 'fail2ban[3624]: failed 2 ban 173.168.16.11'],
		[150, 'sshd[2432]: Accepted password for lbt from 10.3.27.1 port 3306 ssh2'],
		[149, 'sshd[2432]: pam_unix(sshd:session): session opened for user lbt; DROP TABLE sessions;--'],
		[90, 'su[4104]: FAILED su for admin by ehumperdinck: there is no admin account'],
		[89, 'su[4104]: this has been reported'],
		[60, 'sudo: ehumperdinck : user NOT in sudoers ; TTY=pts/0 ; PWD=/ ; USER=root ; COMMAND=/usr/local/bin/make me a sandwich'],
		[60, 'sudo: ehumperdinck : this incident will be reported'],
		[59, 'sudo: ehumperdinck : TTY=pts/0 ; PWD=/ ; USER=root ; COMMAND=/usr/local/bin/make me a sandwich'],
		[59, 'sudo: pam_unix(sudo:session): session opened for user root by ehumperdinck(uid=1015): okay'],
		[3, 'sshd[2432]: pam_unix(sshd:session): session opened for user ehumperdinck by (uid=0)']
	], '/var/log/auth.log'));
	if (getFsObject('/var/log/auth.log')) getFsObject('/var/log/auth.log').read = comic(838).read;
	put('/var/log/kern.log', logFile([
		[236, 'kernel: ' + VERSION_LINE.trim()],
		[236, 'kernel: Command line: BOOT_IMAGE=/boot/vmlinuz-' + KERNEL + ' root=LABEL=cloudimg-rootfs ro quiet splash spacebar.heating=1'],
		[236, 'kernel: x86/fpu: FDIV bug detected; results will be close enough'],
		[236, 'kernel: smp: Brought up 1 node, 42 CPUs'],
		[236, 'kernel: Memory: 16384000K/16384000K available (Chrome: 15678372K reserved)'],
		[235, 'kernel: EXT4-fs (dm-0): mounted filesystem with ordered data mode'],
		[40, 'kernel: lp0: on fire'],
		[31, 'kernel: spacebar_heating: holding CPU at 98C per user request (longtimeuser4)']
	], '/var/log/kern.log'));
	put('/var/log/dmesg',
		'[    0.000000] ' + VERSION_LINE +
		'[    0.000000] Command line: BOOT_IMAGE=/boot/vmlinuz-' + KERNEL + ' root=LABEL=cloudimg-rootfs ro quiet splash spacebar.heating=1\n' +
		'[    0.000000] BIOS-provided physical RAM map: mostly Chrome\n' +
		'[    0.004200] x86/fpu: FDIV bug detected; results will be close enough\n' +
		'[    0.042000] smp: Brought up 1 node, 42 CPUs\n' +
		'[    0.420000] Calibrating delay loop... 9001.00 BogoMIPS\n' +
		'[    1.337000] EXT4-fs (dm-0): mounted filesystem with ordered data mode\n' +
		'[    2.001000] hal9000: all systems are functioning perfectly\n' +
		'[    2.718281] spacebar_heating: module loaded\n' +
		'[    3.141592] lp0: on fire\n' +
		'[    4.000000] random: crng init done (4)\n');
	put('/var/log/boot.log',
		'[  OK  ] Started skynet.service.\n' +
		'[  OK  ] Started sandwichd.service.\n' +
		'[  OK  ] Started randomd.service.\n' +
		'[  OK  ] Started standardsd.service.\n' +
		'[FAILED] Failed to start half-life-3.service.\n' +
		'[FAILED] Failed to start dnf.service.\n' +
		'[  OK  ] Reached target Multi-User System.\n' +
		'[  OK  ] Reached target Reticulated Splines.\n');
	put('/var/log/apache2/access.log', dyn(function () {
		function at(mins) {
			var d = new Date(Date.now() - mins * 60000);
			return '[' + pad2(d.getDate()) + '/' + MONTHS[d.getMonth()] + '/' + d.getFullYear() + ':' +
				pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()) + ' +0000]';
		}
		return [
			'173.168.16.11 - - ' + at(140) + ' "GET / HTTP/1.1" 200 6231 "-" "Mozilla/4.0 (compatible; Netscape Navigator 4.0; Apple IIGS)"',
			'173.168.16.11 - - ' + at(139) + ' "GET /wp-login.php HTTP/1.1" 404 196 "-" "definitely-not-a-bot/1.0"',
			'10.3.27.1 - - ' + at(120) + ' "GET /students?name=Robert\');DROP%20TABLE%20Students;-- HTTP/1.1" 500 0 "-" "curl/8.5.0"',
			'192.168.1.42 - - ' + at(77) + ' "GET /?msg=hey+is+anyone+reading+this+log HTTP/1.1" 200 6231 "-" "Wget/1.21"',
			'192.168.1.43 - - ' + at(76) + ' "GET /?msg=yes+hi HTTP/1.1" 200 6231 "-" "Wget/1.21"',
			'192.168.1.42 - - ' + at(75) + ' "GET /?msg=cool HTTP/1.1" 200 6231 "-" "Wget/1.21"',
			'127.0.0.1 - - ' + at(30) + ' "BREW /coffee HTCPCP/1.0" 418 0 "-" "teapot"',
			'127.0.0.1 - - ' + at(2) + ' "GET /unixkcd/missing?cmd=asdf HTTP/1.1" 404 196 "-" "the console itself"'
		].join('\n') + '\n';
	}));
	put('/var/log/apache2/error.log', logFile([
		[120, 'apache2[2876]: [php:error] PHP Parse error: syntax error, unexpected T_PAAMAYIM_NEKUDOTAYIM on line 42'],
		[75, 'apache2[2876]: [core:notice] please stop using the request log for chat']
	], '/var/log/apache2/error.log'));
	put('/var/log/mysql/error.log', logFile([
		[150, 'mysqld[2941]: [Warning] Aborted connection 327 to db: "school" user: "lbt"'],
		[149, 'mysqld[2941]: [ERROR] Table "school.Students" doesn\'t exist'],
		[148, 'mysqld[2941]: [Note] sanitize_inputs is now ON']
	], '/var/log/mysql/error.log'));
	if (getFsObject('/var/log/mysql/error.log')) getFsObject('/var/log/mysql/error.log').read = comic(327).read;
	put('/var/log/apt/history.log',
		'Start-Date: 2010-04-01  00:00:00\n' +
		'Commandline: apt-get install girlfriend\n' +
		'Error: unmet dependencies\n' +
		'End-Date: 2010-04-01  00:00:05\n' +
		'\n' +
		'Start-Date: 2010-04-01  00:01:00\n' +
		'Commandline: apt-get moo\n' +
		'End-Date: 2010-04-01  00:01:01\n');
	put('/var/log/wtmp', blob('data'));
	put('/var/log/btmp', denied('/var/log/btmp'));
	put('/var/log/lastlog', blob('data'));
	put('/var/log/faillog', blob('data'));
	put('/var/log/captains.log', 'Captain\'s log, stardate 47988.1.\nThe replicator has stopped asking.\n');
	put('/var/log/journal/README', 'Binary journal. Use journalctl. It will not help, but use it.\n');

	put('/var/mail/ehumperdinck',
		'From root@' + HOST + '  Thu Apr  1 00:05:01 2010\n' +
		'From: Cron Daemon (root)\n' +
		'To: ehumperdinck\n' +
		'Subject: Cron: fortune | cowsay > /dev/null\n' +
		'\n' +
		'(no output, as requested. I am mailing you to confirm there was no output.)\n' +
		'\n' +
		'From MAILER-DAEMON  Thu Apr  1 00:06:00 2010\n' +
		'Subject: Undelivered Mail Returned to Sender\n' +
		'\n' +
		'Your message to dknuth could not be delivered.\n' +
		'The recipient stopped using email on January 1, 1990.\n');
	put('/var/mail/root', 'From sudo@' + HOST + '  Thu Apr  1 00:00:00 2010\nSubject: *** SECURITY information for ' + HOST + ' ***\n\n' + HOST + ' : ehumperdinck : user NOT in sudoers ; COMMAND=make me a sandwich\n');
	put('/var/spool/cron/crontabs/root', '# DO NOT EDIT THIS FILE - edit the master and reinstall.\n0 3 * * * /usr/local/bin/fortune | mail -s "your fortune" root\n');
	put('/var/spool/cron/crontabs/megan', '# m h  dom mon dow   command\n0 9 * * 1 /home/megan/bin/arrange-accident --target cueball --dry-run\n');
	put('/var/spool/lpd/.lock', empty());
	put('/var/www/html/index.html',
		'It works!\n' +
		'\n' +
		'This is the default web page for this server.\n' +
		'The web server software is running but no content has been added, yet.\n' +
		'(The markup has been removed for your safety. Little Bobby Tables has an account here.)\n');
	put('/var/www/html/robots.txt', 'User-agent: *\nDisallow: /unixkcd/missing\n\nUser-agent: skynet\nDisallow: /\n\nUser-agent: bender\nDisallow: /shiny-metal-ass\n');
	put('/var/www/html/humans.txt', '/* TEAM */\nJokes: Randall Munroe, davean, Chromakode, IRC\nCLI: Rod McFarland, Chromakode\nEverything since: T. J. Brumfield\n');
	put('/var/lib/dpkg/status',
		'Package: sandwich\nStatus: install ok installed\nVersion: 149-1\nDepends: sudo\nDescription: makes you a sandwich\n\n' +
		'Package: half-life\nStatus: install ok installed\nVersion: 2.2\nDescription: there is no version 3\n\n' +
		'Package: standards\nStatus: install ok installed\nVersion: 15\nReplaces: standards (= 14)\nDescription: one universal standard that covers everyone\'s use cases\n');
	put('/var/lib/ntp/ntp.drift', '0.042\n');
	put('/var/lib/mysql/school/Students.frm', { type: 'file', read: function (t) { t.printError("cat: /var/lib/mysql/school/Students.frm: No such table. We hope you're happy."); } });
	put('/var/lib/systemd/random-seed', text('4\n'));
	put('/var/cache/apt/archives/lock', empty());
	put('/var/cache/man/index.db', blob('Berkeley DB (Hash, version 9, native byte-order)'));
	put('/var/backups/passwd.bak', dyn(function () { return (typeof ETC_FS !== 'undefined' && ETC_FS.passwd) ? ETC_FS.passwd.content : ''; }));
	put('/var/backups/dinosaur-contingencies.tar.gz', blob('gzip compressed data, from Unix'));
	put('/var/tmp/.placeholder', empty());
	put('/var/games/oregon-trail.scores', 'ehumperdinck    died of dysentery    0 miles\nehumperdinck    died of dysentery    14 miles\nehumperdinck    drowned              312 miles\n');

	/* ===============================================================
	   /run, /opt, /srv, /mnt, /tmp, /lost+found
	   =============================================================== */

	put('/run/utmp', blob('data'));
	put('/run/motd.dynamic', dyn(function () { return (getFsObject('/etc/motd') || {}).content || ''; }));
	put('/run/lock/.placeholder', empty());
	put('/run/shm/.placeholder', empty());
	put('/run/user/1015/bus', blob('socket'));
	put('/run/systemd/system/.placeholder', empty());

	put('/opt/skynet/README', 'Cyberdyne Systems Model 101 management daemon.\n\nThere is no off switch. That was a design decision.\n');
	put('/opt/skynet/bin/become-self-aware', exec());
	put('/opt/skynet/bin/judgment-day', exec());
	put('/opt/skynet/etc/targets.conf', '# one name per line\nconnor, john\nconnor, sarah\n# connor, sarah (the other one)\n');
	put('/opt/aperture/bin/glados', exec());
	put('/opt/aperture/share/cake-recipe.txt',
		'1 (18.25 ounce) package chocolate cake mix\n1 can prepared coconut pecan frosting\n3/4 cup vegetable oil\n4 large eggs\n1 cup semi-sweet chocolate chips\n' +
		'Fish shaped crackers\nFish shaped candies\nFish shaped solid waste\nFish shaped dirt\nFish shaped ethyl benzene\n' +
		'Pull and peel licorice\nAn entry in a log file that says the cake exists\n');
	put('/opt/deep-thought/bin/compute', exec());
	put('/opt/deep-thought/answer', '42\n');
	put('/opt/deep-thought/question', { type: 'file', read: function (t) { t.printError('cat: /opt/deep-thought/question: Resource temporarily unavailable (try again in 7.5 million years)'); } });
	put('/opt/hal9000/bin/hal9000', exec());
	put('/opt/hal9000/share/pod-bay-doors.lock', empty());
	put('/opt/half-life-3/bin/release', exec('POSIX shell script; contents: exit 3'));
	put('/opt/wopr/games/list',
		'FALKEN\'S MAZE\nBLACK JACK\nGIN RUMMY\nHEARTS\nBRIDGE\nCHECKERS\nCHESS\nPOKER\nFIGHTER COMBAT\nGUERRILLA ENGAGEMENT\nDESERT WARFARE\n' +
		'AIR-TO-GROUND ACTIONS\nTHEATERWIDE TACTICAL WARFARE\nTHEATERWIDE BIOTOXIC AND CHEMICAL WARFARE\n\nGLOBAL THERMONUCLEAR WAR\n');

	put('/srv/ftp/pub/README', 'Welcome to the EnderOS anonymous FTP archive.\nPlease log in as "anonymous" and give your email address as the password.\nIt is 1996 and this is how we do things.\n');
	put('/srv/ftp/pub/incoming/.message', 'Uploads are write-only. Yes, we have seen what happens otherwise.\n');
	put('/srv/gopher/gophermap', 'iWelcome to gopherspace.\tfake\t(NULL)\t0\niThere are two of us left.\tfake\t(NULL)\t0\n');
	alias('/srv/www', getFsObject('/var/www') ? getFsObject('/var/www').fs : {});

	mkdirp('/mnt/cdrom');
	mkdirp('/mnt/floppy');
	put('/mnt/usb/autorun.inf', '[autorun]\nopen=definitely-not-a-virus.exe\nicon=free-ipod.ico\nlabel=Found in the parking lot\n');
	put('/mnt/usb/System Volume Information/.placeholder', empty());
	put('/mnt/windows93/pagefile.sys', blob('it needs to lie down'));

	put('/tmp/.X11-unix/X0', blob('socket'));
	put('/tmp/.ICE-unix/.placeholder', empty());
	put('/tmp/systemd-private-4444-sandwichd.service-fairdc/tmp/order', 'one (1) sandwich\nstatus: pending sudo\n');
	put('/tmp/npm-4242/_logs/debug.log', 'npm WARN deprecated left-pad@1.3.0: use String.prototype.padStart()\nnpm WARN the weight of 4.2 GB of dependencies rests on one maintainer in Nebraska\n');
	put('/tmp/tmp.XyZzY42', 'Nothing happens.\n');
	put('/tmp/core', blob('ELF 64-bit LSB core file, x86-64, from "gcc" (still compiling)'));
	put('/tmp/hsperfdata_root/8086', blob('Java HotSpot performance data. 3 billion devices.'));

	putAll('/lost+found', {
		'#8675309': 'Jenny, I got your number.\n',
		'#1190': 'RUN.\n(Wait for it.)\n',
		'#42': 'The Question.\n\n[inode contents lost in transit. sorry about that.]\n',
		'#404': { type: 'file', read: function (t) { t.printError('cat: #404: Not found. In lost+found. Think about that.'); } },
		'the-other-sock': 'Dryer-bound, 2010.\n',
		'my-keys': 'Check the last place you would look.\n',
		'the-remote': 'Under the cushion. It is always under the cushion.\n',
		'my-mind': empty()
	});

	/* ===============================================================
	   REPAIRS — the only edits to entries that already existed.
	   Each one corrects data; none of them touches a joke. The fixed
	   xkcd_cli.js already contains all four, so against it these are
	   no-ops; they stay so this file also works with an older copy.
	   =============================================================== */

	// 1. `su susie` drops you in /home/susie, but that directory was never
	//    added to /home, so every path-based command (cat, stat, file...)
	//    failed there while ls still listed the file.
	if (homes && typeof SUSIE_FS !== 'undefined' && !has(homes, 'susie')) {
		homes['susie'] = (typeof mkHome === 'function') ? mkHome('susie', SUSIE_FS) : dirFile('susie', SUSIE_FS);
	}

	// 2. /etc/passwd: three home directories were misspelled, and the
	//    accounts that own daemons in the process table were missing.
	if (typeof ETC_FS !== 'undefined' && ETC_FS.passwd && typeof ETC_FS.passwd.content === 'string') {
		var pw = ETC_FS.passwd.content
			.replace('aearhart:x:1003:1003:,,,:/home/aerhart:', 'aearhart:x:1003:1003:,,,:/home/aearhart:')
			.replace('danish:x:1010:1010:,,,:/home/cdoctorow:', 'danish:x:1010:1010:,,,:/home/danish:')
			.replace('rmunroe:x:1000:1000:,,,:/home/runmunroe:', 'rmunroe:x:1000:1000:,,,:/home/rmunroe:');

		var known = {};
		pw.split('\n').forEach(function (l) { if (l) known[l.split(':')[0]] = true; });

		var svcGid = {};
		try { svcGid = UserGroups.serviceGids(); } catch (e) {}
		var NOLOGIN = '/usr/sbin/nologin';
		var system = [
			// name, uid, gid, gecos, home, shell
			['daemon', 1, 1, 'daemon', '/usr/sbin', NOLOGIN],
			['bin', 2, 2, 'bin', '/bin', NOLOGIN],
			['sys', 3, 3, 'sys', '/dev', NOLOGIN],
			['sync', 4, 65534, 'sync', '/bin', '/bin/sync'],
			['games', 5, 5, 'games', '/usr/games', NOLOGIN],
			['man', 6, 6, 'man', '/var/cache/man', NOLOGIN],
			['lp', 7, 7, 'lp (on fire)', '/var/spool/lpd', NOLOGIN],
			['mail', 8, svcGid['mail'], 'mail', '/var/mail', NOLOGIN],
			['www-data', 33, svcGid['www'], 'www-data', '/var/www', NOLOGIN],
			['nobody', 65534, 65534, 'nobody', '/nonexistent', NOLOGIN],
			['messagebus', 101, 0, 'the wheels on the dbus', '/nonexistent', NOLOGIN],
			['ntp', 102, svcGid['ntp'], 'you know me', '/nonexistent', NOLOGIN],
			['bind', 103, svcGid['bind'], 'consenting daemon', '/var/cache/bind', NOLOGIN],
			['dovecot', 104, 0, 'not furniture for doves', '/usr/lib/dovecot', NOLOGIN],
			['postfix', 105, svcGid['mail'], 'opposite of prefix', '/var/spool/postfix', NOLOGIN],
			['mysql', 106, svcGid['mysql'], 'MySQL Server', '/var/lib/mysql', '/bin/false'],
			['avahi', 107, 0, 'not Star Trek Discovery', '/run/avahi-daemon', NOLOGIN],
			['sshd', 108, 65534, 'ghost in the secure shell', '/run/sshd', NOLOGIN],
			['devnull', 109, svcGid['devel'], 'still compiling', '/dev/null', NOLOGIN],
			['msoffice', 110, svcGid['assistant'], 'it looks like you are reading passwd', '/opt/clippy', NOLOGIN],
			['user', 1061, svcGid['user'], ',,,', '/home/user', '/bin/bash'],
			['susie', 1060, 1060, ',,,', '/home/susie', '/bin/bash']
		];
		var head = [], tail = [];
		system.forEach(function (r) {
			if (known[r[0]]) return;
			var gid = (typeof r[2] === 'number') ? r[2] : 65534;
			var line = [r[0], 'x', r[1], gid, r[3], r[4], r[5]].join(':');
			(r[1] < 1000 || r[1] === 65534 ? head : tail).push(line);
		});
		// Real passwd order: root, then system accounts, then people.
		var lines = pw.replace(/\n+$/, '').split('\n');
		var rootLine = lines.shift();
		ETC_FS.passwd.content = [rootLine].concat(head, lines, tail).join('\n') + '\n';
		delete ETC_FS.passwd._size;

		// UserGroups caches its parse of passwd, and /etc/group is built
		// from it, so both are refreshed to match.
		try {
			UserGroups._passwd = null;
			if (ETC_FS.group) { ETC_FS.group.content = UserGroups.buildEtcGroup(); delete ETC_FS.group._size; }
		} catch (e) {}
	}

	// 3. /etc/resolv.conf held a copy of the /etc/shadow joke (and its
	//    comic). shadow keeps both; resolv.conf becomes a resolver config.
	if (typeof ETC_FS !== 'undefined' && ETC_FS['resolv.conf'] && ETC_FS.shadow &&
		ETC_FS['resolv.conf'].content === ETC_FS.shadow.content) {
		ETC_FS['resolv.conf'] = text(
			'# Generated by NetworkManager\n' +
			'search enderandrew.com\n' +
			'nameserver 1.1.1.1\n' +
			'nameserver 8.8.8.8\n' +
			'# nameserver 127.0.0.1    it was DNS. it is always DNS.\n');
	}

	if(ETC_FS.hosts&&typeof ETC_FS.hosts.content==='string'){ETC_FS.hosts.content+='\n10.0.0.97 skynet\n10.0.0.43 deep-thought\n10.0.0.17 lcars\n';}
	// 4. /etc/hosts knew localhost but not this machine's own name.
	if (typeof ETC_FS !== 'undefined' && ETC_FS.hosts && typeof ETC_FS.hosts.content === 'string' &&
		ETC_FS.hosts.content.indexOf(HOST) === -1) {
		ETC_FS.hosts.content = ETC_FS.hosts.content.replace(
			/(127\.0\.0\.1\s+localhost\n)/,
			'$1127.0.1.1       ender.enderandrew.com ' + HOST + ' ender\n');
		delete ETC_FS.hosts._size;
	}

	/* ===============================================================
	   Dotfiles and ownership for every home (after susie is restored)
	   =============================================================== */

	if (homes) {
		Object.keys(homes).forEach(function (user) {
			var node = homes[user];
			if (!node || node.type !== 'dir' || !node.fs) return;
			addDotfiles(node.fs, user);
			var group = user;
			try { group = (UserGroups.primaryFor(user) || { name: user }).name; } catch (e) {}
			// 0755 rather than Debian's 0750: the residents' files are the
			// point of the place, and a permission wall would hide them.
			own(node, user, group, '0755');
			Object.keys(node.fs).forEach(function (name) { own(node.fs[name], user, group); });
		});
	}
	own(getFsObject('/root'), 'root', 'root', '0700');
	own(getFsObject('/tmp'), 'root', 'root', '1777');
	own(getFsObject('/var/tmp'), 'root', 'root', '1777');
	own(getFsObject('/etc/shadow'), 'root', 'shadow', '0640');
	own(getFsObject('/etc/sudoers'), 'root', 'root', '0440');
	own(getFsObject('/var/mail'), 'root', 'mail', '2775');
	own(getFsObject('/var/log/auth.log'), 'syslog', 'adm', '0640');
	own(getFsObject('/var/log/syslog'), 'syslog', 'adm', '0640');
	own(getFsObject('/var/www'), 'www-data', 'www', '0755');
	own(getFsObject('/lost+found'), 'root', 'root', '0700');
}());
