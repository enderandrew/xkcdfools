/*
 * xkcd_more.js -- more xkcd references, and the man-page extras.
 *
 * Loaded after fs_expansion.js and before enderos.js, so the binaries it
 * adds to /usr/bin count as shipped files (enderos.js snapshots the tree
 * when it loads and only persists changes made after that).
 *
 *   1. man: -k, -f, section numbers, multi-word topics, several pages,
 *      and "undocumented feature" for real commands with no joke
 *   2. whatis, apropos with arguments, info, tldr
 *   3. tar -- a working tar, and the bomb (bare `tar`, xkcd 1168)
 *   4. New commands, each with its comic
 *   5. Argument triggers on existing commands (git commit, date -I,
 *      sleep 99999, time CMD, rev TEXT, echo '\\\\', gpg --gen-key)
 *   6. xkcd / relevant-xkcd
 *   7. /usr/bin entries for everything new
 */
(function () {
	'use strict';
	if (typeof TerminalShell === 'undefined' || !TerminalShell.commands) return;

	var cmds = TerminalShell.commands;
	var orig = {};
	['man', 'apropos', 'git', 'date', 'sleep', 'time', 'rev', 'echo', 'gpg', 'clear'].forEach(function (n) {
		orig[n] = cmds[n];
	});

	/* ---------------- helpers ---------------- */
	function esc(s) { return typeof escapeHtml === 'function' ? escapeHtml(String(s)) : String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
	function say(t, line) { t.print(esc(line === '' ? ' ' : line)); }
	function lines(t, list) { list.forEach(function (l) { say(t, l); }); }
	function args(a) { return Array.prototype.slice.call(a, 1).filter(function (x) { return x !== undefined; }).map(String); }
	function interactive() { return !TerminalShell._capturing; }
	function comic(t, n) { if (interactive() && typeof xkcdDisplay === 'function') xkcdDisplay(t, n); }
	function rnd(a, b) { return Math.floor(Math.random() * (b - a + 1)) + a; }
	function pick(list) { return list[Math.floor(Math.random() * list.length)]; }
	function user() { try { return User || 'guest'; } catch (e) { return 'guest'; } }
	function cwd() { return TerminalShell.cwd || '/'; }
	function abs(p) { return (typeof resolvePathString === 'function') ? resolvePathString(cwd(), p) : p; }
	function lookup(p) { return (typeof getFsObject === 'function') ? getFsObject(abs(p)) : null; }
	function isDir(o) { return !!o && (o===Filesystem || o.type === 'dir' || (typeof o === 'object' && !o.type && !('content' in o))); }
	function pad2(n) { return String(n).padStart(2, '0'); }
	var DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
	var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
	function tzName(d) {
		try {
			var m = d.toLocaleTimeString('en-US', { timeZoneName: 'short' }).match(/([A-Z]{2,5}|GMT[+-]\d+)$/);
			if (m) return m[1];
		} catch (e) {}
		return 'UTC';
	}
	function tzOffset(d, colon) {
		var o = -d.getTimezoneOffset(), s = o < 0 ? '-' : '+';
		o = Math.abs(o);
		return s + pad2(Math.floor(o / 60)) + (colon ? ':' : '') + pad2(o % 60);
	}
	function b64e(s) { return btoa(unescape(encodeURIComponent(s))); }
	function b64d(s) { return decodeURIComponent(escape(atob(s))); }
	function writeFile(t, path, content) {
		if (typeof writeRedirectTarget !== 'function') return false;
		return writeRedirectTarget(t, { file: path, append: false }, [content]);
	}
	function ensureDir(t,path) {
		if(!path)return true;
		try{if(window.VFS){VFS.mkdir(path,true);return true;}
			if(!lookup(path))cmds.mkdir(t,'-p',path);return isDir(lookup(path));
		}catch(e){t.printError('tar: '+path+': '+e.message);return false;}
	}

	function stampDate(d) {
		return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
	}

	/* ================================================================
	   1. man
	   ================================================================ */
	function pages() { return (typeof MAN_PAGES === 'object' && MAN_PAGES) || {}; }
	function section(name) {
		if (lookup('/usr/sbin/' + name) || lookup('/sbin/' + name)) return 8;
		if (/^(passwd|shadow|group|hosts|fstab|crontab|sudoers)$/.test(name)) return 5;
		return 1;
	}
	function whatisLine(name, text) {
		var head = name + ' (' + section(name) + ')';
		return head.padEnd(21, ' ') + ' - ' + text;
	}
	function apropos(t, words) {
		var p = pages(), out = [];
		var re = words.map(function (w) { return w.toLowerCase(); });
		Object.keys(p).sort().forEach(function (k) {
			var hay = (k + ' ' + p[k]).toLowerCase();
			if (re.some(function (w) { return hay.indexOf(w) !== -1; })) out.push(whatisLine(k, p[k]));
		});
		if (!out.length) { words.forEach(function (w) { say(t, w + ': nothing appropriate.'); }); return 16; }
		lines(t, out.slice(0, 40));
		if (out.length > 40 && interactive()) say(t, '... and ' + (out.length - 40) + ' more. Narrow it down, man.');
		return 0;
	}
	function whatis(t, names) {
		var p = pages(), status = 0;
		names.forEach(function (n) {
			if (Object.prototype.hasOwnProperty.call(p, n)) say(t, whatisLine(n, p[n]));
			else { say(t, n + ': nothing appropriate.'); status = 16; }
		});
		return status;
	}

	cmds.man = function (terminal) {
		var a = args(arguments);
		if (!a.length) return orig.man(terminal);
		if (a[0] === '-k' || a[0] === '--apropos') return a.length > 1 ? apropos(terminal, a.slice(1)) : (say(terminal, 'apropos what?'), 1);
		if (a[0] === '-f' || a[0] === '--whatis') return a.length > 1 ? whatis(terminal, a.slice(1)) : (say(terminal, 'whatis what?'), 1);
		if (a[0] === '--help' || a[0] === '-h') {
			lines(terminal, [
				'Usage: man [OPTION...] [SECTION] PAGE...',
				'',
				'  -f, --whatis      equivalent to whatis',
				'  -k, --apropos     equivalent to apropos',
				'',
				'Every page in this manual is a joke. Some of them are about men.'
			]);
			return 0;
		}
		// `man 1 ls`, `man 8 mount`, `man 3p printf`
		if (a.length > 1 && /^[1-9][a-z]*$/.test(a[0])) a = a.slice(1);
		if (a[0] === 'blerp') return orig.man(terminal, 'blerp');

		var p = pages();
		var joined = a.join(' ');
		if (Object.prototype.hasOwnProperty.call(p, joined)) return orig.man(terminal, joined);
		if (Object.prototype.hasOwnProperty.call(p, joined.toLowerCase())) return orig.man(terminal, joined.toLowerCase());

		// several pages: man shows them one after another
		var status = 0;
		a.forEach(function (topic, i) {
			if (a.length > 1 && i > 0) say(terminal, '');
			if (Object.prototype.hasOwnProperty.call(p, topic)) { orig.man(terminal, topic); return; }
			if (Object.prototype.hasOwnProperty.call(cmds, topic)) {
				say(terminal, 'No manual entry for ' + topic + '. It is an undocumented feature.');
				comic(terminal, 1305);
				status = 16;
				return;
			}
			orig.man(terminal, topic);
		});
		return status;
	};

	cmds.whatis = function (terminal) {
		var a = args(arguments);
		if (!a.length) { say(terminal, 'whatis what?'); return 1; }
		return whatis(terminal, a);
	};

	cmds.apropos = function (terminal) {
		var a = args(arguments);
		if (!a.length) return orig.apropos.apply(this, arguments);
		return apropos(terminal, a);
	};

	cmds.info = cmds.pinfo = function (terminal) {
		var a = args(arguments);
		var topic = a[0] || 'dir';
		lines(terminal, [
			'File: ' + (topic === 'dir' ? 'dir' : topic + '.info') + ',  Node: Top,  Next: Overview,  Up: (dir)',
			'',
			topic === 'dir'
				? 'This is the top of the INFO tree. It is a hypertext manual. It predates the web. It will outlive us all.'
				: 'The full documentation for ' + topic + ' is maintained as a Texinfo manual. The man page is a stub that tells you to read the Texinfo manual. The Texinfo manual tells you to read the man page.',
			'',
			'* Menu:',
			'* Overview::        Why there are two manuals.',
			'* Navigation::      n, p, u, and a lot of hoping.',
			'* Exiting::         q. Unlike vi, it is just q.'
		]);
		comic(terminal, 1343);
		return 0;
	};

	cmds.tldr = function (terminal) {
		var a = args(arguments);
		if (!a.length) { say(terminal, 'Usage: tldr command'); return 1; }
		var name = a[0], p = pages();
		lines(terminal, [
			name,
			'',
			'  ' + (p[name] || 'A command someone, somewhere, understood once.'),
			'',
			'  - The only example anyone needs:',
			'    ' + name + ' --help',
			'',
			'  - What the forum thread from 2009 says:',
			'    "Never mind, fixed it."'
		]);
		comic(terminal, 979);
		return 0;
	};

	/* ================================================================
	   2. tar
	   ================================================================ */
	var TAR_MODES = 'Acdtrux';
	var TAR_FLAGS = 'vzjJapPkhSOWmBiGnwlo';
	function parseTar(a) {
		var r = { mode: null, file: null, verbose: 0, operands: [], dir: null, err: null, special: null };
		function setMode(m) {
			if (r.mode && r.mode !== m) r.err = r.err || "You may not specify more than one '-Acdtrux', '--delete' or  '--test-label' option";
			r.mode = m;
		}
		var LONG = { create: 'c', extract: 'x', get: 'x', list: 't', append: 'r', update: 'u', diff: 'd', compare: 'd', concatenate: 'A', catenate: 'A', delete: 'D' };
		for (var i = 0; i < a.length; i++) {
			var s = a[i];
			if (s === '--help' || s === '--usage' || s === '--version' || s === '-?') { r.special = s; continue; }
			if (s.indexOf('--') === 0) {
				var kv = s.slice(2).split('='), key = kv[0], val = kv.length > 1 ? kv.slice(1).join('=') : null;
				if (LONG[key]) setMode(LONG[key]);
				else if (key === 'file') r.file = val !== null ? val : a[++i];
				else if (key === 'directory') r.dir = val !== null ? val : a[++i];
				else if (key === 'verbose') r.verbose++;
				else if (/^(gzip|gunzip|bzip2|xz|lzma|zstd|auto-compress|preserve-permissions|same-owner|no-same-owner|totals|keep-old-files|overwrite|wildcards|exclude.*|strip-components.*)$/.test(key)) { /* accepted, ignored */ }
				else { r.err = r.err || "unrecognized option '" + s + "'"; }
				continue;
			}
			var bundle = null;
			if (s.charAt(0) === '-' && s.length > 1) bundle = s.slice(1);
			else if (i === 0 && /^[A-Za-z]+$/.test(s) && /[Acdtrux]/.test(s)) bundle = s; // old style: tar cvf x.tar
			if (bundle === null) { r.operands.push(s); continue; }
			for (var j = 0; j < bundle.length; j++) {
				var c = bundle.charAt(j);
				if (TAR_MODES.indexOf(c) !== -1) setMode(c);
				else if (c === 'v') r.verbose++;
				else if (c === 'f' || c === 'C') {
					var rest = bundle.slice(j + 1);
					var v = (rest && s.charAt(0) === '-') ? rest : a[++i];
					if (v === undefined) { r.err = r.err || "option requires an argument -- '" + c + "'"; break; }
					if (c === 'f') r.file = v; else r.dir = v;
					if (rest && s.charAt(0) === '-') break;
				}
				else if (TAR_FLAGS.indexOf(c) === -1) { r.err = r.err || "invalid option -- '" + c + "'"; break; }
			}
		}
		if (!r.err && !r.special) {
			if (!r.mode) r.err = "You must specify one of the '-Acdtrux', '--delete' or '--test-label' options";
			else if (r.file === undefined || r.file === null) {
				r.err = /[crAu]/.test(r.mode)
					? 'Refusing to write archive contents to terminal (missing -f option?)'
					: 'Refusing to read archive contents from terminal (missing -f option?)';
			}
			else if (r.mode === 'c' && !r.operands.length) r.err = 'Cowardly refusing to create an empty archive';
		}
		return r;
	}
	function readArchive(t, name) {
		var o = lookup(name);
		if (!o) {
			say(t, 'tar: ' + name + ': Cannot open: No such file or directory');
			say(t, 'tar: Error is not recoverable: exiting now');
			return null;
		}
		if (isDir(o)) {
			say(t, 'tar: ' + name + ': Cannot read: Is a directory');
			say(t, 'tar: Error is not recoverable: exiting now');
			return null;
		}
		if (TerminalShell.checkFileRead && !TerminalShell.checkFileRead(abs(name))) { t.printError('tar: ' + name + ': Permission denied'); return null; }
		var c = typeof o.content === 'string' ? o.content : '';
		var m = c.match(/^ustar {2}(\S+)/);
		var list = null;
		if (m) { try { list = JSON.parse(b64d(m[1])); } catch (e) { list = null; } }
		if (!Array.isArray(list)) {
			say(t, 'tar: This does not look like a tar archive');
			say(t, 'tar: Exiting with failure status due to previous errors');
			return null;
		}
		return list;
	}
	function longEntry(e) {
		var mode = e.d ? 'drwxr-xr-x' : '-rw-r--r--';
		var size = e.d ? 0 : (e.c || '').length;
		return mode + ' ' + (e.o || user()) + '/' + (e.g || e.o || user()) + ' ' + String(size).padStart(8, ' ') + ' ' + (e.t || stampDate(new Date())) + ' ' + e.p + (e.d ? '/' : '');
	}
	function collect(t, operand, out, budget) {
		var o = lookup(operand);
		if (!o) { say(t, 'tar: ' + operand + ': Cannot stat: No such file or directory'); return false; }
		if (TerminalShell.checkFileRead && !TerminalShell.checkFileRead(abs(operand))) { t.printError('tar: ' + operand + ': Permission denied'); return false; }
		var readable = true;
		var base = operand.replace(/\/+$/, '') || '/';
		var name = base.replace(/^\/+/, '');
		function add(path, item) {
			var e = { p: path, d: isDir(item), o: item.owner || user(), g: item.group || item.owner || user(), t: stampDate(item._mtime ? new Date(item._mtime) : new Date()) };
			if (!e.d) {
				var c = '';
				try { c = typeof item.content === 'string' ? item.content : (item.contents ? String(item.contents) : ''); } catch (x) { c = ''; }
				if (budget.left > 0) { e.c = c.slice(0, budget.left); budget.left -= e.c.length; }
				else e.c = '';
			}
			out.push(e);
		}
		if (!isDir(o)) { add(name || base, o); return true; }
		if (name) add(name, o);
		if (window.EnderOS && typeof EnderOS.walk === 'function') {
			var root = abs(operand);
			EnderOS.walk(root, o, function (path, item) {
				if (path === root) return;
				if (TerminalShell.checkFileRead && !TerminalShell.checkFileRead(path)) { t.printError('tar: ' + path + ': Permission denied'); readable = false; return false; }
				var rel = path.slice(root === '/' ? 1 : root.length + 1);
				add(name ? name + '/' + rel : rel, item);
			}, { sort: true });
		}
		return readable;
	}

	cmds.tar = cmds.gtar = cmds.bsdtar = function (terminal) {
		var a = args(arguments);
		if (!a.length) return tarBomb(terminal);
		var r = parseTar(a);
		if (r.special === '--version') {
			lines(terminal, ['tar (GNU tar) 1.35', 'Copyright (C) 2023 Free Software Foundation, Inc.', 'Written by John Gilmore and Jay Fenlason. Used correctly on the first try by nobody.']);
			return 0;
		}
		if (r.special) {
			lines(terminal, [
				'Usage: tar [OPTION...] [FILE]...',
				"GNU 'tar' saves many files together into a single tape or disk archive, and can",
				'restore individual files from the archive.',
				'',
				'Examples:',
				'  tar -cf archive.tar foo bar  # Create archive.tar from files foo and bar.',
				'  tar -tvf archive.tar         # List all files in archive.tar verbosely.',
				'  tar -xf archive.tar          # Extract all files from archive.tar.',
				'',
				'Main operation mode:',
				'  -c, --create      create a new archive',
				'  -r, --append      append files to the end of an archive',
				'  -t, --list        list the contents of an archive',
				'  -u, --update      only append files newer than copy in archive',
				'  -x, --extract     extract files from an archive',
				'',
				'  -f, --file=ARCHIVE    use archive file ARCHIVE',
				'  -v, --verbose         verbosely list files processed',
				'  -z, -j, -J            gzip, bzip2, xz (all very convincing here)'
			]);
			comic(terminal, 1168);
			return 0;
		}
		if (r.err) {
			say(terminal, 'tar: ' + r.err);
			say(terminal, "Try 'tar --help' or 'tar --usage' for more information.");
			return 2;
		}
		if (r.dir && !lookup(r.dir)) {
			say(terminal, 'tar: ' + r.dir + ': Cannot open: No such file or directory');
			say(terminal, 'tar: Error is not recoverable: exiting now');
			return 2;
		}
		var prefix = r.dir ? r.dir.replace(/\/+$/, '') + '/' : '';
		var failed = false;

		if (r.mode === 'c' || r.mode === 'r' || r.mode === 'u') {
			var entries = [];
			if (r.mode !== 'c' && lookup(r.file)) {
				var old = readArchive(terminal, r.file);
				if (!old) return 2;
				entries = old;
			}
			var added = [], budget = { left: 200000 }, warnedSlash = false;
			r.operands.forEach(function (op) {
				if (op.charAt(0) === '/' && !warnedSlash) { say(terminal, "tar: Removing leading `/' from member names"); warnedSlash = true; }
				if (!collect(terminal, prefix + op, added, budget)) failed = true;
			});
			if (prefix) added.forEach(function (e) { if (e.p.indexOf(prefix.replace(/^\/+/, '')) === 0) e.p = e.p.slice(prefix.replace(/^\/+/, '').length); });
			var archiveAbs = abs(r.file);
			added = added.filter(function (e) {
				if (abs(prefix + e.p) === archiveAbs || '/' + e.p === archiveAbs) { say(terminal, 'tar: ' + e.p + ': file is the archive; not dumped'); return false; }
				return true;
			});
			if (r.verbose) added.forEach(function (e) { say(terminal, r.verbose > 1 ? longEntry(e) : e.p + (e.d ? '/' : '')); });
			if (budget.left <= 0) say(terminal, 'tar: Archive is larger than this browser tab is willing to remember; file contents truncated');
			if (r.file !== '-' && typeof TerminalShell.resolveWriteTarget === 'function' && !TerminalShell.resolveWriteTarget(r.file)) {
				say(terminal, 'tar: ' + r.file + ': Cannot open: ' + (lookup(r.file.replace(/\/[^/]*$/, '') || '.') || r.file.indexOf('/') === -1 ? 'Permission denied' : 'No such file or directory'));
				say(terminal, 'tar: Error is not recoverable: exiting now');
				return 2;
			}
			var blob = 'ustar  ' + b64e(JSON.stringify(entries.concat(added)));
			if (r.file === '-') say(terminal, blob);
			else if (!writeFile(terminal, r.file, blob)) return 2;
		} else if (r.mode === 't' || r.mode === 'x' || r.mode === 'd') {
			var list = readArchive(terminal, r.file);
			if (!list) return 2;
			var want = r.operands;
			var chosen = want.length ? list.filter(function (e) { return want.some(function (w) { return e.p === w || e.p.indexOf(w.replace(/\/+$/, '') + '/') === 0; }); }) : list;
			want.forEach(function (w) {
				if (!list.some(function (e) { return e.p === w || e.p.indexOf(w.replace(/\/+$/, '') + '/') === 0; })) {
					say(terminal, 'tar: ' + w + ': Not found in archive'); failed = true;
				}
			});
			if (r.mode === 't') {
				chosen.forEach(function (e) { say(terminal, r.verbose ? longEntry(e) : e.p + (e.d ? '/' : '')); });
			} else if (r.mode === 'd') {
				chosen.forEach(function (e) {
					var cur = lookup(prefix + e.p);
					if (cur && TerminalShell.checkFileRead && !TerminalShell.checkFileRead(abs(prefix + e.p))) { terminal.printError('tar: ' + e.p + ': Permission denied'); failed = true; return; }
					if (!cur) { say(terminal, e.p + ': Warning: Cannot stat: No such file or directory'); failed = true; }
					else if (!e.d && typeof cur.content === 'string' && cur.content !== (e.c || '')) { say(terminal, e.p + ': Contents differ'); failed = true; }
				});
			} else {
				chosen.forEach(function (e) {
					if (typeof e.p !== 'string' || e.p.charAt(0) === '/' || e.p.split('/').indexOf('..') !== -1) { terminal.printError('tar: unsafe member path'); failed = true; return; }
					var target = prefix + e.p;
					if (r.verbose) say(terminal, r.verbose > 1 ? longEntry(e) : e.p + (e.d ? '/' : ''));
					if (e.d) {
						if(!ensureDir(terminal,target))failed=true;
						return;
					}
					var parent = target.replace(/\/[^/]*$/, '');
					if(parent&&parent!==target&&!ensureDir(terminal,parent)){failed=true;return;}
					if (!writeFile(terminal, target, e.c || '')) failed = true;
				});
			}
		} else {
			say(terminal, 'tar: --concatenate and --delete are implemented by nobody, here or anywhere');
			return 2;
		}
		if (failed) { say(terminal, 'tar: Exiting with failure status due to previous errors'); return 2; }
		return 0;
	};

	/* The bomb. "You must type a valid tar command on your first try." */
	var bomb = null;
	function tarBomb(terminal) {
		if (bomb) { say(terminal, 'tar: the bomb is already armed. Type faster.'); return 2; }
		lines(terminal, [
			"tar: You must specify one of the '-Acdtrux', '--delete' or '--test-label' options",
			"Try 'tar --help' or 'tar --usage' for more information.",
			'',
			'  *** A BOMB HAS BEEN ARMED ***',
			'  To disarm it, type a valid tar command. First try. No googling.',
			'  You have 10 seconds.',
			''
		]);
		var saved = TerminalShell.process;
		var savedInterrupt = TerminalShell.onInterrupt;
		var deadline = Date.now() + 10000;
		bomb = { timers: [] };
		[7, 5, 3, 2, 1].forEach(function (n) {
			bomb.timers.push(setTimeout(function () { if (bomb) { say(terminal, '  ' + n + '...'); terminal.jumpToBottom(); } }, (10 - n) * 1000));
		});
		function finish() {
			if (!bomb) return false;
			bomb.timers.forEach(clearTimeout);
			bomb = null;
			TerminalShell.process = saved;
			TerminalShell.onInterrupt = savedInterrupt;
			return true;
		}
		function boom(why) {
			if (!finish()) return;
			lines(terminal, ['', why, '', '  * * *  B O O M  * * *', '']);
			var screen = document.getElementById('screen');
			if (screen) {
				screen.classList.add('kernel-panic');
				setTimeout(function () { screen.classList.remove('kernel-panic'); }, 1200);
			}
			if (window.EnderOS && typeof EnderOS.degauss === 'function') { try { EnderOS.degauss(); } catch (e) {} }
			comic(terminal, 1168);
			TerminalShell.lastStatus = 2;
			terminal.jumpToBottom();
		}
		bomb.timers.push(setTimeout(function () { boom("Time's up. You were still trying to remember whether the f goes last."); }, 10000));
		TerminalShell.onInterrupt = function (t) {
			boom('You cut the red wire. It was the wrong wire. It is always the wrong wire.');
			if (typeof savedInterrupt === 'function') savedInterrupt(t);
		};
		TerminalShell.process = function (t, line) {
			var c = String(line).trim().replace(/^sudo\s+/, '');
			if (!c) return;
			var words = c.split(/\s+/);
			if (words[0] !== 'tar' || words.length < 2) { boom(words[0] === 'man' || words[0] === 'tldr' || /google/i.test(c) ? 'No googling. That includes the manual.' : "That isn't even a tar command."); return; }
			var r = parseTar(words.slice(1));
			if (r.err || Date.now() > deadline) {
				boom(r.err ? 'tar: ' + r.err : 'Too slow.');
				return;
			}
			finish();
			lines(t, ['', '  The bomb is disarmed. You are a hero. Nobody will ever know.', '']);
			comic(t, 1168);
			saved.call(TerminalShell, t, line);
		};
		return 0;
	}

	/* ================================================================
	   3. New commands with their comics
	   ================================================================ */
	function simple(names, fn) { names.forEach(function (n) { cmds[n] = fn; }); }

	simple(['perl', 'perl5'], function (terminal) {
		var a = args(arguments);
		var e = a.indexOf('-e');
		if (e === -1) e = a.indexOf('-le');
		if (e !== -1) {
			var code = a.slice(e + 1).join(' ');
			var m = code.match(/print\s*\(?\s*(["'])(.*?)\1/);
			if (m) { say(terminal, m[2].replace(/\\n$/, '')); return 0; }
			say(terminal, 'Just another Perl hacker,');
			return 0;
		}
		if (a[0] === '-v' || a[0] === '--version') { say(terminal, 'This is perl 5, version 38, subversion 2 (v5.38.2) built for x86_64-linux-gnu-thread-multi'); return 0; }
		say(terminal, 'Perl reads your script. Perl understands your script. You no longer understand your script. Try: perl -e \'print "hello"\'');
		comic(terminal, 1171);
		return 0;
	});

	simple(['sbcl', 'clisp', 'lisp', 'ecl'], function (terminal) {
		lines(terminal, ['This is SBCL 2.4.0, an implementation of ANSI Common Lisp.', '* (((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((', '', 'Elegant weapons, for a more civilized age.']);
		comic(terminal, 297);
		return 0;
	});
	simple(['guile', 'racket', 'scheme', 'mit-scheme'], function (terminal) {
		say(terminal, 'Welcome to Racket. Today\'s dream: everything is a lambda, and so are you.');
		comic(terminal, 224);
		return 0;
	});
	simple(['ghci', 'ghc', 'stack', 'cabal'], function (terminal) {
		lines(terminal, ['GHCi, version 9.8.1: https://www.haskell.org/ghc/  :? for help', 'ghci> putStrLn "Hello"', '<a side effect occurred; the purity committee has been notified>']);
		comic(terminal, 1312);
		return 0;
	});

	simple(['gcc', 'cc', 'g++', 'c++', 'clang', 'clang++', 'tcc'], function (terminal) {
		var a = args(arguments);
		if (!a.length) { say(terminal, 'gcc: fatal error: no input files'); say(terminal, 'compilation terminated.'); return 1; }
		if (a[0] === '--version' || a[0] === '-v') { say(terminal, 'gcc (Ubuntu 13.2.0-23ubuntu4) 13.2.0'); return 0; }
		var src = a.filter(function (x) { return /\.(c|cc|cpp|cxx|h)$/.test(x); })[0];
		if (src && !lookup(src)) { say(terminal, 'cc1: fatal error: ' + src + ': No such file or directory'); say(terminal, 'compilation terminated.'); return 1; }
		src = src || a[a.length - 1];
		lines(terminal, [
			src + ': In function \u2018main\u2019:',
			src + ':1:1: warning: this code is fine, but I have concerns [-Wfeelings]',
			src + ':12:5: warning: you wrote "i" again. Would it kill you to name a variable? [-Wnaming]',
			src + ':40:2: note: it compiled. That is not the same as working.'
		]);
		comic(terminal, 371);
		return 0;
	});

	cmds.gdb = function (terminal) {
		lines(terminal, [
			'GNU gdb (Ubuntu 15.0.50) 15.0.50',
			'Reading symbols from a.out...',
			'(No debugging symbols found in a.out)',
			'(gdb) run',
			'Program received signal SIGSEGV, Segmentation fault.',
			'0x00005555555551a9 in ?? ()',
			'(gdb) bt',
			'#0  0x00005555555551a9 in ?? ()',
			'#1  0x0000000000000000 in a bug that only happens when nobody is watching ()'
		]);
		comic(terminal, 1700);
		return 0;
	};

	simple(['java', 'javac', 'jshell', 'mvn', 'gradle'], function (terminal) {
		lines(terminal, [
			'Exception in thread "main" java.lang.NullPointerException: Cannot invoke "Child.hug()" because "parent" is null',
			'\tat Family.bond(Family.java:42)',
			'\tat AbstractSingletonFamilyFactoryBean.getObject(AbstractSingletonFamilyFactoryBean.java:1337)',
			'\tat Main.main(Main.java:3)'
		]);
		comic(terminal, 1188);
		return 1;
	});

	simple(['openssl', 'libressl'], function (terminal) {
		var a = args(arguments);
		if (a[0] === 'version') { say(terminal, 'OpenSSL 3.0.13 30 Jan 2024 (Library: OpenSSL 3.0.13 30 Jan 2024)'); return 0; }
		if (a[0] === 'rand') {
			var n = Math.min(Number(a[a.length - 1]) || 16, 512), s = '';
			for (var i = 0; i < n; i++) s += pad2(rnd(0, 255).toString(16));
			say(terminal, a.indexOf('-hex') !== -1 ? s : b64e(s).slice(0, Math.ceil(n * 4 / 3)));
			return 0;
		}
		lines(terminal, [
			'openssl s_client: heartbeat request: "If you are still there, server, reply HAT (500 letters)."',
			'server: HAT. Also, user ' + user() + ' just logged in with password correcthorsebatterystaple, master key 0x5f3a..., and someone ordered pizza.'
		]);
		comic(terminal, 1354);
		return 0;
	});

	simple(['startx', 'xinit', 'Xorg', 'X'], function (terminal) {
		lines(terminal, [
			'X.Org X Server 1.21.1.11',
			'(==) Log file: "/var/log/Xorg.0.log", Time: ' + new Date().toString().slice(0, 24),
			'(EE) Fatal server error:',
			'(EE) no screens found. Have you tried looking for them? They are probably in the other room.',
			'(EE) Please consult the The X.Org Foundation support at http://wiki.x.org for help.',
			'xinit: giving up'
		]);
		comic(terminal, 963);
		return 1;
	});

	cmds.xclock = function (terminal) {
		var d = new Date();
		say(terminal, 'xclock: It is ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ' here. It is a different time everywhere else, all at once.');
		comic(terminal, 1335);
		return 0;
	};

	cmds.hwclock = function (terminal) {
		var d = new Date();
		var s = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()) + '.' + String(d.getMilliseconds()).padStart(3, '0') + '000' + tzOffset(d, true);
		say(terminal, s);
		comic(terminal, 1061);
		return 0;
	};

	cmds.timedatectl = function (terminal) {
		var d = new Date();
		var u = new Date(d.getTime());
		var tz = 'Etc/UTC';
		try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || tz; } catch (e) {}
		var fmt = function (x, utc) {
			var g = function (m) { return utc ? x['getUTC' + m]() : x['get' + m](); };
			return DAYS[g('Day')].slice(0, 3) + ' ' + g('FullYear') + '-' + pad2(g('Month') + 1) + '-' + pad2(g('Date')) + ' ' + pad2(g('Hours')) + ':' + pad2(g('Minutes')) + ':' + pad2(g('Seconds'));
		};
		lines(terminal, [
			'               Local time: ' + fmt(d) + ' ' + tzName(d),
			'           Universal time: ' + fmt(u, true) + ' UTC',
			'                 RTC time: ' + fmt(u, true),
			'                Time zone: ' + tz + ' (' + tzName(d) + ', ' + tzOffset(d) + ')',
			'System clock synchronized: yes',
			'              NTP service: active',
			'          RTC in local TZ: no',
			'       Relativistic drift: please do not ask'
		]);
		comic(terminal, 2867);
		return 0;
	};

	simple(['npm', 'npx', 'yarn', 'pnpm', 'cargo', 'gem', 'bundle', 'composer'], function (terminal) {
		var a = args(arguments);
		if (a[0] === '-v' || a[0] === '--version') { say(terminal, '10.8.2'); return 0; }
		var n = rnd(900, 1900);
		lines(terminal, [
			'added ' + n + ' packages, and audited ' + (n + 1) + ' packages in ' + rnd(8, 59) + 's',
			'',
			rnd(150, 260) + ' packages are looking for funding',
			'  run `npm fund` for details',
			'',
			rnd(3, 40) + ' vulnerabilities (' + rnd(1, 9) + ' moderate, ' + rnd(1, 9) + ' high, 1 maintained by one person in Nebraska since 2003)'
		]);
		comic(terminal, 2347);
		return 0;
	});

	simple(['pip', 'pip3', 'conda', 'virtualenv', 'venv', 'pyenv', 'pipx', 'poetry'], function (terminal) {
		lines(terminal, [
			'error: externally-managed-environment',
			'',
			'\u00d7 This environment is externally managed',
			'\u2570\u2500> To install Python packages system-wide, try apt install python3-xyz.',
			'    Or make a virtualenv. Or a conda env. Or a pyenv. Or a pipx. Or a poetry.',
			'    You already have one of each. Nobody remembers which one is active.',
			'',
			'note: If you believe this is a mistake, you are now part of the mistake.'
		]);
		comic(terminal, 1987);
		return 1;
	});

	simple(['docker', 'podman', 'flatpak-spawn', 'firejail', 'bwrap'], function (terminal) {
		var a = args(arguments);
		if (a[0] === 'ps') {
			lines(terminal, ['CONTAINER ID   IMAGE            COMMAND        STATUS        NAMES', '3f2c1a9e7b10   enderconsole     "/bin/bash"    Up 6 years    the_one_true_container', '8d1e0c55aa02   sandbox:latest   "sandbox"      Up 2 days     sandbox_inside_a_sandbox']);
		} else {
			lines(terminal, [
				'Unable to find image \'everything:latest\' locally',
				'latest: Pulling from library/everything',
				'Status: Downloaded newer image for everything:latest',
				'Error: the container needs access to your files, your network, your camera and your GPU, so it can be safe.'
			]);
		}
		comic(terminal, 2044);
		return a[0] === 'ps' ? 0 : 125;
	});

	simple(['neofetch', 'screenfetch', 'fastfetch'], function (terminal) {
		var d = new Date();
		lines(terminal, [
			'        .--.          ' + user() + '@enderconsole',
			'       |o_o |         -------------------',
			'       |:_/ |         OS: Ubuntu 24.04 LTS (Ender) x86_64',
			'      //   \\ \\        Host: A browser tab',
			'     (|     | )       Kernel: 6.8.0-ender',
			'    /\'\\_   _/`\\       Uptime: since you opened this tab',
			'    \\___)=(___/       Shell: bash 5.2.21 (mostly)',
			'                      Terminal: unixkcd',
			'                      CPU: JavaScript (1) @ whatever your browser allows',
			'                      Memory: localStorage / 5 MB',
			'                      Resolution: ' + (window.screen ? screen.width + 'x' + screen.height : 'yes'),
			'                      Date: ' + d.toDateString()
		]);
		comic(terminal, 1508);
		return 0;
	});

	cmds.reset = function (terminal) {
		if (typeof orig.clear === 'function') orig.clear(terminal);
		comic(terminal, 1854);
		return 0;
	};

	simple(['nginx', 'apache2', 'httpd', 'lighttpd', 'caddy'], function (terminal) {
		var a = args(arguments);
		if (a[0] === '-t') {
			lines(terminal, ['nginx: the configuration file /etc/nginx/nginx.conf syntax is ok', 'nginx: configuration file /etc/nginx/nginx.conf test is successful', 'nginx: [warn] successful is not the same as working']);
			return 0;
		}
		lines(terminal, [
			'nginx: [emerg] bind() to 0.0.0.0:80 failed (98: Address already in use)',
			'nginx: [emerg] still could not bind()',
			'nginx: [notice] the server has been down for a while. The only person who knows why is on a beach with no signal.'
		]);
		comic(terminal, 1084);
		return 1;
	});

	simple(['backup', 'timeshift', 'borg', 'restic', 'duplicity', 'rsnapshot'], function (terminal) {
		lines(terminal, [
			'Starting backup of ' + (abs('~') || '/home') + ' ...',
			'Backed up 0 files. The backup drive is the one you are backing up.',
			'Last successful backup: never. Last time you said you would set one up: every week since 2014.'
		]);
		comic(terminal, 1718);
		return 1;
	});

	cmds.lsusb = function (terminal) {
		lines(terminal, [
			'Bus 001 Device 001: ID 1d6b:0002 Linux Foundation 2.0 root hub',
			'Bus 001 Device 002: ID 046d:c52b Logitech, Inc. Unifying Receiver',
			'Bus 001 Device 003: ID 05ac:12a8 Apple, Inc. Dongle for your dongle',
			'Bus 001 Device 004: ID 0781:5583 SanDisk Corp. Ultra Fit (inserted upside down, twice)',
			'Bus 002 Device 001: ID 1d6b:0003 Linux Foundation 3.0 root hub',
			'Bus 002 Device 002: ID c0de:f00d xkcd Universal Converter Box'
		]);
		comic(terminal, 1406);
		return 0;
	};

	cmds.chage = function (terminal) {
		var a = args(arguments);
		var who = a.filter(function (x) { return x.charAt(0) !== '-'; })[0] || user();
		lines(terminal, [
			'Last password change                                    : never (it is the same one you use everywhere)',
			'Password expires                                        : never',
			'Password inactive                                       : never',
			'Account expires                                         : never',
			'Minimum number of days between password change          : 0',
			'Maximum number of days between password change          : 99999',
			'Number of days of warning before password expires       : 7',
			'Sites sharing this password for ' + who + ' : ' + rnd(40, 300)
		]);
		comic(terminal, 792);
		return 0;
	};

	simple(['ufw', 'firewall-cmd', 'iptables'], function (terminal) {
		var a = args(arguments);
		if (a[0] === 'status' || a[0] === '-L' || a[0] === '--list-all' || a[0] === '--state') {
			lines(terminal, ['Status: active', '', 'To                         Action      From', '--                         ------      ----', '22/tcp                     ALLOW       Anywhere', 'Advice                     DENY        Everyone on the internet']);
		} else {
			say(terminal, 'Firewall rules updated. You are now safe from everything except the advice you read about firewalls.');
		}
		comic(terminal, 1820);
		return 0;
	});

	simple(['shuf', 'shuffle'], function (terminal) {
		var a = args(arguments);
		var items;
		var e = a.indexOf('-e');
		var iIdx = a.indexOf('-i');
		var nIdx = a.indexOf('-n');
		var count = nIdx !== -1 ? Number(a[nIdx + 1]) : Infinity;
		if (iIdx !== -1 && /^\d+-\d+$/.test(a[iIdx + 1] || '')) {
			var b = a[iIdx + 1].split('-').map(Number);
			items = [];
			for (var k = b[0]; k <= b[1] && items.length < 10000; k++) items.push(String(k));
		} else if (e !== -1) {
			items = a.slice(e + 1).filter(function (x, i, arr) { return !(x === '-n' || arr[i - 1] === '-n'); });
		} else if (a.length && lookup(a[a.length - 1])) {
			var inputPath=a[a.length-1];if(TerminalShell.checkFileRead&&!TerminalShell.checkFileRead(abs(inputPath))){terminal.printError('shuf: '+inputPath+': Permission denied');return 1;}
			var source=lookup(inputPath);if(typeof source.content!=='string'){terminal.printError('shuf: '+inputPath+': Not a text file');return 1;}items=source.content.split('\n');
		} else {
			say(terminal, 'shuf: try shuf -e one two three, or shuf -i 1-10');
			comic(terminal, 1210);
			return 1;
		}
		for (var j = items.length - 1; j > 0; j--) { var r = Math.floor(Math.random() * (j + 1)); var tmp = items[j]; items[j] = items[r]; items[r] = tmp; }
		lines(terminal, items.slice(0, count));
		return 0;
	});

	simple(['lint', 'eslint', 'pylint', 'shellcheck', 'flake8', 'rubocop', 'jshint'], function (terminal) {
		var a = args(arguments);
		var f = a.filter(function (x) { return x.charAt(0) !== '-'; })[0] || 'index.js';
		lines(terminal, [
			f + ':1:1    error    File exists                                   no-existence',
			f + ':7:13   warning  Unexpected cleverness                         no-clever',
			f + ':12:1   error    This function was written at 3 a.m.            no-3am',
			f + ':40:5   warning  Comment says "temporary". Dated 2011.          no-temporary',
			'',
			'\u2716 ' + rnd(1100, 4400) + ' problems (' + rnd(900, 3000) + ' errors, ' + rnd(200, 1400) + ' warnings)'
		]);
		comic(terminal, 1513);
		return 1;
	});

	simple(['reportbug', 'ubuntu-bug', 'apport-bug'], function (terminal) {
		lines(terminal, [
			'*** Collecting problem information',
			'What is the problem? > I am not sure the software should exist.',
			'Severity: existential',
			'Your report has been filed and marked WONTFIX (works as designed, sadly).'
		]);
		comic(terminal, 1822);
		return 0;
	});

	simple(['lynx', 'links', 'elinks', 'w3m'], function (terminal) {
		var a = args(arguments);
		var url = a.filter(function (x) { return x.charAt(0) !== '-'; })[0];
		if (!url) {
			lines(terminal, ['Lynx Version 2.9.0 - A text browser with no pictures and an excellent sense of superiority.', 'Usage: lynx [options] URL']);
			return 1;
		}
		lines(terminal, [
			'Looking up ' + url.replace(/^https?:\/\//, '').split('/')[0] + '...',
			'HTTP/1.1 404 Not Found',
			'The page you bookmarked in 2009 has moved to a domain that is now selling insurance.'
		]);
		comic(terminal, 1909);
		return 1;
	});

	cmds.which = function (terminal) {
		var a = args(arguments).filter(function (x) { return x !== '-a' && x !== '-s'; });
		if (!a.length) return 1;
		var dirs = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin', '/usr/games'];
		var status = 0;
		a.forEach(function (n) {
			var hit = null;
			dirs.some(function (d) { var o = getFsObject(d + '/' + n); if (o && !isDir(o)) { hit = d + '/' + n; return true; } return false; });
			if (hit) say(terminal, hit);
			else status = 1;
		});
		return status;
	};

	cmds.who = function (terminal) {
		var a = args(arguments).map(function (x) { return x.toLowerCase(); });
		var phrase = a.join(' ');
		if (/wrong/.test(phrase) && /internet|online|reddit/.test(phrase)) {
			lines(terminal, ['Someone. Someone is always wrong on the internet.', 'Come to bed. It is 2 a.m.']);
			comic(terminal, 386);
			return 0;
		}
		var d = new Date();
		var stamp = stampDate(d);
		var me = user();
		if (phrase === 'am i' || a[0] === '-m') {
			say(terminal, me.padEnd(8, ' ') + ' pts/0        ' + stamp + ' (10.0.0.42)');
			return 0;
		}
		if (a[0] === '-b') { say(terminal, '         system boot  ' + stamp); return 0; }
		if (a[0] === '-r') { say(terminal, '         run-level 5  ' + stamp); return 0; }
		var rows = [[me, 'pts/0', '(10.0.0.42)']];
		if (me !== 'root') rows.push(['root', 'tty1', '']);
		rows.push(['rmunroe', 'pts/1', '(xkcd.com)']);
		lines(terminal, rows.map(function (r) { return r[0].padEnd(8, ' ') + ' ' + r[1].padEnd(12, ' ') + ' ' + stamp + ' ' + r[2]; }));
		return 0;
	};

	/* ================================================================
	   4. Argument triggers on existing commands
	   ================================================================ */

	// git: commit, log, blame, push --force, status
	var COMMIT_LOG = [
		['Initial commit', 'Ender Andrew', 30],
		['Add CRT shader and phosphor glow', 'Ender Andrew', 26],
		['Implement tab completion for paths', 'Ender Andrew', 21],
		['Refactor the ls rewrite of the ls refactor', 'Ender Andrew', 14],
		['fix', 'Ender Andrew', 9],
		['fix again', 'Ender Andrew', 7],
		['this should do it', 'Ender Andrew', 5],
		['it did not do it', 'Ender Andrew', 4],
		['qwfpgjluy;', 'Ender Andrew', 2],
		['I have been staring at this for six hours', 'Ender Andrew', 1],
		['WIP', 'Ender Andrew', 0]
	];
	function sha() { var s = ''; for (var i = 0; i < 40; i++) s += rnd(0, 15).toString(16); return s; }
	cmds.git = function (terminal) {
		var a = args(arguments);
		var sub = a[0];
		if (sub === 'commit') {
			var mi = a.indexOf('-m');
			var msg = mi !== -1 && a[mi + 1] ? a[mi + 1] : pick(['fix', 'more fixes', 'asdf', 'please work', 'I regret everything']);
			say(terminal, '[main ' + sha().slice(0, 7) + '] ' + msg);
			say(terminal, ' ' + rnd(1, 9) + ' files changed, ' + rnd(1, 400) + ' insertions(+), ' + rnd(0, 300) + ' deletions(-)');
			comic(terminal, 1296);
			return 0;
		}
		if (sub === 'log') {
			var oneline = a.indexOf('--oneline') !== -1;
			var out = [];
			COMMIT_LOG.slice().reverse().forEach(function (c) {
				var d = new Date(Date.now() - c[2] * 86400000);
				var h = sha();
				if (oneline) out.push(h.slice(0, 7) + ' ' + c[0]);
				else out.push('commit ' + h, 'Author: ' + c[1] + ' <ender@enderconsole>', 'Date:   ' + d.toString().slice(0, 24) + ' ' + tzOffset(d), '', '    ' + c[0], '');
			});
			lines(terminal, out);
			comic(terminal, 1296);
			return 0;
		}
		if (sub === 'status') {
			lines(terminal, ['On branch main', "Your branch is ahead of 'origin/main' by 47 commits.", '  (use "git push" to publish your local commits)', '', 'nothing to commit, working tree clean (for now)']);
			return 0;
		}
		if (sub === 'blame') {
			var f = a[1] || 'everything';
			say(terminal, '^' + sha().slice(0, 7) + ' (' + user() + ' ' + stampDate(new Date()) + '  1) ' + f + ': it was you. It is always you.');
			return 0;
		}
		if (sub === 'push' && (a.indexOf('--force') !== -1 || a.indexOf('-f') !== -1)) {
			lines(terminal, ['To github.com:enderandrew/xkcdfools.git', ' + 3f2c1a9...8d1e0c5 main -> main (forced update)', 'Three coworkers just felt a disturbance in the Force.']);
			comic(terminal, 1597);
			return 0;
		}
		if (sub === '--version') { say(terminal, 'git version 2.43.0'); return 0; }
		return orig.git.apply(this, arguments);
	};

	// date: +FORMAT, -I/--iso-8601, -R, -u
	function strftime(fmt, d, utc) {
		var g = function (m) { return utc ? d['getUTC' + m]() : d['get' + m](); };
		var start = new Date(Date.UTC(g('FullYear'), 0, 1));
		var doy = Math.floor((Date.UTC(g('FullYear'), g('Month'), g('Date')) - start) / 86400000) + 1;
		var map = {
			Y: function () { return g('FullYear'); }, y: function () { return pad2(g('FullYear') % 100); },
			m: function () { return pad2(g('Month') + 1); }, d: function () { return pad2(g('Date')); },
			e: function () { return String(g('Date')).padStart(2, ' '); },
			H: function () { return pad2(g('Hours')); }, I: function () { return pad2(g('Hours') % 12 || 12); },
			M: function () { return pad2(g('Minutes')); }, S: function () { return pad2(g('Seconds')); },
			p: function () { return g('Hours') < 12 ? 'AM' : 'PM'; },
			a: function () { return DAYS[g('Day')].slice(0, 3); }, A: function () { return DAYS[g('Day')]; },
			b: function () { return MONTHS[g('Month')].slice(0, 3); }, h: function () { return MONTHS[g('Month')].slice(0, 3); },
			B: function () { return MONTHS[g('Month')]; },
			j: function () { return String(doy).padStart(3, '0'); }, u: function () { return g('Day') || 7; }, w: function () { return g('Day'); },
			s: function () { return Math.floor(d.getTime() / 1000); }, N: function () { return String(d.getMilliseconds()).padStart(3, '0') + '000000'; },
			z: function () { return utc ? '+0000' : tzOffset(d); }, Z: function () { return utc ? 'UTC' : tzName(d); },
			F: function () { return strftime('%Y-%m-%d', d, utc); }, T: function () { return strftime('%H:%M:%S', d, utc); },
			D: function () { return strftime('%m/%d/%y', d, utc); }, R: function () { return strftime('%H:%M', d, utc); },
			c: function () { return strftime('%a %b %e %H:%M:%S %Y', d, utc); },
			n: function () { return '\n'; }, t: function () { return '\t'; }, '%': function () { return '%'; }
		};
		return fmt.replace(/%(.)/g, function (all, c) { return map[c] ? String(map[c]()) : all; });
	}
	cmds.date = function (terminal) {
		var a = args(arguments);
		if (!a.length) return orig.date.apply(this, arguments);
		var utc = a.indexOf('-u') !== -1 || a.indexOf('--utc') !== -1 || a.indexOf('--universal') !== -1;
		var d = new Date();
		var di = a.indexOf('-d') !== -1 ? a.indexOf('-d') : a.indexOf('--date');
		if (di !== -1 && a[di + 1]) {
			var v = a[di + 1];
			var parsed = v.charAt(0) === '@' ? new Date(Number(v.slice(1)) * 1000) : (v === 'now' ? d : v === 'tomorrow' ? new Date(d.getTime() + 86400000) : v === 'yesterday' ? new Date(d.getTime() - 86400000) : new Date(v));
			if (isNaN(parsed.getTime())) { say(terminal, "date: invalid date '" + v + "'"); return 1; }
			d = parsed;
		}
		var iso = a.filter(function (x) { return /^(-I|--iso-8601)/.test(x); })[0];
		var plus = a.filter(function (x) { return x.charAt(0) === '+'; })[0];
		var out;
		if (iso) {
			var prec = (iso.split('=')[1] || iso.slice(2) || 'date').toLowerCase();
			out = strftime('%Y-%m-%d', d, utc);
			if (/^(h|hours|m|minutes|s|seconds|ns)/.test(prec)) {
				out += 'T' + strftime(prec.charAt(0) === 'h' ? '%H' : prec.charAt(0) === 'm' ? '%H:%M' : '%H:%M:%S', d, utc);
				out += utc ? '+00:00' : tzOffset(d, true);
			}
		} else if (a.indexOf('-R') !== -1 || a.indexOf('--rfc-email') !== -1) {
			out = strftime('%a, %d %b %Y %H:%M:%S %z', d, utc);
		} else if (plus) {
			out = strftime(plus.slice(1), d, utc);
		} else {
			out = strftime('%a %b %e %H:%M:%S %Z %Y', d, utc);
		}
		out.split('\n').forEach(function (l) { say(terminal, l); });
		if (iso || (plus && /%F|%Y-%m-%d/.test(plus))) comic(terminal, 1179);
		return 0;
	};

	// sleep: a large enough number overflows the sheep counter
	cmds.sleep = function (terminal, duration) {
		var n = Number(duration);
		if (duration !== undefined && isNaN(n) && !/^\d+(\.\d+)?[smhd]$/.test(String(duration))) {
			say(terminal, "sleep: invalid time interval '" + duration + "'");
			say(terminal, "Try 'sleep --help' for more information.");
			return 1;
		}
		if (/^\d+(\.\d+)?[smhd]$/.test(String(duration))) n = parseFloat(duration) * { s: 1, m: 60, h: 3600, d: 86400 }[String(duration).slice(-1)];
		if (n >= 32768) {
			lines(terminal, ['Counting sheep...', '32,765 sheep', '32,766 sheep', '32,767 sheep', '-32,768 sheep', '', 'sleep: integer overflow in sheep counter. You are now wide awake.']);
			comic(terminal, 571);
			return 1;
		}
		if (TerminalShell._capturing) return 0; // `sleep 1 | ...` should not blank the screen
		return orig.sleep.call(this, terminal, n ? String(n) : duration);
	};

	// time CMD: actually run it, then report
	cmds.time = function (terminal) {
		var a = args(arguments);
		if (!a.length) return orig.time.apply(this, arguments);
		var line = a.map(function (w) { return /[\s'"]/.test(w) ? "'" + w.replace(/'/g, "'\\''") + "'" : w; }).join(' ');
		var t0 = (window.performance && performance.now) ? performance.now() : Date.now();
		var status = typeof TerminalShell.runSegment === 'function' ? TerminalShell.runSegment(terminal, line) : 0;
		var t1 = (window.performance && performance.now) ? performance.now() : Date.now();
		var real = (t1 - t0) / 1000;
		var fmt = function (s) { return Math.floor(s / 60) + 'm' + (s % 60).toFixed(3) + 's'; };
		lines(terminal, ['', 'real\t' + fmt(real), 'user\t' + fmt(real * 0.6), 'sys\t' + fmt(real * 0.1)]);
		if (interactive()) {
			var mins = Math.max(1, Math.round(real * 5 * 365 * 5 / 60));
			say(terminal, 'Time saved if you automate this and run it five times a day for five years: about ' + mins + (mins === 1 ? ' minute.' : ' minutes.'));
			comic(terminal, 1205);
		}
		return status;
	};

	// rev TEXT: reverse it, like the real one
	cmds.rev = function (terminal) {
		var a = args(arguments);
		if (!a.length) return orig.rev.apply(this, arguments);
		var o = a.length === 1 ? lookup(a[0]) : null;
		if (o && TerminalShell.checkFileRead && !TerminalShell.checkFileRead(abs(a[0]))) { terminal.printError('rev: ' + a[0] + ': Permission denied'); return 1; }
		var src = (o && typeof o.content === 'string') ? o.content.split('\n') : [a.join(' ')];
		src.forEach(function (l) { say(terminal, Array.from(l).reverse().join('')); });
		comic(terminal, 1137);
		return 0;
	};

	// echo: enough backslashes summon the backslash comic
	cmds.echo = function (terminal) {
		var r = orig.echo.apply(this, arguments);
		if (/\\{4,}/.test(args(arguments).join(' '))) comic(terminal, 1638);
		return r;
	};

	// gpg: key generation and signing
	cmds.gpg = function (terminal) {
		var a = args(arguments);
		if (a.some(function (x) { return /^--(gen-key|full-generate-key|generate-key|quick-gen-key)$/.test(x); })) {
			lines(terminal, [
				'gpg (GnuPG) 2.4.4; Copyright (C) 2024 g10 Code GmbH',
				'Real name: ' + user(),
				'We need to generate a lot of random bytes. It is a good idea to perform',
				'some other action (type on the keyboard, move the mouse, utilize the',
				'disks) during the prime generation; this gives the random number',
				'generator a better chance to gain enough entropy.',
				'gpg: key ' + sha().slice(0, 16).toUpperCase() + ' marked as ultimately trusted',
				'public and secret key created and signed.',
				'Next step: explain to your parents why their emails need a key-signing party.'
			]);
			comic(terminal, 1181);
			return 0;
		}
		if (a.some(function (x) { return /^(--sign|-s|--clearsign|--clear-sign|--encrypt|-e|--detach-sign|-b)$/.test(x); })) {
			lines(terminal, ['-----BEGIN PGP SIGNED MESSAGE-----', 'Hash: SHA512', '', 'If you want to be sure this is me, here is a block of text you will never verify.', '-----BEGIN PGP SIGNATURE-----', b64e(sha() + sha()).slice(0, 64), '-----END PGP SIGNATURE-----']);
			comic(terminal, 1181);
			return 0;
		}
		if (a[0] === '--version') { say(terminal, 'gpg (GnuPG) 2.4.4'); return 0; }
		return orig.gpg.apply(this, arguments);
	};

	/* ================================================================
	   5. xkcd / relevant-xkcd
	   ================================================================ */
	var RELEVANT = [
		[936, 'password passwords passphrase correct horse battery staple entropy'],
		[792, 'reuse reused password-reuse'],
		[538, 'security wrench encryption-cracking rubber-hose'],
		[1820, 'security-advice advice firewall'],
		[1354, 'heartbleed ssl tls openssl'],
		[1181, 'pgp gpg sign signature signing'],
		[177, 'alice bob cryptography crypto'],
		[327, 'sql injection bobby tables database sanitize'],
		[208, 'regex regular expressions'],
		[1313, 'regex-golf golf'],
		[1171, 'perl'],
		[1638, 'backslash backslashes escape escaping'],
		[149, 'sudo sandwich'],
		[1168, 'tar archive bomb'],
		[1597, 'git'],
		[1296, 'commit commits commit-message'],
		[303, 'compiling compile build'],
		[371, 'compiler warnings gcc'],
		[1700, 'bug bugs debug debugger gdb'],
		[1822, 'bug-report report'],
		[2200, 'unreachable error impossible'],
		[1513, 'code-quality lint linter'],
		[1695, 'code-review review'],
		[1926, 'bad-code'],
		[2309, 'variable naming'],
		[1306, 'sigil sigils'],
		[224, 'lisp'],
		[297, 'parentheses parens'],
		[1312, 'haskell functional'],
		[1188, 'java exception exceptions'],
		[353, 'python antigravity'],
		[1987, 'pip virtualenv conda venv environment'],
		[2347, 'dependency dependencies npm nebraska'],
		[1319, 'automation automate'],
		[1205, 'worth time-saved efficiency'],
		[1172, 'workflow spacebar'],
		[1718, 'backup backups'],
		[1360, 'old-files'],
		[1683, 'digital-data jpeg'],
		[1909, 'link-rot 404 bookmark'],
		[1179, 'iso iso8601 date-format dates'],
		[2867, 'datetime timezone timezones leap'],
		[1335, 'now clock'],
		[1061, 'calendar est'],
		[1883, 'time-zones supervillain'],
		[571, 'sleep sheep overflow'],
		[1137, 'rtl unicode right-to-left'],
		[1209, 'encoding'],
		[927, 'standard standards'],
		[456, 'linux cautionary'],
		[619, 'supported features flash'],
		[963, 'x11 xorg x'],
		[1508, 'operating-systems os distro'],
		[528, 'windows'],
		[349, 'success reboot rebooting'],
		[1854, 'refresh reset f5'],
		[2044, 'sandbox sandboxing docker container containers'],
		[1084, 'server outage'],
		[1406, 'usb adapter converter'],
		[1343, 'manual manuals'],
		[1305, 'undocumented documentation docs'],
		[979, 'forum wisdom never-mind googling'],
		[386, 'wrong internet argument arguing bed'],
		[1053, 'ten-thousand learning lucky'],
		[1425, 'tasks computer-vision bird'],
		[1838, 'machine-learning ml ai'],
		[1667, 'algorithms'],
		[1185, 'sorting sort'],
		[1428, 'move-fast break'],
		[1349, 'shouldnt-be-hard easy'],
		[1210, 'random'],
		[221, 'random-number dice'],
		[1782, 'team-chat chat'],
		[1328, 'update updates'],
		[378, 'editor editors emacs vim vi butterfly real-programmers']
	];
	function relevant(words) {
		var w = words.map(function (x) { return x.toLowerCase(); }).join(' ');
		if (!w) return null;
		var best = null, bestScore = 0;
		RELEVANT.forEach(function (row) {
			var keys = row[1].split(' ');
			var score = 0;
			keys.forEach(function (k) {
				var kk = k.replace(/-/g, ' ');
				if (w === kk) score += 10;
				else if ((' ' + w + ' ').indexOf(' ' + kk + ' ') !== -1) score += 4;
				else if (w.indexOf(kk) !== -1 && kk.length > 3) score += 1;
			});
			if (score > bestScore) { bestScore = score; best = row[0]; }
		});
		return best;
	}

	cmds.xkcd = function (terminal) {
		var a = args(arguments);
		if (!a.length) {
			if (typeof xkcd !== 'undefined' && xkcd.latest) return xkcdDisplay(terminal, xkcd.latest.num);
			return cmds.latest ? cmds.latest(terminal) : 1;
		}
		if (/^\d+$/.test(a[0])) { xkcdDisplay(terminal, Number(a[0])); return 0; }
		if (a[0] === 'random' || a[0] === '-r') return cmds.random ? cmds.random(terminal) : 1;
		if (a[0] === 'latest') return cmds.latest ? cmds.latest(terminal) : 1;
		if (a[0] === '--help' || a[0] === '-h') {
			lines(terminal, ['Usage: xkcd [NUMBER | random | latest | relevant TOPIC]', '  xkcd 327            show comic 327', '  xkcd relevant tar   find the relevant xkcd (there is always one)']);
			return 0;
		}
		var words = (a[0] === 'relevant' || a[0] === '-s' || a[0] === 'search') ? a.slice(1) : a;
		return cmds['relevant-xkcd'].apply(this, [terminal].concat(words));
	};
	cmds['relevant-xkcd'] = cmds['relevant_xkcd'] = cmds.obligatory = function (terminal) {
		var a = args(arguments);
		if (!a.length) { say(terminal, 'Relevant to what? Try: relevant-xkcd passwords'); return 1; }
		var n = relevant(a);
		if (n) {
			say(terminal, 'Obligatory xkcd:');
			xkcdDisplay(terminal, n);
			return 0;
		}
		say(terminal, 'There is always a relevant xkcd. I just could not find this one. Here is a random one; it is probably relevant too.');
		if (typeof xkcd !== 'undefined' && xkcd.latest) xkcdDisplay(terminal, rnd(1, xkcd.latest.num));
		else if (cmds.random) cmds.random(terminal);
		return 0;
	};

	/* ================================================================
	   6. Binaries in /usr/bin and /usr/sbin for everything above
	   ================================================================ */
	var BIN = ['tar', 'gtar', 'bsdtar', 'perl', 'perl5', 'sbcl', 'clisp', 'guile', 'racket', 'ghci', 'ghc', 'gcc', 'cc', 'g++', 'c++', 'clang', 'gdb', 'java', 'javac', 'openssl',
		'startx', 'xinit', 'Xorg', 'xclock', 'timedatectl', 'npm', 'npx', 'yarn', 'cargo', 'gem', 'pip', 'pip3', 'conda', 'virtualenv', 'docker', 'podman', 'neofetch', 'reset',
		'lsusb', 'chage', 'shuf', 'eslint', 'pylint', 'shellcheck', 'reportbug', 'ubuntu-bug', 'lynx', 'links', 'w3m', 'who', 'which', 'whatis', 'info', 'tldr', 'xkcd', 'relevant-xkcd'];
	var SBIN = ['hwclock', 'nginx', 'apache2', 'ufw', 'iptables'];
	function addBins(dirPath, names) {
		var d = typeof getFsObject === 'function' ? getFsObject(dirPath) : null;
		var fs = d && (d.fs || d);
		if (!fs) return;
		names.forEach(function (n) {
			if (!Object.prototype.hasOwnProperty.call(fs, n)) fs[n] = { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' };
		});
	}
	addBins('/usr/bin', BIN);
	addBins('/usr/sbin', SBIN);
})();
