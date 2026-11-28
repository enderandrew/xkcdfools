/*
 * enderos.js — the parts of the Ender console that make it behave like a
 * real Linux box, plus the parody features that need that machinery.
 *
 * Load LAST, after xkcd_cli.js and fs_expansion.js:
 *     <script type="text/javascript" src="enderos.js"></script>
 *
 * Sections, in order:
 *    1. Helpers
 *    2. One working directory (prompt, getPwd, getUsername and ~ derived from it)
 *    3. Ownership and permissions
 *    4. Shell variables, $VAR / ${VAR} / $? / ~ expansion, export & co.
 *    5. Filesystem commands: cd, pwd, ls (incl. -R, piped), find, tree, du, stat, cat
 *    6. System commands backed by /proc and /var/log: dmesg, journalctl,
 *       mount, df, free, uname, last
 *    7. Users: su stack, exit/logout, sudo policy, auth.log, mail
 *    8. Tab completion for paths
 *    9. ssh hosts (wopr, hal, glados) and telnet towel.blinkenlights.nl
 *   10. rm -rf / --no-preserve-root
 *   11. The fork bomb
 *   12. Degauss
 *   13. wall messages from the cast, mesg, wall
 *   14. Persistence: filesystem changes, history and shell state in localStorage
 *
 * Every joke command keeps its joke: where a command now has a real
 * implementation, the bare invocation still prints the original gag after
 * the real output (or, where the two would contradict, keeps the gag for
 * the bare form and gives the real behaviour to the forms with arguments).
 */
(function () {
	'use strict';

	if (typeof TerminalShell === 'undefined' || typeof Filesystem === 'undefined') return;

	var HOST = 'enderconsole';
	var FQDN = 'ender.enderandrew.com';
	var KERNEL = '6.9.1-ender';
	var KVERSION = '#1 SMP PREEMPT_DYNAMIC Thu Apr  1 00:00:00 UTC 2010';
	var DEFAULT_USER = 'ehumperdinck';
	var has = function (o, k) { return o != null && Object.prototype.hasOwnProperty.call(o, k); };
	var cmds = TerminalShell.commands;
	var orig = {};
	['cd', 'pwd', 'ls', 'find', 'tree', 'du', 'stat', 'cat', 'dmesg', 'journalctl', 'mount', 'df', 'free',
	 'last', 'export', 'env', 'printenv', 'set', 'unset', 'su', 'sudo', 'exit', 'logout', 'mail', 'history',
	 'rm', 'ssh', 'telnet', 'uname', 'killall', 'pkill'].forEach(function (n) { orig[n] = cmds[n]; });

	/* ================================================================
	   1. Helpers
	   ================================================================ */

	function args(a) { return Array.prototype.slice.call(a, 1); }

	// Parses "-la", "--max-depth=2", "-n 5" style options.
	//   valued: option letters/names that take a value ('n', 'L', 'max-depth')
	function parseOpts(list, valued) {
		valued = valued || {};
		var flags = {}, values = {}, operands = [], done = false;
		for (var i = 0; i < list.length; i++) {
			var a = list[i];
			if (typeof a !== 'string') continue;
			if (done || a === '-' || a.charAt(0) !== '-') { operands.push(a); continue; }
			if (a === '--') { done = true; continue; }
			if (a.slice(0, 2) === '--') {
				var eq = a.indexOf('=');
				var name = eq === -1 ? a.slice(2) : a.slice(2, eq);
				if (eq !== -1) values[name] = a.slice(eq + 1);
				else if (valued[name] && i + 1 < list.length) values[name] = list[++i];
				else flags[name] = true;
				continue;
			}
			for (var j = 1; j < a.length; j++) {
				var ch = a.charAt(j);
				if (valued[ch]) {
					var rest = a.slice(j + 1);
					values[ch] = rest.length ? rest : list[++i];
					break;
				}
				flags[ch] = true;
			}
		}
		return { flags: flags, values: values, operands: operands };
	}

	function isDirItem(item) { return item === Filesystem || (item && item.type === 'dir' && item.fs); }
	function containerOf(item) { return item === Filesystem ? Filesystem : (item && item.type === 'dir' ? item.fs : null); }
	function entryNames(container, all) {
		return Object.keys(container).filter(function (k) {
			return container[k] && (all || k.charAt(0) !== '.');
		});
	}
	function joinPath(dir, name) { return (dir === '/' ? '' : dir) + '/' + name; }
	function baseName(p) { var s = p.split('/').filter(Boolean); return s.length ? s[s.length - 1] : '/'; }
	function dirName(p) { var s = p.split('/').filter(Boolean); s.pop(); return '/' + s.join('/'); }
	function pad2(n) { return (n < 10 ? '0' : '') + n; }
	var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
	var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
	function ctime(d) {
		d = new Date(d);
		return DAYS[d.getDay()] + ' ' + MONTHS[d.getMonth()] + ' ' + (d.getDate() < 10 ? ' ' : '') + d.getDate() + ' ' +
			pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()) + ' ' + d.getFullYear();
	}
	function text(terminal, line) { terminal.print(DOM.elWith('span', 'text', line === '' ? ' ' : line)); }
	function interactive() { return !TerminalShell._capturing; }
	function sound(file) { try { playSound(new Audio(file)); } catch (e) {} }
	function later(ms, fn) { return setTimeout(fn, ms); }
	function hashStr(s) { return (typeof hashString === 'function') ? hashString(s) : s.length * 2654435761 % 4294967296; }

	// Pretty sizes the way coreutils prints them with -h.
	function human(bytes) {
		var units = ['', 'K', 'M', 'G', 'T', 'P'];
		var i = 0, n = bytes;
		while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
		if (i === 0) return String(Math.round(n));
		return (n < 10 ? (Math.ceil(n * 10) / 10).toFixed(1) : String(Math.ceil(n))) + units[i];
	}

	function readContent(item) {
		if (!item) return null;
		if (typeof item.content === 'string') return item.content;
		if (typeof item.read === 'function' && typeof captureStageOutput === 'function') {
			return captureStageOutput(Terminal, function () { item.read(Terminal); }).stdout.join('\n') + '\n';
		}
		return null;
	}

	// Walks a directory tree. cb(path, item, parentContainer, key, depth)
	// returns false to skip descending into a directory. Guards against
	// alias cycles by tracking the containers on the current branch.
	function walk(startPath, startItem, cb, opts) {
		opts = opts || {};
		var stack = [];
		function visit(path, item, parent, key, depth) {
			var r = cb(path, item, parent, key, depth);
			if (r === false || !isDirItem(item)) return;
			var c = containerOf(item);
			if (stack.indexOf(c) !== -1) return;
			stack.push(c);
			var names = entryNames(c, true);
			if (opts.sort !== false) names.sort();
			names.forEach(function (n) { visit(joinPath(path, n), c[n], c, n, depth + 1); });
			stack.pop();
		}
		visit(startPath, startItem, null, null, 0);
	}

	/* ================================================================
	   2. One working directory
	   ================================================================ */

	// Seed from whatever the legacy prompt says right now (normally "/").
	var initialPath = (function () {
		var p = Terminal.config.prompt || '';
		var a = p.indexOf(':'), b = p.indexOf('$');
		return (a !== -1 && b > a) ? p.slice(a + 1, b) : '/';
	}());
	TerminalShell.cwd = initialPath || '/';
	TerminalShell.oldpwd = null;
	var lastContainer = Filesystem;

	function homeOf(user) {
		if (user === 'root') return '/root';
		var p = '/home/' + user;
		return isDirItem(getFsObject(p)) ? p : '/';
	}
	function currentUser() { return (typeof User !== 'undefined' && User) ? User : DEFAULT_USER; }
	function isRoot() { return currentUser() === 'root' || !!TerminalShell.sudo; }

	// Finds a path for a directory container (legacy code assigns
	// TerminalShell.pwd = SOME_FS directly). Shortest path wins, so
	// /bin beats its /usr/bin alias.
	function pathOfContainer(container) {
		if (container === Filesystem) return '/';
		var found = null;
		walk('/', Filesystem, function (path, item) {
			if (found && path.length >= found.length) return false;
			if (item !== Filesystem && item && item.fs === container) { found = path; return false; }
			if (path.split('/').length > 6) return false;
		});
		return found;
	}

	Object.defineProperty(TerminalShell, 'pwd', {
		configurable: true,
		get: function () {
			var item = getFsObject(TerminalShell.cwd);
			var c = containerOf(item);
			if (c) lastContainer = c;
			return lastContainer; // a deleted cwd keeps listing what was there
		},
		set: function (container) {
			if (!container) return;
			if (containerOf(getFsObject(TerminalShell.cwd)) === container) return;
			var p = pathOfContainer(container);
			if (p) setCwd(p);
			lastContainer = container;
		}
	});

	function setCwd(path) {
		if (path === TerminalShell.cwd) return;
		TerminalShell.oldpwd = TerminalShell.cwd;
		TerminalShell.cwd = path;
	}

	function displayPath(path) {
		var home = homeOf(currentUser());
		if (home !== '/' && path === home) return '~';
		if (home !== '/' && path.indexOf(home + '/') === 0) return '~' + path.slice(home.length);
		return path;
	}

	// The prompt is computed from the user and the working directory. A
	// prompt string assigned by older code ("megan@enderconsole:/home/megan$ ")
	// is read back into that state rather than stored, so the two can't
	// disagree; anything else ("? " for a game) is a plain override.
	var promptOverride = null;
	var SHELL_PROMPT = /^([^\s@]+)@(?:enderconsole|ender)(?:\.enderandrew\.com)?:(.*?)[$#] ?$/;
	function computedPrompt() {
		var u = currentUser();
		return u + '@' + HOST + ':' + displayPath(TerminalShell.cwd) + (u === 'root' ? '# ' : '$ ');
	}
	Object.defineProperty(Terminal.config, 'prompt', {
		configurable: true,
		enumerable: true,
		get: function () { return promptOverride !== null ? promptOverride : computedPrompt(); },
		set: function (v) {
			var m = (typeof v === 'string') ? v.match(SHELL_PROMPT) : null;
			if (!m) { promptOverride = v; return; }
			promptOverride = null;
			if (m[1] && m[1] !== currentUser()) { try { User = m[1]; } catch (e) {} }
			var p = m[2];
			if (p === '~' || p.indexOf('~/') === 0) p = homeOf(currentUser()) + p.slice(1);
			if (p && isDirItem(getFsObject(resolvePathString('/', p)))) setCwd(resolvePathString('/', p));
		}
	});

	window.getPwd = function () { return TerminalShell.cwd; };
	window.getUsername = function () { return currentUser(); };

	// ~ and ~user at the start of any path, for every command that goes
	// through resolvePathString (all of the file commands do).
	var legacyResolve = window.resolvePathString;
	window.resolvePathString = function (currentPath, newPath) {
		newPath = String(newPath == null ? '' : newPath);
		var m = newPath.match(/^~([A-Za-z0-9_.-]*)(?=\/|$)/);
		if (m) {
			var home = m[1] === '' ? homeOf(currentUser()) : (m[1] === 'root' ? '/root' : '/home/' + m[1]);
			newPath = home + newPath.slice(m[0].length);
		}
		return legacyResolve(currentPath || '/', newPath);
	};

	/* ================================================================
	   3. Ownership and permissions
	   ================================================================ */

	// Objects that existed when the page loaded. Anything else was made
	// by someone at the prompt and gets stamped with their ownership.
	var pristine = new WeakSet();
	walk('/', Filesystem, function (p, item) { if (item && typeof item === 'object') pristine.add(item); });

	var SPECIAL = {
		'/etc/shadow': ['root', 'shadow', '0640'],
		'/etc/gshadow': ['root', 'shadow', '0640'],
		'/etc/sudoers': ['root', 'root', '0440'],
		'/root': ['root', 'root', '0700'],
		'/tmp': ['root', 'root', '1777'],
		'/var/tmp': ['root', 'root', '1777'],
		'/var/log/auth.log': ['syslog', 'adm', '0640'],
		'/var/log/btmp': ['root', 'utmp', '0660'],
		'/var/mail/root': ['root', 'mail', '0600']
	};
	Object.keys(SPECIAL).forEach(function (p) {
		var item = getFsObject(p);
		if (item && typeof item === 'object' && item !== Filesystem) {
			if (!item.owner) item.owner = SPECIAL[p][0];
			if (!item.group) item.group = SPECIAL[p][1];
			item.mode = SPECIAL[p][2];
		}
	});
	var mailbox = getFsObject('/var/mail/ehumperdinck');
	if (mailbox && !mailbox.owner) { mailbox.owner = DEFAULT_USER; mailbox.group = 'mail'; mailbox.mode = '0660'; }

	var rootMeta = {owner:'root',group:'root',mode:'0755'};
	function attributes(item) { return item===Filesystem?rootMeta:item; }
	function ownerOf(item) { item=attributes(item);return (item && item.owner) || 'root'; }
	function groupOf(item) { item=attributes(item);return (item && item.group) || 'root'; }
	function modeOf(item) {
		if (item===Filesystem) return parseInt(rootMeta.mode,8);
		if (item && item.mode) return parseInt(item.mode, 8);
		if (item === Filesystem || (item && item.type === 'dir')) return parseInt('755', 8);
		if (item && (item.type === 'link' || item.type === 'symlink')) return parseInt('777', 8);
		if (item && item.type === 'exec') {
			return (item.permissions && item.permissions.charAt(2) === 's') ? parseInt('4755', 8) : parseInt('755', 8);
		}
		return parseInt('644', 8);
	}
	function groupsOf(user) {
		var out = [];
		try {
			var g = UserGroups.primaryFor(user);
			if (g && g.name) out.push(g.name);
			(UserGroups.supplementaryFor(user) || []).forEach(function (s) { out.push(typeof s === 'string' ? s : s.name); });
		} catch (e) {}
		if (user === 'root') out.push('root');
		return out;
	}
	// bit: 4 read, 2 write, 1 execute/search
	function canAccess(item, bit) {
		if (isRoot()) return true;
		var mode = modeOf(item);
		var user = currentUser();
		if (ownerOf(item) === user) return (((mode >> 6) & bit) === bit);
		if (groupsOf(user).indexOf(groupOf(item)) !== -1) return (((mode >> 3) & bit) === bit);
		return (mode & bit) === bit;
	}
	function typeChar(item) {
		if (isDirItem(item)) return 'd';
		if (item && (item.type === 'link' || item.type === 'symlink')) return 'l';
		if (item && /^\/dev\//.test(item._devPath || '')) return 'c';
		return '-';
	}
	function permString(item) {
		var m = modeOf(item);
		var s = typeChar(item);
		var rwx = 'rwxrwxrwx';
		for (var i = 8; i >= 0; i--) s += (m & (1 << i)) ? rwx.charAt(8 - i) : '-';
		s = s.split('');
		if (m & parseInt('4000', 8)) s[3] = (s[3] === 'x') ? 's' : 'S';
		if (m & parseInt('2000', 8)) s[6] = (s[6] === 'x') ? 's' : 'S';
		if (m & parseInt('1000', 8)) s[9] = (s[9] === 'x') ? 't' : 'T';
		return s.join('');
	}
	function octal(item) { var o = modeOf(item).toString(8); while (o.length < 4) o = '0' + o; return o; }

	// Checks every directory on the way to a path for search (x) rights.
	function traversable(absPath) {
		try { resolveVFS(absPath, true, true); return true; } catch(e) { return false; }
	}
	/* Phase 2: one path resolver and mutation API. Directory entries are
	 * separate from their wrapper metadata (dirFile().fs). Legacy readers
	 * keep their object interface; only Unix symlinks are followed here. */
	var umask = 18; // 0022
	['null','zero','full','random','urandom','tty','console','stdin','stdout','stderr'].forEach(function(n){var it=getFsObject('/dev/'+n);if(it){it._devPath='/dev/'+n;it.mode='0666';}});
	var fsDirty = true;
	var needsCheckpoint = false, journal = [], checkpoint = {version:2,del:[],ops:[],set:[],metadata:[]};
	var linkCounts=null;
	function dirty(item, operation) {
		fsDirty = true; linkCounts=null;
		if(item) attributes(item)._vfsTouched = true;
		if(operation && !needsCheckpoint) journal.push(operation);
		else if(!operation) needsCheckpoint=true;
		if(typeof persist!=='undefined'&&persist.ready)persist.schedule();
	}
	function recordAttributes(item) {
		var a=attributes(item);
		return {owner:ownerOf(item),group:groupOf(item),mode:modeText(modeOf(item)),mtime:a._mtime?+a._mtime:null};
	}
	function putRecord(path,item) {
		// Callback-backed copies still need the compatibility snapshot path.
		if(typeof item.read==='function'||item.type==='exec'||Object.getOwnPropertyDescriptor(item,'content')?.get)return null;
		var kind=isDirItem(item)?'d':item.type==='symlink'?'s':item.type==='link'?'l':'f';
		return Object.assign({op:'put',path:path,kind:kind,content:kind==='f'?(ownText(item)||''):undefined,target:item.target,url:item.url},recordAttributes(item));
	}
	function metaRecord(path,item,withContent) {
		return Object.assign({op:'update',path:path,content:withContent?ownText(item):undefined},recordAttributes(item));
	}
	function failFS(message) { var e = new Error(message); e.vfs = true; throw e; }
	function effectiveUser() { return isRoot() ? 'root' : currentUser(); }
	function primaryGroup(u) { var g = UserGroups.primaryFor(u); return g ? g.name : u; }
	function absolute(p) { return resolvePathString(TerminalShell.cwd, p); }
	function resolveVFS(path, follow, check) {
		var p = absolute(path), hops = 0;
		while (true) {
			var parts = p.split('/').filter(Boolean), item = Filesystem, parent = null, name = '', at = '/', restart = false;
			for (var i = 0; i < parts.length; i++) {
				if (!isDirItem(item)) failFS('Not a directory');
				if (check && !canAccess(item, 1)) failFS('Permission denied');
				parent = containerOf(item); name = parts[i];
				item = has(parent, name) ? parent[name] : null;
				var next = joinPath(at, name);
				if (!item) {
					if (i !== parts.length - 1) failFS('No such file or directory');
					return { item: null, dir: parent, name: name, path: next };
				}
				if (item.type === 'symlink' && (follow !== false || i < parts.length - 1)) {
					if (++hops > 40) failFS('Too many levels of symbolic links');
					p = legacyResolve(at, item.target + (i + 1 < parts.length ? '/' + parts.slice(i + 1).join('/') : ''));
					restart = true; break;
				}
				at = next;
			}
			if (!restart) return { item: item, dir: parent, name: name, path: at };
		}
	}
	function canResolve(path,follow) {try{resolveVFS(path,follow,true);return true;}catch(e){return false;}}
	function resolveQuiet(path, follow) { try { return resolveVFS(path, follow, false).item; } catch (e) { return null; } }
	window.getFsObject = function (path) { return resolveQuiet(path, true); };
	function requireItem(r) { if (!r.item) failFS('No such file or directory'); return r.item; }
	function writableMount(r) { if ((r.item&&r.item._phase5Managed)||/^\/(proc|sys)(\/|$)/.test(r.path)||(/^\/run\/[^/]+\.pid$/.test(r.path)&&r.item&&r.item._kernelRuntime)) failFS('Read-only file system'); }
	function parentWritable(r, remove) {
		writableMount(r);
		if (!r.dir || !isCreatableEntryName(r.name)) failFS('Invalid argument');
		var parent = requireItem(resolveVFS(dirName(r.path), true, true));
		if (!canAccess(parent, 3)) failFS('Permission denied');
		if (remove && r.item && !isRoot() && (modeOf(parent) & 512) && ownerOf(parent) !== currentUser() && ownerOf(r.item) !== currentUser()) failFS('Operation not permitted');
		return parent;
	}
	function writableFile(r) {
		writableMount(r);
		if (!r.item) { parentWritable(r, false); return; }
		if (isDirItem(r.item)) failFS('Is a directory');
		if (!canAccess(r.item, 2)) failFS('Permission denied');
		if (Object.getOwnPropertyDescriptor(r.item, 'content')?.get) failFS('Read-only file system');
	}
	function modeText(n) { return n.toString(8).padStart(4, '0'); }
	function create(r, item, mode) {
		var parent = parentWritable(r, false), u = effectiveUser();
		item.owner = u; item.group = (modeOf(parent) & 1024) ? groupOf(parent) : primaryGroup(u);
		item.mode = item.type==='symlink'?'0777':modeText(mode & ~umask | (isDirItem(item) && (modeOf(parent) & 1024) ? 1024 : 0));
		item._mtime = new Date(); pristine.add(item); r.dir[r.name] = item; dirty(item,putRecord(r.path,item)); return item;
	}
	function device(r) { return /^\/dev\/(null|zero|full|random|urandom|tty|console|stdin|stdout|stderr)$/.test(r.path) ? baseName(r.path) : null; }
	function modifyTime(item,path,withContent,replaced) { var a=attributes(item);a._mtime = new Date(); delete a._size; dirty(item,replaced?putRecord(path,item):metaRecord(path,item,withContent)); }
	var VFS = window.VFS = {
		resolve: function (p, follow) { return resolveVFS(p, follow, true); },
		stat: function (p, follow) { return requireItem(resolveVFS(p, follow, true)); },
		read: function (p) { var it = this.stat(p); if (isDirItem(it)) failFS('Is a directory'); if (!canAccess(it, 4)) failFS('Permission denied'); return readContent(it); },
		readdir: function (p, all) { var it = this.stat(p); if (!isDirItem(it)) failFS('Not a directory'); if (!canAccess(it, 4)) failFS('Permission denied'); return entryNames(containerOf(it), all); },
		write: function (p, value, append, terminal) {
			var r = resolveVFS(p, true, true), dev = device(r);
			if (dev === 'full') failFS('No space left on device');
			if (dev === 'null' || dev === 'zero') return;
			if (dev === 'tty' || dev === 'console' || dev === 'stdout' || dev === 'stderr') { (terminal || Terminal).printText(String(value)); return; }
			if (dev) failFS('Operation not supported');
			writableFile(r);
			var it = r.item || create(r, {type:'text', content:''}, 438), replaced=false;
			if (it.type === 'link' || it.type === 'exec') { var old = it; it = {type:'text', owner:ownerOf(old), group:groupOf(old), mode:modeText(modeOf(old)), content:''}; r.dir[r.name] = it; pristine.add(it); replaced=true; }
			it.content = append && it.content ? it.content + '\n' + value : String(value);
			modifyTime(it,r.path,true,replaced);
		},
		mkdir: function (p, parents, mode) {
			var path = absolute(p), parts = path.split('/').filter(Boolean), cur = '/';
			if (!parts.length && !parents) failFS('File exists');
			parts.forEach(function (part, i) {
				cur = joinPath(cur, part);
				var r = resolveVFS(cur, true, true);
				if (r.item) { if (!isDirItem(r.item)) failFS('Not a directory'); if (i === parts.length - 1 && !parents) failFS('File exists'); }
				else { if (!parents && i < parts.length - 1) failFS('No such file or directory'); create(r, dirFile(part, {}), mode == null ? 511 : mode); }
			});
		},
		touch: function (p) { var r = resolveVFS(p, true, true); if (r.item) { writableMount(r); if (!canAccess(r.item, 2)) failFS('Permission denied'); if (device(r)) return; if(Object.getOwnPropertyDescriptor(r.item,'content')?.get)failFS('Read-only file system');modifyTime(r.item,r.path,false); } else create(r, {type:'text',content:''}, 438); },
		unlink: function (p, recursive, directoryOnly) {
			var r = resolveVFS(p, false, true), it = requireItem(r); parentWritable(r, true);
			if (directoryOnly && !isDirItem(it)) failFS('Not a directory');
			if (isDirItem(it)) {
				if (!recursive && !directoryOnly) failFS('Is a directory');
				if (directoryOnly && entryNames(containerOf(it), true).length) failFS('Directory not empty');
				// Validate recursively before removing anything; do not follow links.
				if (recursive) walk(r.path, it, function (path, child, parent) { if (parent) parentWritable(resolveVFS(path, false, true), true); });
			}
			delete r.dir[r.name]; dirty(null,{op:'delete',path:r.path});
		},
		rename: function (from, to) {
			var src = resolveVFS(from, false, true), it = requireItem(src), dst = resolveVFS(to, false, true);
			var destDir = resolveQuiet(to, true);
			if (isDirItem(destDir)) dst = resolveVFS(joinPath(absolute(to), src.name), false, true);
			parentWritable(src, true); parentWritable(dst, true);
			if (src.dir === dst.dir && src.name === dst.name) return;
			if (isDirItem(it)) {
				var cycle = false; walk(src.path, it, function (p, child) { if (containerOf(child) === dst.dir) cycle = true; });
				if (cycle) failFS('Cannot move a directory into itself');
			}
			if (dst.item && isDirItem(dst.item) !== isDirItem(it)) failFS('Incompatible file types');
			if (isDirItem(dst.item) && entryNames(containerOf(dst.item), true).length) failFS('Directory not empty');
			if (dst.item === it) return;
			dst.dir[dst.name] = it; delete src.dir[src.name]; dirty(null,{op:'move',from:src.path,path:dst.path});
		},
		copy: function (from, to, recursive, depth) {
			if ((depth || 0) > 80) failFS('Directory nesting too deep');
			var src = resolveVFS(from, true, true), it = requireItem(src), dst = resolveVFS(to, true, true);
			if (!canAccess(it, 4)) failFS('Permission denied');
			if (isDirItem(dst.item) && !depth) dst = resolveVFS(joinPath(dst.path, baseName(absolute(from))), true, true);
			if (dst.item === it) failFS('Source and destination are the same file');
			if (isDirItem(it)) {
				if (!recursive) failFS('Omitting directory');
				if (!canAccess(it, 1)) failFS('Permission denied');
				var cycle = false; walk(src.path, it, function (p, child) { if (containerOf(child) === dst.dir || (dst.item && child === dst.item)) cycle = true; });
				if (cycle) failFS('Cannot copy a directory into itself');
				if (!dst.item) create(dst, dirFile(dst.name, {}), 511);
				else if (!isDirItem(dst.item)) failFS('Not a directory');
				entryNames(containerOf(it), true).forEach(function (n) {
					var child = containerOf(it)[n];
					if (child.type === 'symlink') VFS.symlink(child.target, joinPath(dst.path, n));
					else VFS.copy(joinPath(src.path, n), joinPath(dst.path, n), true, (depth || 0) + 1);
				});
			} else if (typeof it.content === 'string') { if(!dst.item&&!device(dst))create(dst,{type:'text',content:it.content},modeOf(it)&511);else this.write(dst.path,it.content,false); }
			else { writableFile(dst); if (device(dst)) failFS('Operation not supported'); var copy = Object.assign({}, it); delete copy._size; delete copy._mtime; delete copy._vfsTouched; if (dst.item) { copy.owner=ownerOf(dst.item);copy.group=groupOf(dst.item);copy.mode=modeText(modeOf(dst.item));dst.dir[dst.name]=copy;pristine.add(copy);modifyTime(copy,dst.path,true,true); } else create(dst, copy, modeOf(it) & 511); }
		},
		symlink: function (target, path) { var r = resolveVFS(path, false, true); if (r.item) failFS('File exists'); create(r, {type:'symlink',target:String(target)}, 511); },
		link: function (target, path) { var source=resolveVFS(target,false,true), it=requireItem(source),r=resolveVFS(path,false,true); if (isDirItem(it)) failFS('Hard link not allowed for directory');writableMount(source);if(device(source))failFS('Invalid cross-device link'); if(!isRoot()&&ownerOf(it)!==currentUser()&&!canAccess(it,6))failFS('Operation not permitted'); if (r.item) failFS('File exists'); parentWritable(r, false); r.dir[r.name] = it; dirty(null,{op:'link',from:source.path,path:r.path}); },
		chmod: function (p, spec) { var r = resolveVFS(p, true, true), it = requireItem(r); writableMount(r); if (!isRoot() && ownerOf(it) !== currentUser()) failFS('Operation not permitted'); attributes(it).mode=modeText(changeMode(modeOf(it), spec, isDirItem(it))); dirty(it,metaRecord(r.path,it,false)); },
		chown: function (p, owner, group) { var r=resolveVFS(p,true,true), it=requireItem(r); writableMount(r); if (owner && !isRoot()) failFS('Operation not permitted'); if (!isRoot() && (ownerOf(it)!==currentUser() || groupsOf(currentUser()).indexOf(group)===-1)) failFS('Operation not permitted'); if (owner && !UserGroups.passwd()[owner] && !UserGroups.primaryFor(owner)) failFS('Invalid user'); if (group && !knownGroup(group)) failFS('Invalid group'); if(owner) attributes(it).owner=owner; if(group) attributes(it).group=group; dirty(it,metaRecord(r.path,it,false)); }
	};
	function knownGroup(g) { return g === 'root' || gidOfGroup(g) !== 65534 || Object.keys(UserGroups.passwd()).some(function(u){return primaryGroup(u)===g;}); }
	function changeMode(mode, spec, dir) {
		if (/^[0-7]{1,4}$/.test(spec)) return parseInt(spec,8);
		String(spec).split(',').forEach(function (clause) {
			var m=clause.match(/^([ugoa]*)([+=-])([rwxXst]*)$/); if(!m) failFS('Invalid mode');
			var who=m[1]||'a', bits=0, mask=0;
			[['u',6,2048],['g',3,1024],['o',0,512]].forEach(function(w){if(who.indexOf('a')===-1&&who.indexOf(w[0])===-1)return;mask|=7<<w[1];mask|=w[2];var b=(m[3].includes('r')?4:0)|(m[3].includes('w')?2:0)|(m[3].includes('x')||(m[3].includes('X')&&(dir||(mode&73)))?1:0);bits|=b<<w[1];if((w[0]!=='o'&&m[3].includes('s'))||(w[0]==='o'&&m[3].includes('t')))bits|=w[2];});
			if(!m[1]) { bits &= ~umask; mask &= ~umask; }
			mode=m[2]==='='?(mode&~mask)|bits:m[2]==='+'?mode|bits:mode&~bits;
		}); return mode;
	}
	function fsCommand(t, name, operands, action) { var status=0; if(!operands.length){t.printError(name+': missing operand');return 1;} operands.forEach(function(p){try{action(p);}catch(e){if(!e.vfs)throw e;t.printError(name+': '+p+': '+e.message);status=1;}});return status; }
	function installVFSCommands() {
		var jokes={}; ['chmod','chown','chgrp','ln','touch','rmdir','cp','mv','umask','readlink','link','file'].forEach(function(n){jokes[n]=cmds[n];});
		cmds.mkdir=function(t){var o=parseOpts(args(arguments),{m:true,mode:true});return fsCommand(t,'mkdir',o.operands,function(p){var m=o.values.m||o.values.mode; VFS.mkdir(p, o.flags.p||o.flags.parents,m?changeMode(511,m,true):null);});};
		cmds.touch=function(t){var o=parseOpts(args(arguments));if(!o.operands.length||/^(woman|women|man|men|person|partner|self|myself|me|this)$/.test(o.operands[0]))return jokes.touch.apply(this,arguments);return fsCommand(t,'touch',o.operands,function(p){VFS.touch(p);});};
		cmds.rmdir=function(t){var o=parseOpts(args(arguments));if(!o.operands.length)return jokes.rmdir.apply(this,arguments);return fsCommand(t,'rmdir',o.operands,function(p){VFS.unlink(p,false,true);});};
		cmds.cp=cmds.cpio=function(t){var o=parseOpts(args(arguments));t.print('Copy will complete in 15 minutes. I mean 6 days. I mean 30 seconds...');if(o.operands.length!==2){t.printError('cp: expected source and destination');return 1;}return fsCommand(t,'cp',[o.operands[0]],function(p){VFS.copy(p,o.operands[1],o.flags.r||o.flags.R||o.flags.recursive||o.flags.a);});};
		cmds.mv=function(t){var o=parseOpts(args(arguments));t.print("Movin' on up, to the east side...");if(interactive())xkcdDisplay(t,466);if(o.operands.length!==2){t.printError('mv: expected source and destination');return 1;}return fsCommand(t,'mv',[o.operands[0]],function(p){VFS.rename(p,o.operands[1]);});};
		['chmod','chown','chgrp'].forEach(function(n){cmds[n]=function(t){var a=args(arguments);if(!a.length)return jokes[n].apply(this,arguments);var recursive=a[0]==='-R';if(recursive)a.shift();if(a[0]==='--')a.shift();var spec=a.shift();return fsCommand(t,n,a,function(p){function apply(path){if(n==='chmod')VFS.chmod(path,spec);else{var split=spec.split(':');VFS.chown(path,n==='chown'?split[0]:null,n==='chgrp'?spec:(split[1]||null));}} apply(p);if(recursive){var r=VFS.resolve(p);walk(r.path,r.item,function(path,it,parent){if(parent&&it.type!=='symlink')apply(path);});}});};});
		cmds.umask=function(t,v){if(v===undefined){text(t,modeText(umask));return 0;}if(!/^[0-7]{1,4}$/.test(v)||parseInt(v,8)>511){t.printError('umask: invalid mask');return 1;}umask=parseInt(v,8);persist.schedule();return 0;};
		cmds.ln=cmds.link=function(t){var o=parseOpts(args(arguments));if(!o.operands.length)return jokes.ln.apply(this,arguments);if(o.operands.length!==2){t.printError('ln: expected target and link name');return 1;}return fsCommand(t,'ln',[o.operands[1]],function(p){if(isDirItem(resolveQuiet(p,true)))p=joinPath(absolute(p),baseName(o.operands[0]));if(o.flags.s||o.flags.symbolic)VFS.symlink(o.operands[0],p);else VFS.link(o.operands[0],p);});};
		cmds.file=function(t){var o=parseOpts(args(arguments));if(!o.operands.length)return jokes.file.apply(this,arguments);return fsCommand(t,'file',o.operands,function(p){var it=VFS.stat(p,!!o.flags.L);if(it.type==='symlink')text(t,p+': symbolic link to '+it.target);else if(isDirItem(it))text(t,p+': directory');else if(it.type==='link')text(t,p+': web launcher to '+it.url);else{if(!canAccess(it,4))failFS('Permission denied');jokes.file.call(TerminalShell,t,p);}});};
		cmds.readlink=function(t){var o=parseOpts(args(arguments));return fsCommand(t,'readlink',o.operands,function(p){var r=VFS.resolve(p,!!o.flags.f);if(o.flags.f){text(t,r.path);return;}if(!r.item||r.item.type!=='symlink')failFS('Not a symbolic link');text(t,r.item.target);});};
	}

	function stampNewEntries(asUser) {
		var user = asUser || (currentUser() === 'root' || TerminalShell.sudo ? 'root' : currentUser());
		var group = user;
		try { var g = UserGroups.primaryFor(user); if (g && g.name) group = g.name; } catch (e) {}
		walk('/', Filesystem, function (p, item) {
			if(item&&item._kernelRuntime)return false;
			if (!item || typeof item !== 'object' || pristine.has(item)) return;
			if (!item.owner) { item.owner = user; item.group = group; }
			if (!item.mode) item.mode = modeText((isDirItem(item) ? 511 : 438) & ~umask);
			dirty(item);
			if (item._mtime === undefined) item._mtime = new Date(); // created just now
			pristine.add(item); // stamp once
		});
	}

	// Writing anywhere (mkdir, touch, rm, rmdir, mv, `>`) needs write and
	// search permission on the containing directory. resolveParentDir is
	// the one resolver all of those use, so the check lives here.
	var lastResolveError = null;
	var legacyResolveParent = window.resolveParentDir;
	window.resolveParentDir = function(path) {
		lastResolveError = TerminalShell.resolveError = null;
		try { var r=VFS.resolve(path,false); parentWritable(r,true); return {dir:r.dir,name:r.name,absPath:r.path}; }
		catch(e){lastResolveError=TerminalShell.resolveError=e.message;return null;}
	};
	TerminalShell.resolveWriteTarget = function(path) {
		lastResolveError=TerminalShell.resolveError=null;
		try {var r=VFS.resolve(path);writableFile(r);return {dir:r.dir,name:r.name,absPath:r.path};}
		catch(e){lastResolveError=TerminalShell.resolveError=e.message;return null;}
	};
	TerminalShell.checkFileRead = function(path) { try {var it=VFS.stat(path);return canAccess(it,4)&&(!isDirItem(it)||canAccess(it,1));}catch(e){return false;} };

	// The file commands print "No such file or directory" when the
	// resolver returns null; show the real reason when it was permissions.
	var origPrintError = Terminal.printError;
	Terminal.printError = function (msg) {
		var a = Array.prototype.slice.call(arguments);
		if (lastResolveError && typeof msg === 'string' && /: No such file or directory$/.test(msg)) {
			a[0] = msg.replace(/No such file or directory$/, lastResolveError);
		}
		return origPrintError.apply(this, a);
	};

	// Reading file content via cat/head/tail/grep/wc/sort... needs r.
	var legacyFilterInput = window.getFilterInput;
	window.getFilterInput = function (filenameArg) {
		if (filenameArg) {
			var abs = resolvePathString(TerminalShell.cwd, filenameArg);
			var item = getFsObject(abs);
			if (item && (!traversable(abs) || !canAccess(item, 4) || isDirItem(item))) {
				Terminal.printError((TerminalShell._currentCmd || 'sh') + ': ' + filenameArg + ': Permission denied');
				return [];
			}
		}
		return legacyFilterInput.apply(this, arguments);
	};

	/* ================================================================
	   4. Shell variables and expansion
	   ================================================================ */

	var vars = {
		PATH: { value: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games', exported: true },
		TERM: { value: 'vt220', exported: true },
		LANG: { value: 'en_US.UTF-8', exported: true },
		SHELL: { value: '/bin/bash', exported: true },
		EDITOR: { value: 'nano', exported: true },
		PAGER: { value: 'less', exported: true },
		HISTSIZE: { value: '1000', exported: false },
		HISTFILE: { value: '~/.bash_history', exported: false },
		PS1: { value: '\\u@\\h:\\w\\$ ', exported: false },
		BASH_VERSION: { value: '5.2.21(1)-release', exported: false },
		HOSTTYPE: { value: 'x86_64', exported: false },
		OSTYPE: { value: 'linux-gnu', exported: false }
	};
	var DEFAULT_VAR_NAMES = Object.keys(vars).reduce(function (o, k) { o[k] = vars[k].value + '|' + vars[k].exported; return o; }, {});
	var startTime = Date.now();
	var suStack = [];
	var DYNAMIC = {
		USER: function () { return currentUser(); },
		LOGNAME: function () { return currentUser(); },
		HOME: function () { return homeOf(currentUser()); },
		PWD: function () { return TerminalShell.cwd; },
		OLDPWD: function () { return TerminalShell.oldpwd; },
		MAIL: function () { return '/var/mail/' + currentUser(); },
		SHLVL: function () { return String(suStack.length + 1); },
		HOSTNAME: function () { return HOST; },
		UID: function () { return String(uidOf(currentUser())); },
		EUID: function () { return String(isRoot() ? 0 : uidOf(currentUser())); },
		RANDOM: function () { return String(Math.floor(Math.random() * 32768)); },
		SECONDS: function () { return String(Math.floor((Date.now() - startTime) / 1000)); }
	};
	var DYNAMIC_EXPORTED = { USER: 1, LOGNAME: 1, HOME: 1, PWD: 1, OLDPWD: 1, MAIL: 1, SHLVL: 1 };
	function uidOf(user) {
		if (user === 'root') return 0;
		try { var pw = UserGroups.passwd()[user]; if (pw) return pw.uid; } catch (e) {}
		return 65534;
	}
	function getVar(name) {
		if (has(vars, name)) return vars[name].value;
		if (has(DYNAMIC, name)) { var v = DYNAMIC[name](); return v == null ? null : v; }
		return null;
	}
	function setVar(name, value, exported) {
		if (has(DYNAMIC, name) && name !== 'PWD' && name !== 'OLDPWD') {
			// USER/HOME etc. follow the session; assigning just shadows them.
		}
		var v = has(vars, name) ? vars[name] : (vars[name] = { value: '', exported: false });
		if (value !== undefined) v.value = value;
		if (exported !== undefined) v.exported = exported;
		if (name === 'PWD' || name === 'OLDPWD') delete vars[name]; // read-only in spirit
		persist.schedule();
	}
	function allVars(exportedOnly) {
		var out = {};
		Object.keys(DYNAMIC).forEach(function (k) {
			if (exportedOnly && !DYNAMIC_EXPORTED[k]) return;
			var v = DYNAMIC[k]();
			if (v != null) out[k] = v;
		});
		Object.keys(vars).forEach(function (k) { if (!exportedOnly || vars[k].exported) out[k] = vars[k].value; });
		return out;
	}
	TerminalShell.getVar = getVar;
	TerminalShell.vars = vars;

	function special(name) {
		switch (name) {
			case '?': return String(TerminalShell.lastStatus || 0);
			case '$': return '31337';
			case '!': return shell3 ? shell3.position(name) : '';
			case '0': case '#': case '@': case '*': return shell3 ? shell3.position(name) : name==='0'?'-bash':'0';
			case '-': return 'himBHs';
			case '_': return TerminalShell._lastArg || '';
		}
		return shell3 && /^\d+$/.test(name) ? shell3.position(name) : null;
	}

	// Escapes text produced by an expansion so the tokenizer and the
	// pipe/redirect splitters treat it as plain characters. Spaces stay
	// unescaped outside quotes, so values word-split as they do in bash.
	function protect(value, inDouble) {
		return String(value).replace(inDouble ? /["\\$`]/g : /["'\\|&;<>$`#]/g, '\\$&');
	}

	function expandVars(input) {
		var out = '';
		var inDouble = false, inSingle = false;
		var wordStart = true;
		for (var i = 0; i < input.length; i++) {
			var c = input.charAt(i);
			if (inSingle) { out += c; if (c === "'") inSingle = false; continue; }
			if (c === '\\' && i + 1 < input.length) { out += c + input.charAt(i + 1); i++; wordStart = false; continue; }
			if (c === '"') { inDouble = !inDouble; out += c; wordStart = false; continue; }
			if (c === "'" && !inDouble && input.indexOf("'", i + 1) !== -1) { inSingle = true; out += c; wordStart = false; continue; }
			if (c === '~' && wordStart && !inDouble) {
				var m = input.slice(i).match(/^~([A-Za-z0-9_.+-]*)(?=[\/\s]|$)/);
				if (m) {
					var who = m[1], home = null;
					if (who === '') home = homeOf(currentUser());
					else if (who === '+') home = TerminalShell.cwd;
					else if (who === '-') home = TerminalShell.oldpwd;
					else if (who === 'root') home = '/root';
					else if (isDirItem(getFsObject('/home/' + who))) home = '/home/' + who;
					if (home) { out += protect(home, false); i += m[0].length - 1; wordStart = false; continue; }
				}
			}
			if (c === '$' && i + 1 < input.length) {
				var rest = input.slice(i + 1);
				var mm;
				if ((mm = rest.match(/^\{#([A-Za-z_][A-Za-z0-9_]*)\}/))) {
					out += String((getVar(mm[1]) || '').length);
					i += mm[0].length; wordStart = false; continue;
				}
				if ((mm = rest.match(/^\{([A-Za-z_][A-Za-z0-9_]*)(?::?([-=+?])([^}]*))?\}/))) {
					var val = getVar(mm[1]);
					var op = mm[2], word = mm[3];
					if (op === '-' && !val) val = word;
					else if (op === '=' && !val) { val = word; setVar(mm[1], word); }
					else if (op === '+') val = val ? word : '';
					else if (op === '?' && !val) { TerminalShell._expandError = '-bash: ' + mm[1] + ': ' + (word || 'parameter null or not set'); val = ''; }
					out += protect(val || '', inDouble);
					i += mm[0].length; wordStart = false; continue;
				}
				if ((mm = rest.match(/^\{([?$!#0-9@*_-])\}/)) || (mm = rest.match(/^([?$!#0-9@*_-])/))) {
					out += protect(special(mm[1]) || '', inDouble);
					i += mm[0].length; wordStart = false; continue;
				}
				if ((mm = rest.match(/^[A-Za-z_][A-Za-z0-9_]*/))) {
					out += protect(getVar(mm[0]) || '', inDouble);
					i += mm[0].length; wordStart = false; continue;
				}
			}
			out += c;
			wordStart = (c === ' ' || c === '\t' || c === '=' || c === ':') && !inDouble;
		}
		return out;
	}
	TerminalShell.expandVars = expandVars;

	function unquote(v) {
		var t = (typeof tokenizeShellLine === 'function') ? tokenizeShellLine(v) : [v];
		return t.length ? t.join(' ') : '';
	}

	// cli.js calls this for every ;/&&/|| segment, right before running it.
	TerminalShell.expandSegment = function (terminal, segText) {
		TerminalShell._expandError = null;
		lastResolveError = null;
		var s = segText;

		// Leading NAME=value words: assignments.
		var assigns = [];
		var am;
		var ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)=((?:"(?:[^"\\]|\\.)*"|'[^']*'|\\.|[^\s;|&<>])*)(\s+|$)/;
		while ((am = s.match(ASSIGN))) {
			assigns.push([am[1], unquote(expandVars(am[2]))]);
			s = s.slice(am[0].length);
		}
		if (assigns.length && !s.trim()) {
			assigns.forEach(function (a) { setVar(a[0], a[1]); });
			return null;
		}

		var expanded = expandVars(s);
		if (TerminalShell._expandError) {
			terminal.printError(TerminalShell._expandError);
			return { skip: true, status: 1 };
		}
		var toks = (typeof tokenizeShellLine === 'function') ? tokenizeShellLine(expanded) : expanded.split(' ');
		TerminalShell._currentCmd = toks[0] || '';
		TerminalShell._lastArg = toks.length ? toks[toks.length - 1] : '';

		if (forkBomb.active && forkBomb.blocks(toks[0])) {
			terminal.printError('-bash: fork: retry: Resource temporarily unavailable');
			return { skip: true, status: 254 };
		}

		if (!assigns.length) return expanded;
		// VAR=x cmd: the assignment lasts for that one command.
		var saved = assigns.map(function (a) { return [a[0], has(vars, a[0]) ? { value: vars[a[0]].value, exported: vars[a[0]].exported } : null]; });
		assigns.forEach(function (a) { setVar(a[0], a[1], true); });
		return {
			text: expanded,
			restore: function () {
				saved.forEach(function (sv) { if (sv[1]) vars[sv[0]] = sv[1]; else delete vars[sv[0]]; });
			}
		};
	};

	TerminalShell.afterCommand = function (terminal, command) {
		var readonly=/^(file|ls|dir|vdir|pwd|whoami|id|groups|uname|cat|head|tail|grep|wc|sort|uniq|stat|find|tree|du|df|free|ps|uptime|echo|true|false|readlink)(?:\s|$)/;
		var line=String(command||'').trim();
		var central=/^(mkdir|touch|rmdir|cp|cpio|mv|rm|chmod|chown|chgrp|umask|ln|link|readlink|nano|vi|vim|pico|emacs)(?:\s|$)/;
		if (!(readonly.test(line)||central.test(line)||(/^sudo\s+/.test(line)&&central.test(line.replace(/^sudo\s+/,'')))) || /[|;&]/.test(line)) { stampNewEntries(); fsDirty=true; needsCheckpoint=true; linkCounts=null; }
		lastResolveError = TerminalShell.resolveError = null;
		if(window.EnderOS&&EnderOS.kernel&&/^(su|sudo|exit|logout)(?:\s|$)/.test(line))EnderOS.kernel.sync();
		persist.schedule();
		mailNotice.check();
	};

	// ----- export / env / printenv / set / unset -----
	function q(v) { return '"' + String(v).replace(/(["\\$`])/g, '\\$1') + '"'; }

	cmds['export'] = function (terminal) {
		var a = args(arguments);
		var unexport = false;
		if (a[0] === '-n') { unexport = true; a.shift(); }
		if (!a.length || (a.length === 1 && a[0] === '-p')) {
			var all = allVars(true);
			Object.keys(all).sort().forEach(function (k) { text(terminal, 'declare -x ' + k + '=' + q(all[k])); });
			return 0;
		}
		var status = 0;
		a.forEach(function (w) {
			var m = w.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:=([\s\S]*))?$/);
			if (!m) { terminal.printError("-bash: export: `" + w + "': not a valid identifier"); status = 1; return; }
			if (unexport) { if (has(vars, m[1])) vars[m[1]].exported = false; return; }
			setVar(m[1], m[2], true);
		});
		persist.schedule();
		return status;
	};

	cmds['env'] = function (terminal) {
		var a = args(arguments);
		var assigns = [];
		while (a.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(a[0])) assigns.push(a.shift());
		if (a[0] === '-i') a.shift();
		if (a.length) {
			// env VAR=x command ...: run it with those variables.
			var line = assigns.map(function (s) { var i = s.indexOf('='); return s.slice(0, i + 1) + q(s.slice(i + 1)); }).join(' ');
			return TerminalShell.runSegment(terminal, (line ? line + ' ' : '') + a.map(function (t) { return /[\s"']/.test(t) ? q(t) : t; }).join(' '));
		}
		var all = allVars(true);
		assigns.forEach(function (s) { var i = s.indexOf('='); all[s.slice(0, i)] = s.slice(i + 1); });
		Object.keys(all).sort().forEach(function (k) { text(terminal, k + '=' + all[k]); });
		if (!assigns.length && interactive()) orig.env.call(TerminalShell, terminal);
		return 0;
	};

	cmds['printenv'] = function (terminal) {
		var a = args(arguments);
		var all = allVars(true);
		if (!a.length) {
			Object.keys(all).sort().forEach(function (k) { text(terminal, k + '=' + all[k]); });
			return 0;
		}
		var status = 0;
		a.forEach(function (k) { if (has(all, k)) text(terminal, all[k]); else status = 1; });
		return status;
	};

	cmds['set'] = function (terminal) {
		var a = args(arguments);
		if (a.length) return 0; // set -e, set -o vi...: accepted, not modelled
		var all = allVars(false);
		Object.keys(all).sort().forEach(function (k) { text(terminal, k + '=' + (/[\s'"$]/.test(all[k]) ? "'" + all[k] + "'" : all[k])); });
		if (interactive()) orig.set.call(TerminalShell, terminal);
		return 0;
	};

	cmds['unset'] = function (terminal) {
		var a = args(arguments).filter(function (w) { return w !== '-v'; });
		if (!a.length) return orig.unset.call(TerminalShell, terminal);
		a.forEach(function (k) { delete vars[k]; });
		persist.schedule();
		return 0;
	};

	/* ================================================================
	   5. Filesystem commands
	   ================================================================ */

	cmds['cd'] = function (terminal, target) {
		var a = args(arguments).filter(function (w) { return w !== '-P' && w !== '-L'; });
		target = a[0];
		var printIt = false;
		if (target === undefined || target === '') target = homeOf(currentUser());
		else if (target === '-') {
			if (!TerminalShell.oldpwd) { terminal.printError('-bash: cd: OLDPWD not set'); return 1; }
			target = TerminalShell.oldpwd;
			printIt = true;
		}
		var abs = resolvePathString(TerminalShell.cwd, target);
		var item = getFsObject(abs);
		if (!item) { terminal.printError('-bash: cd: ' + a[0] + ': No such file or directory'); return 1; }
		if (!isDirItem(item)) { terminal.printError('-bash: cd: ' + a[0] + ': Not a directory'); return 1; }
		if (!traversable(abs) || !canAccess(item, 1)) { terminal.printError('-bash: cd: ' + a[0] + ': Permission denied'); return 1; }
		setCwd(abs);
		promptOverride = null;
		if (printIt) text(terminal, abs);
		Terminal.updateInputDisplay();
		return 0;
	};

	cmds['pwd'] = function (terminal) {
		if (!interactive() || args(arguments).length) { text(terminal, TerminalShell.cwd); return 0; }
		terminal.print('You are in a maze of twisty passages, all alike. Though you could try looking around.');
		terminal.print('If you mean where are you in the filesystem, it is: ' + TerminalShell.cwd);
		return 0;
	};

	// ---------- ls ----------
	function ext(n) { var i = n.lastIndexOf('.'); return i > 0 ? n.slice(i + 1) : ''; }
	function meta(name, item) { if(item===Filesystem)return getFileMeta(name,Object.assign({type:'dir'},rootMeta));return getFileMeta(name,item); }
	function blocksOf(item, name) { return isDirItem(item) ? 4 : Math.ceil((meta(name, item).size || 0) / 4096) * 4; }
	function nlink(item) {
		if (!isDirItem(item)) {
			if(!linkCounts){linkCounts=new WeakMap();var slots=new WeakMap();walk('/',Filesystem,function(p,it,parent,key){if(!parent||!it||typeof it!=='object')return;var keys=slots.get(parent);if(!keys){keys=new Set();slots.set(parent,keys);}if(keys.has(key))return;keys.add(key);linkCounts.set(it,(linkCounts.get(it)||0)+1);},{sort:false});}
			return linkCounts.get(item)||1;
		}
		var c = containerOf(item);
		return 2 + entryNames(c, true).filter(function (k) { return isDirItem(c[k]); }).length;
	}
	function suffixFor(item, F) {
		if (!F) return '';
		if (isDirItem(item)) return '/';
		if (item.type === 'link' || item.type === 'symlink') return '@';
		if (item.type === 'exec' || (modeOf(item) & 73)) return '*';
		return '';
	}

	cmds['vdir'] = function (terminal) {
		return cmds['ls'].apply(this, [terminal, '-l'].concat(args(arguments)));
	};
	cmds['ls'] = cmds['dir'] = function (terminal) {
		var o = parseOpts(args(arguments));
		var f = o.flags;
		if (f.help) {
			text(terminal, 'Usage: ls [-1AaFdhlRrSXt] [FILE]...');
			return 0;
		}
		var all = !!(f.a || f.A || f.all);
		var dotdirs = !!(f.a || f.all) && !f.A;
		var long = !!(f.l || f.g || f.o);
		var humanSizes = !!(f.h || f['human-readable']);
		var recursive = !!(f.R || f.recursive);
		var dirOnly = !!(f.d || f.directory);
		var F = !!(f.F || f.classify);
		var one = !!f['1'] || !interactive();
		var sortMode = f.U ? 'none' : f.t ? 't' : f.S ? 'S' : f.X ? 'X' : 'name';
		var reverse = !!f.r;
		var status = 0;

		function sortNames(names, container) {
			if (sortMode === 'none') return names;
			names.sort(function (a, b) {
				if (sortMode === 't') return (meta(b, container[b]).mtime - meta(a, container[a]).mtime) || a.localeCompare(b);
				if (sortMode === 'S') return (meta(b, container[b]).size - meta(a, container[a]).size) || a.localeCompare(b);
				if (sortMode === 'X') return ext(a).localeCompare(ext(b)) || a.localeCompare(b);
				return a.localeCompare(b, 'en', { sensitivity: 'base' }) || (a < b ? -1 : 1);
			});
			if (reverse) names.reverse();
			return names;
		}

		function longRow(name, item, displayName) {
			var m = meta(name, item);
			var size = humanSizes ? human(m.size) : String(m.size);
			var row = permString(item) + ' ' + String(nlink(item)).padStart(2) + ' ' +
				ownerOf(item).padEnd(8) + ' ' + groupOf(item).padEnd(8) + ' ' + size.padStart(humanSizes ? 5 : 6) + ' ' +
				formatFileDate(m.mtime) + ' ';
			return { prefix: row, name: displayName, item: item };
		}

		function renderName(name, item, display, fullPath) {
			var shown = escapeHtml(display);
			if (item.type === 'link') return '<span class="click-link" data-url="' + escapeHtml(item.url) + '">' + shown + '</span>';
			if (isDirItem(item)) return '<span class="click-command dir-entry" data-cmd="' + escapeHtml('cd ' + quoteArg(fullPath) + ' && ls') + '">' + shown + '</span>';
			if (has(TerminalShell.commands, name)) return '<span class="click-command" data-cmd="' + escapeHtml(name) + '">' + shown + '</span>';
			return '<span>' + shown + '</span>';
		}

		function printEntries(entries, basePath) {
			// entries: [{name, item, path}]
			if (long) {
				if (basePath !== null) {
					var total = entries.reduce(function (s, e) { return s + blocksOf(e.item, e.name); }, 0);
					text(terminal, 'total ' + (humanSizes ? human(total * 1024) : total));
				}
				entries.forEach(function (e) {
					var disp = e.display + suffixFor(e.item, F);
					var r = longRow(e.name, e.item, disp);
					if (!interactive()) {
						text(terminal, r.prefix + disp + (e.item.type === 'symlink' ? ' -> ' + e.item.target : e.item.type === 'link' ? ' -> ' + e.item.url : ''));
					} else {
						terminal.print('<div>' + escapeHtml(r.prefix) + renderName(e.name, e.item, disp, e.path) +
							(e.item.type === 'symlink' ? escapeHtml(' -> ' + e.item.target) : e.item.type === 'link' ? escapeHtml(' -> ' + e.item.url) : '') + '</div>');
					}
				});
				return;
			}
			if (one) {
				entries.forEach(function (e) {
					var disp = e.display + suffixFor(e.item, F);
					if (interactive()) terminal.print('<div>' + renderName(e.name, e.item, disp, e.path) + '</div>');
					else text(terminal, disp);
				});
				return;
			}
			if (!entries.length) return;
			var width = 0;
			entries.forEach(function (e) { width = Math.max(width, (e.display + suffixFor(e.item, F)).length); });
			var colWidth = width + 2;
			var cols = Math.max(1, Math.floor(80 / colWidth));
			var rows = Math.ceil(entries.length / cols);
			var html = '';
			for (var r = 0; r < rows; r++) {
				html += '<div>';
				for (var c = 0; c < cols; c++) {
					var e = entries[r + c * rows];
					if (!e) continue;
					var disp = e.display + suffixFor(e.item, F);
					html += renderName(e.name, e.item, disp + new Array(colWidth - disp.length + 1).join(' '), e.path);
				}
				html += '</div>';
			}
			terminal.print(html);
		}

		function listDir(label, item, showHeader, path) {
			if (showHeader) text(terminal, label + ':');
			if (!traversable(path) || !canAccess(item, 5)) {
				terminal.printError("ls: cannot open directory '" + label + "': Permission denied");
				status = 2;
				return [];
			}
			var c = containerOf(item);
			var names = sortNames(entryNames(c, all), c);
			var entries = names.map(function (n) { return { name: n, item: c[n], display: n, path: joinPath(path, n) }; });
			if (dotdirs) {
				var parent = getFsObject(dirName(path)) || Filesystem;
				entries = [{ name: '.', item: item, display: '.', path: path }, { name: '..', item: parent, display: '..', path: dirName(path) }].concat(entries);
			}
			printEntries(entries, path);
		}

		var operands = o.operands.length ? o.operands : ['.'];
		var files = [], dirs = [];
		operands.forEach(function (op) {
			var abs = resolvePathString(TerminalShell.cwd, op);
			var item = resolveQuiet(abs, false);
			if (!item) {
				terminal.printError("ls: cannot access '" + op + "': No such file or directory");
				status = 2;
				return;
			}
			if (!canResolve(abs, false)) {
				terminal.printError("ls: cannot access '" + op + "': Permission denied");
				status = 2;
				return;
			}
			if (isDirItem(item) && !dirOnly) dirs.push({ op: op, abs: abs, item: item });
			else files.push({ name: baseName(abs), item: item, display: op, path: abs });
		});
		if (files.length) printEntries(files, null);
		var showHeaders = recursive || o.operands.length > 1;
		dirs.forEach(function (d, i) {
			if (files.length || i > 0) text(terminal, '');
			// [label as the user will read it, absolute path, item]
			var queue = [[d.op, d.abs, d.item]];
			var seen = [];
			var first = true;
			while (queue.length) {
				var cur = queue.shift();
				if (!first) text(terminal, '');
				first = false;
				listDir(cur[0], cur[2], showHeaders, cur[1]);
				if (!recursive) break;
				var c = containerOf(cur[2]);
				if (seen.indexOf(c) !== -1 || !canAccess(cur[2], 5)) continue;
				seen.push(c);
				var kids = sortNames(entryNames(c, all), c).filter(function (n) { return isDirItem(c[n]); }).map(function (n) {
					return [cur[0] === '/' ? '/' + n : cur[0].replace(/\/$/, '') + '/' + n, joinPath(cur[1], n), c[n]];
				});
				queue = kids.concat(queue);
			}
		});
		return status;
	};
	function quoteArg(p) { return /[\s"'\\|&;<>$]/.test(p) ? '"' + p.replace(/(["\\$])/g, '\\$1') + '"' : p; }

	// ---------- find ----------
	function globToRegex(glob, flags) {
		var re = '';
		for (var i = 0; i < glob.length; i++) {
			var c = glob.charAt(i);
			if (c === '*') re += '.*';
			else if (c === '?') re += '.';
			else if (c === '[') {
				var j = glob.indexOf(']', i + 1);
				if (j === -1) { re += '\\['; continue; }
				var cls = glob.slice(i + 1, j).replace(/^!/, '^').replace(/\\/g, '\\\\');
				re += '[' + cls + ']';
				i = j;
			} else re += c.replace(/[.+^${}()|\\\/]/g, '\\$&');
		}
		return new RegExp('^' + re + '$', flags || '');
	}

	cmds['find'] = function (terminal) {
		var a = args(arguments);
		// The jokes (find kitten, find carmen sandiego, ...) live on for
		// arguments that aren't a path or an expression.
		if (a.length && a[0].charAt(0) !== '-' && !getFsObject(resolvePathString(TerminalShell.cwd, a[0]))) {
			if (a[0] !== '.' && a[0].indexOf('/') === -1) return orig.find.apply(TerminalShell, arguments);
		}
		var starts = [];
		while (a.length && a[0].charAt(0) !== '-' && a[0] !== '!' && a[0] !== '(') starts.push(a.shift());
		if (!starts.length) starts = ['.'];
		var tests = [];
		var maxdepth = Infinity, mindepth = 0;
		var negate = false;
		var status = 0;
		while (a.length) {
			var t = a.shift();
			var addTest = function (fn) { var n = negate; tests.push(function (p, item, d, name) { return n ? !fn(p, item, d, name) : fn(p, item, d, name); }); negate = false; };
			if (t === '!' || t === '-not') { negate = true; continue; }
			if (t === '-name' || t === '-iname') { var re = globToRegex(a.shift() || '', t === '-iname' ? 'i' : ''); addTest(function (p, i, d, n) { return re.test(n); }); }
			else if (t === '-path' || t === '-wholename') { var rp = globToRegex(a.shift() || ''); addTest(function (p) { return rp.test(p); }); }
			else if (t === '-type') {
				var ty = a.shift();
				addTest(function (p, item) {
					if (ty === 'd') return isDirItem(item);
					if (ty === 'l') return item.type === 'link' || item.type === 'symlink';
					if (ty === 'f') return !isDirItem(item) && item.type !== 'link' && item.type !== 'symlink';
					return false;
				});
			}
			else if (t === '-maxdepth') maxdepth = parseInt(a.shift(), 10);
			else if (t === '-mindepth') mindepth = parseInt(a.shift(), 10);
			else if (t === '-user') { var u = a.shift(); addTest(function (p, item) { return ownerOf(item) === u; }); }
			else if (t === '-group') { var g = a.shift(); addTest(function (p, item) { return groupOf(item) === g; }); }
			else if (t === '-empty') addTest(function (p, item) { return isDirItem(item) ? entryNames(containerOf(item), true).length === 0 : !meta(p, item).size; });
			else if (t === '-executable') addTest(function (p, item) { return !!(modeOf(item) & 73); });
			else if (t === '-print' || t === '-a' || t === '-and') continue;
			else { terminal.printError("find: unknown predicate `" + t + "'"); return 1; }
		}
		starts.forEach(function (start) {
			var abs = resolvePathString(TerminalShell.cwd, start);
			var item = resolveQuiet(abs, false);
			if (!canResolve(abs,false)) {terminal.printError("find: '"+start+"': Permission denied");status=1;return;}
			if (!item) { terminal.printError("find: '" + start + "': No such file or directory"); status = 1; return; }
			walk(start, item, function (p, it, parent, key, depth) {
				var shown = p.replace(/^\/\//, '/');
				if (depth >= mindepth && tests.every(function (fn) { return fn(shown, it, depth, key || baseName(start)); })) text(terminal, shown);
				if (depth >= maxdepth) return false;
				if (isDirItem(it)) {
					var absHere = resolvePathString(TerminalShell.cwd, p);
					if (!canAccess(it, 4) || !canAccess(it, 1) || !traversable(joinPath(absHere, 'x'))) {
						if (depth > 0 || !canAccess(it, 4)) { terminal.printError("find: '" + shown + "': Permission denied"); status = 1; }
						return false;
					}
				}
			});
		});
		return status;
	};

	// ---------- tree ----------
	cmds['tree'] = function (terminal) {
		var all = args(arguments);
		var o = parseOpts(all, { L: true });
		var f = o.flags;
		var maxLevel = o.values.L ? parseInt(o.values.L, 10) : Infinity;
		var dirsOnly = !!f.d, showAll = !!f.a, fullPath = !!f.f;
		var nDirs = 0, nFiles = 0;
		var roots = o.operands.length ? o.operands : ['.'];
		var status = 0;
		roots.forEach(function (root) {
			var abs = resolvePathString(TerminalShell.cwd, root);
			var item = resolveQuiet(abs,false);
			if (!item||!canResolve(abs,false)) { text(terminal, root + '  [error opening dir]'); status = 2; return; }
			text(terminal, root);
			var stack = [containerOf(item)];
			(function branch(it, prefix, level, path) {
				var c = containerOf(it);
				if (!c) return;
				if (!canAccess(it, 5)) { text(terminal, prefix + '[error opening dir]'); status=2; return; }
				var names = entryNames(c, showAll).sort(function (x, y) { return x.localeCompare(y, 'en', { sensitivity: 'base' }); });
				if (dirsOnly) names = names.filter(function (n) { return isDirItem(c[n]); });
				names.forEach(function (n, i) {
					var last = i === names.length - 1;
					var child = c[n];
					var label = fullPath ? joinPath(path, n) : n;
					if (child.type === 'link') label += ' -> ' + child.url;
					if (child.type === 'symlink') label += ' -> ' + child.target;
					text(terminal, prefix + (last ? '\u2514\u2500\u2500 ' : '\u251c\u2500\u2500 ') + label);
					if (isDirItem(child)) {
						nDirs++;
						var cc = containerOf(child);
						if (level + 1 < maxLevel && stack.indexOf(cc) === -1) {
							stack.push(cc);
							branch(child, prefix + (last ? '    ' : '\u2502   '), level + 1, joinPath(path, n));
							stack.pop();
						}
					} else nFiles++;
				});
			}(item, '', 0, root === '.' ? '.' : root));
		});
		if (!f.noreport) {
			text(terminal, '');
			text(terminal, nDirs + (nDirs === 1 ? ' directory' : ' directories') + (dirsOnly ? '' : ', ' + nFiles + (nFiles === 1 ? ' file' : ' files')));
		}
		if (!all.length && interactive()) orig.tree.call(TerminalShell, terminal);
		return status;
	};

	// ---------- du ----------
	cmds['du'] = function (terminal) {
		var all = args(arguments);
		var o = parseOpts(all, { d: true, 'max-depth': true });
		var f = o.flags;
		var summarize = !!(f.s || f.summarize);
		var humanR = !!(f.h || f['human-readable']);
		var allFiles = !!(f.a || f.all);
		var total = !!(f.c || f.total);
		var maxDepth = o.values.d !== undefined ? parseInt(o.values.d, 10) : (o.values['max-depth'] !== undefined ? parseInt(o.values['max-depth'], 10) : Infinity);
		if (summarize) maxDepth = 0;
		var grand = 0, status = 0;
		function fmt(kb) { return humanR ? human(kb * 1024) : String(kb); }
		(o.operands.length ? o.operands : ['.']).forEach(function (op) {
			var abs = resolvePathString(TerminalShell.cwd, op);
			var item = resolveQuiet(abs,false);
			if (!canResolve(abs,false)) {terminal.printError("du: '"+op+"': Permission denied");status=1;return;}
			if (!item) { terminal.printError("du: cannot access '" + op + "': No such file or directory"); status = 1; return; }
			var stack = [];
			function size(it, path, depth) {
				if (!isDirItem(it)) {
					var b = blocksOf(it, baseName(path));
					if ((allFiles && depth <= maxDepth) || depth === 0) text(terminal, fmt(b) + '\t' + path);
					return b;
				}
				var c = containerOf(it);
				var sum = 4;
				if (stack.indexOf(c) === -1 && canAccess(it, 5)) {
					stack.push(c);
					entryNames(c, true).sort().forEach(function (n) { sum += size(c[n], joinPath(path === '.' ? '.' : path, n).replace(/^\.\/\//, './'), depth + 1); });
					stack.pop();
				} else if (!canAccess(it, 5)) {
					terminal.printError("du: cannot read directory '" + path + "': Permission denied");
					status = 1;
				}
				if (depth <= maxDepth) text(terminal, fmt(sum) + '\t' + path);
				return sum;
			}
			grand += size(item, op, 0);
		});
		if (total) text(terminal, fmt(grand) + '\ttotal');
		if (!all.length && interactive()) xkcdDisplay(terminal, 1360);
		return status;
	};

	// ---------- stat ----------
	function gidOfGroup(name) {
		if (name === 'root') return 0;
		var gf = getFsObject('/etc/group');
		var gid = 65534;
		if (gf && typeof gf.content === 'string') {
			gf.content.split('\n').forEach(function (l) { var p = l.split(':'); if (p[0] === name && p[2] !== undefined) gid = parseInt(p[2], 10); });
		}
		return gid;
	}
	var inodeNumbers=new WeakMap();
	function inodeOf(it,path){if(!inodeNumbers.has(it))inodeNumbers.set(it,hashStr((base&&base.info.get(it)?base.info.get(it).paths[0]:path))%9000000+100000);return inodeNumbers.get(it);}
	function statTime(d) {
		d = new Date(d);
		return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' +
			pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()) + '.' + String(d.getMilliseconds()).padStart(3, '0') + '000000 +0000';
	}
	cmds['stat'] = function (terminal) {
		var o = parseOpts(args(arguments), { c: true });
		if (!o.operands.length) { terminal.printError('stat: missing operand'); return 1; }
		var status = 0;
		o.operands.forEach(function (op) {
			var abs = resolvePathString(TerminalShell.cwd, op);
			var item = resolveQuiet(abs, !!o.flags.L);
			if (!item) { terminal.printError("stat: cannot statx '" + op + "': No such file or directory"); status = 1; return; }
			if (!canResolve(abs, !!o.flags.L)) { terminal.printError("stat: cannot statx '" + op + "': Permission denied"); status = 1; return; }
			var m = meta(baseName(abs), item);
			var kind = isDirItem(item) ? 'directory' : item._devPath ? 'character special file' : (item.type === 'link' || item.type === 'symlink') ? 'symbolic link' : (m.size ? 'regular file' : 'regular empty file');
			var owner = ownerOf(item), group = groupOf(item);
			if (o.values.c) {
				var out = o.values.c.replace(/%([a-zA-Z%])/g, function (all, k) {
					return ({ n: op, s: m.size, U: owner, G: group, u: uidOf(owner), g: gidOfGroup(group), a: modeOf(item).toString(8), h:nlink(item), i:inodeOf(item,abs),
						A: permString(item), F: kind, y: statTime(m.mtime), '%': '%' })[k];
				});
				text(terminal, out);
				return;
			}
			text(terminal, '  File: ' + op + (item.type === 'symlink' ? ' -> ' + item.target : item.type === 'link' ? ' -> ' + item.url : ''));
			text(terminal, '  Size: ' + String(m.size).padEnd(15) + 'Blocks: ' + String(blocksOf(item, op) * 2).padEnd(10) + 'IO Block: 4096   ' + kind);
			text(terminal, 'Device: fd00h/64768d\tInode: ' + String(inodeOf(item,abs)).padEnd(11) + 'Links: ' + nlink(item));
			text(terminal, 'Access: (' + octal(item) + '/' + permString(item) + ')  Uid: (' + String(uidOf(owner)).padStart(5) + '/' + owner.padStart(8) +
				')   Gid: (' + String(gidOfGroup(group)).padStart(5) + '/' + group.padStart(8) + ')');
			text(terminal, 'Access: ' + statTime(Date.now() - 60000 * (hashStr(abs + 'a') % 600)));
			text(terminal, 'Modify: ' + statTime(m.mtime));
			text(terminal, 'Change: ' + statTime(m.mtime));
			text(terminal, ' Birth: -');
		});
		return status;
	};

	// ---------- cat: permissions, directories ----------
	cmds['cat'] = function (terminal) {
		var a = args(arguments);
		if (a.join(" ") === "food in cans") return orig.cat.apply(TerminalShell, arguments);
		var named = a.filter(function (w) { return w.charAt(0) !== '-' || w === '-'; });
		var status = 0;
		for (var i = 0; i < named.length; i++) {
			var abs = resolvePathString(TerminalShell.cwd, named[i]);
			var item = getFsObject(abs);
			try{resolveVFS(abs,true,true);}catch(e){if(e.message!=='No such file or directory'){terminal.printError('cat: '+named[i]+': '+e.message);return 1;}}
			if (item && !isDirItem(item) && !canAccess(item, 4)) {
				terminal.printError('cat: ' + named[i] + ': Permission denied');
				status = 1;
				named.splice(i, 1); i--;
			}
		}
		if (status && !named.length) return 1;
		// A missing file still gets the "you're a kitty" joke; it just
		// fails afterwards, like cat does.
		var missing = named.some(function (n) { return n !== '-' && !getFsObject(resolvePathString(TerminalShell.cwd, n)); });
		// The original cat reads one file; real cat concatenates them all.
		var flags = a.filter(function (w) { return w.charAt(0) === '-' && w !== '-'; });
		var r;
		if (named.length > 1) named.forEach(function (n) { var result = orig.cat.apply(TerminalShell, [terminal].concat(flags, [n])); if (result === false || result === 1) status = 1; });
		else r = orig.cat.apply(TerminalShell, [terminal].concat(status ? named : a));
		named.forEach(function (n) {
			var mm = resolvePathString(TerminalShell.cwd, n).match(/^\/var\/mail\/([^\/]+)$/);
			if (mm) mailNotice.unread[mm[1]] = 0; // read it, so it's no longer new
		});
		return status || (missing ? 1 : r);
	};
	['head', 'tail', 'grep', 'wc', 'sort', 'uniq', 'less', 'more'].forEach(function (n) {
		var o = cmds[n];
		if (typeof o !== 'function') return;
		cmds[n] = function () {
			TerminalShell._currentCmd = n;
			return o.apply(this, arguments);
		};
	});

	/* ================================================================
	   6. System commands backed by /proc and /var/log
	   ================================================================ */

	function fileLines(path) {
		var c = readContent(getFsObject(path));
		if (c == null) return [];
		var lines = String(c).split('\n');
		if (lines.length && lines[lines.length - 1] === '') lines.pop();
		return lines;
	}
	function uptimeSeconds() {
		var l = fileLines('/proc/uptime')[0];
		return l ? parseFloat(l) : (Date.now() - startTime) / 1000;
	}

	cmds['dmesg'] = function (terminal) {
		var a = args(arguments);
		var o = parseOpts(a);
		var lines = fileLines('/var/log/dmesg').concat(ringBuffer);
		if ((o.flags.c || o.flags.C) && !isRoot()) { terminal.printError('dmesg: klogctl failed: Operation not permitted'); return 1; }
		var boot = Date.now() - uptimeSeconds() * 1000;
		lines.forEach(function (l) {
			if (o.flags.T || o.flags.H || o.flags.e) {
				l = l.replace(/^\[\s*([\d.]+)\]/, function (all, s) { return '[' + ctime(boot + parseFloat(s) * 1000) + ']'; });
			}
			text(terminal, l);
		});
		if (o.flags.C || o.flags.c) ringBuffer.length = 0;
		if (!a.length && interactive()) TerminalShell.fallback(terminal, 'dmesg');
		return 0;
	};
	var ringBuffer = [];
	function kmsg(line) {
		var t = uptimeSeconds();
		ringBuffer.push('[' + t.toFixed(6).padStart(12) + '] ' + line);
		if (ringBuffer.length > 200) ringBuffer.shift();
	}

	cmds['journalctl'] = function (terminal) {
		var a = args(arguments);
		var o = parseOpts(a, { n: true, u: true, unit: true, lines: true, p: true, priority: true, t: true, identifier: true });
		if (typeof EnderLogs === 'undefined') return orig.journalctl.apply(TerminalShell, arguments);
		var files = ['/var/log/syslog', '/var/log/auth.log', '/var/log/kern.log'];
		if (o.flags.k || o.flags.dmesg) files = ['/var/log/kern.log'];
		var entries = EnderLogs.entries(files);
		if(o.flags.b||o.flags.boot){if(window.EnderOS.kernel)entries=entries.filter(function(e){return e.time>=EnderOS.kernel.bootTime();});}
		var unit = o.values.u || o.values.unit || o.values.t || o.values.identifier;
		if (unit) {
			var u = unit.replace(/\.service$/, '');
			entries = entries.filter(function (e) { return e.msg.indexOf(u + '[') === 0 || e.msg.indexOf(u + ':') === 0 || e.msg.indexOf(u + '.service') !== -1; });
		}
		if (!isRoot() && !(groupsOf(currentUser()).indexOf('adm') !== -1)) {
			// Unprivileged users only see their own entries, as on a real box.
			text(terminal, 'Hint: You are currently not seeing messages from other users and the system.');
			text(terminal, "      Users in groups 'adm', 'systemd-journal' can see all messages.");
			text(terminal, "      Pass -q to turn off this notice.");
			var me = currentUser();
			entries = entries.filter(function (e) { return e.msg.indexOf(me) !== -1; });
		}
		var n = o.values.n || o.values.lines;
		if (o.flags.f || o.flags.follow) n = n || 10;
		if (n!==undefined) {var count=parseInt(n,10);if(Number.isFinite(count)&&count>=0)entries=count?entries.slice(-count):[];}
		if (o.flags.r || o.flags.reverse) entries.reverse();
		if (!entries.length) { text(terminal, '-- No entries --'); return 0; }
		var span = EnderLogs.entries(files);
		text(terminal, '-- Logs begin at ' + ctime(span[0].time) + ', end at ' + ctime(span[span.length - 1].time) + '. --');
		terminal.printLines(entries.map(function(e){return EnderLogs.format(e);}));
		if (o.flags.f || o.flags.follow) text(terminal, '-- snapshot only; live journal following is not implemented --');
		if (!a.length && interactive()) orig.journalctl.call(TerminalShell, terminal);
		return 0;
	};

	cmds['mount'] = function (terminal) {
		var a = args(arguments);
		var o = parseOpts(a, { t: true, o: true });
		if (o.operands.length) {
			if (!isRoot()) { terminal.printError('mount: ' + o.operands[o.operands.length - 1] + ': must be superuser to use mount.'); return 32; }
			terminal.printError('mount: ' + o.operands[o.operands.length - 1] + ': special device ' + o.operands[0] + ' does not exist.');
			return 32;
		}
		fileLines('/proc/mounts').forEach(function (l) {
			var p = l.split(' ');
			if (o.values.t && p[2] !== o.values.t) return;
			text(terminal, p[0] + ' on ' + p[1] + ' type ' + p[2] + ' (' + p[3] + ')');
		});
		if (!a.length && interactive()) orig.mount.call(TerminalShell, terminal);
		return 0;
	};

	function fsBytesUsed() {
		var total = 0;
		walk('/', Filesystem, function (p, item) {
			if (/^\/(proc|sys|dev|run)\b/.test(p)) return false;
			if (!isDirItem(item)) total += meta(baseName(p), item).size || 0;
		});
		return total;
	}
	cmds['df'] = function (terminal) {
		var a = args(arguments);
		var o = parseOpts(a);
		var h = !!(o.flags.h || o.flags['human-readable']);
		var T = !!(o.flags.T || o.flags['print-type']);
		var rootKB = 206568448;
		var rootUsed = 86504112 + Math.ceil(fsBytesUsed() / 1024);
		var rows = [
			['udev', 'devtmpfs', 8192000, 0, '/dev'],
			['tmpfs', 'tmpfs', 1638400, 1540, '/run'],
			['/dev/mapper/vg_kvm-lv_root', 'ext4', rootKB, rootUsed, '/'],
			['tmpfs', 'tmpfs', 8192000, 0, '/dev/shm'],
			['tmpfs', 'tmpfs', 5120, 4, '/run/lock'],
			['/dev/vda1', 'ext4', 1032088, 187412, '/boot'],
			['tmpfs', 'tmpfs', 1638400, 64, '/run/user/' + uidOf(currentUser())]
		];
		if (o.operands.length) {
			var wanted = o.operands.map(function (op) {
				var abs = resolvePathString(TerminalShell.cwd, op);
				var best = rows[2];
				rows.forEach(function (r) { if ((abs === r[4] || abs.indexOf(r[4] === '/' ? '/' : r[4] + '/') === 0) && r[4].length >= best[4].length) best = r; });
				return best;
			});
			rows = wanted.filter(function (r, i) { return wanted.indexOf(r) === i; });
		}
		function n(kb) { return h ? human(kb * 1024) : String(kb); }
		var head = ['Filesystem'.padEnd(27)].concat(T ? ['Type'.padEnd(9)] : [], [(h ? 'Size' : '1K-blocks').padStart(10), 'Used'.padStart(10), 'Avail'.padStart(10), 'Use%'.padStart(5), 'Mounted on']);
		text(terminal, head.join(' '));
		rows.forEach(function (r) {
			var avail = Math.max(0, r[2] - r[3] - (r[1] === 'ext4' ? Math.floor(r[2] * 0.05) : 0));
			var pct = r[2] ? Math.ceil(r[3] * 100 / (r[3] + avail || 1)) : 0;
			text(terminal, [r[0].padEnd(27)].concat(T ? [r[1].padEnd(9)] : [], [n(r[2]).padStart(10), n(r[3]).padStart(10), n(avail).padStart(10), (pct + '%').padStart(5), r[4]]).join(' '));
		});
		if (!a.length && interactive()) orig.df.call(TerminalShell, terminal);
		return 0;
	};

	cmds['free'] = function (terminal) {
		var a = args(arguments);
		var o = parseOpts(a);
		var mi = {};
		fileLines('/proc/meminfo').forEach(function (l) { var m = l.match(/^(\w+):\s+(\d+)/); if (m) mi[m[1]] = parseInt(m[2], 10); });
		var total = mi.MemTotal || 16384000, freeKB = mi.MemFree || 0, buff = (mi.Buffers || 0) + (mi.Cached || 0);
		var avail = mi.MemAvailable || freeKB, swT = mi.SwapTotal || 0, swF = mi.SwapFree || 0;
		if (forkBomb.active) { freeKB = 0; avail = 0; swF = 0; }
		var used = Math.max(0, total - freeKB - buff);
		var unit = o.flags.h ? 'h' : o.flags.g ? 'g' : o.flags.m ? 'm' : o.flags.b ? 'b' : 'k';
		function f(kb) {
			if (unit === 'h') return human(kb * 1024).replace(/([KMGT])$/, '$1i');
			if (unit === 'g') return String(Math.round(kb / 1048576));
			if (unit === 'm') return String(Math.round(kb / 1024));
			if (unit === 'b') return String(kb * 1024);
			return String(kb);
		}
		text(terminal, '               total        used        free      shared  buff/cache   available');
		text(terminal, 'Mem:  ' + [f(total), f(used), f(freeKB), f(12288), f(buff), f(avail)].map(function (v) { return v.padStart(12); }).join(''));
		text(terminal, 'Swap: ' + [f(swT), f(swT - swF), f(swF)].map(function (v) { return v.padStart(12); }).join(''));
		if (!a.length && interactive()) {
			var joke = captureStageOutput(terminal, function () { orig.free.call(TerminalShell, terminal); }).stdout[0];
			if (joke) terminal.print(joke);
			xkcdDisplay(terminal, 1495);
		}
		return 0;
	};

	cmds['uname'] = function (terminal) {
		var a = args(arguments);
		var o = parseOpts(a);
		var f = o.flags;
		var val = {
			s: (fileLines('/proc/sys/kernel/ostype')[0] || 'Linux'),
			n: (fileLines('/proc/sys/kernel/hostname')[0] || HOST),
			r: (fileLines('/proc/sys/kernel/osrelease')[0] || KERNEL),
			v: (fileLines('/proc/sys/kernel/version')[0] || KVERSION),
			m: 'x86_64', p: 'x86_64', i: 'x86_64', o: 'GNU/Linux'
		};
		var long = { 'kernel-name': 's', nodename: 'n', 'kernel-release': 'r', 'kernel-version': 'v', machine: 'm', processor: 'p', 'hardware-platform': 'i', 'operating-system': 'o' };
		Object.keys(long).forEach(function (k) { if (f[k]) f[long[k]] = true; });
		if (f.version) { text(terminal, 'uname (GNU coreutils) 9.4'); return 0; }
		var order = (f.a || f.all) ? ['s', 'n', 'r', 'v', 'm', 'p', 'i', 'o'] : ['s', 'n', 'r', 'v', 'm', 'p', 'i', 'o'].filter(function (k) { return f[k]; });
		if (!order.length) order = ['s'];
		text(terminal, order.map(function (k) { return val[k]; }).join(' '));
		if (!a.length && interactive()) TerminalShell.fallback(terminal, 'uname');
		return 0;
	};

	// last: bare `last` is still the xkcd "latest comic" command; any
	// argument (a user, -n, -a, ...) asks for the login history instead.
	var logins = [];
	cmds['last'] = function (terminal) {
		var a = args(arguments);
		if (!a.length) return orig.last.apply(TerminalShell, arguments);
		var o = parseOpts(a, { n: true });
		var limit = o.values.n ? parseInt(o.values.n, 10) : Infinity;
		var bareNum = o.operands.filter(function (w) { return /^-?\d+$/.test(w); });
		if (bareNum.length) limit = Math.abs(parseInt(bareNum[0], 10));
		var who = o.operands.filter(function (w) { return !/^-?\d+$/.test(w); });
		function dur(ms) { var m = Math.floor(ms / 60000); return '(' + pad2(Math.floor(m / 60)) + ':' + pad2(m % 60) + ')'; }
		function when(t) { var d = new Date(t); return DAYS[d.getDay()] + ' ' + MONTHS[d.getMonth()] + ' ' + (d.getDate() < 10 ? ' ' : '') + d.getDate() + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }
		var rows = logins.slice().reverse().map(function (l, i) {
			var end = l.end ? ' - ' + pad2(new Date(l.end).getHours()) + ':' + pad2(new Date(l.end).getMinutes()) + '  ' + dur(l.end - l.start)
				: (i === 0 ? '   still logged in' : '   gone - no logout');
			return { user: l.user, line: l.user.padEnd(9) + ' ' + l.tty.padEnd(12) + ' ' + l.from.padEnd(16) + ' ' + when(l.start) + end };
		});
		var bootUp = Date.now() - uptimeSeconds() * 1000;
		rows.push({ user: 'reboot', line: 'reboot    system boot  ' + KERNEL.padEnd(16) + ' ' + when(bootUp) + '   still running' });
		rows.push({ user: 'rmunroe', line: 'rmunroe   pts/1        xkcd.com         Thu Apr  1 00:00 - 23:59  (23:59)' });
		rows.push({ user: 'joshua', line: 'joshua    tty1         wopr.norad.mil   Fri Jun  3 09:00 - 09:01  (00:01)' });
		rows.push({ user: 'dbcooper', line: 'dbcooper  pts/7        305 Flight       Wed Nov 24 20:13 - 20:13  (00:00)' });
		if (who.length) rows = rows.filter(function (r) { return who.indexOf(r.user) !== -1; });
		rows.slice(0, limit).forEach(function (r) { text(terminal, r.line); });
		text(terminal, '');
		text(terminal, 'wtmp begins Thu Apr  1 00:00:00 2010');
		return 0;
	};

	/* ================================================================
	   7. Users: su stack, exit, sudo policy, logging, mail
	   ================================================================ */

	function authLog(msg) {
		if (typeof EnderLogs === 'undefined') return;
		var e = EnderLogs.append('/var/log/auth.log', msg);
		if (e) {extraLogs.push({ file: '/var/log/auth.log', time: e.time, msg: msg });if(extraLogs.length>1000)extraLogs.splice(0,extraLogs.length-1000);}
		persist.schedule();
	}
	function sysLog(msg) {
		if (typeof EnderLogs === 'undefined') return;
		var e = EnderLogs.append('/var/log/syslog', msg);
		if (e) {extraLogs.push({ file: '/var/log/syslog', time: e.time, msg: msg });if(extraLogs.length>1000)extraLogs.splice(0,extraLogs.length-1000);}
	}
	var extraLogs = [];

	// sudoers: root, %sudo and %wheel. The default user is in %sudo, or
	// `sudo make me a sandwich` would stop working.
	try {
		if (UserGroups.SUPPLEMENTARY && !UserGroups.SUPPLEMENTARY.sudo) {
			// Appended, so existing gids don't move.
			if (!UserGroups.SUPPLEMENTARY.adm) UserGroups.SUPPLEMENTARY.adm = ['ehumperdinck', 'syslog'];
			if (!UserGroups.SUPPLEMENTARY.shadow) UserGroups.SUPPLEMENTARY.shadow = [];
			if (!UserGroups.SUPPLEMENTARY.utmp) UserGroups.SUPPLEMENTARY.utmp = [];
			UserGroups.SUPPLEMENTARY.sudo = ['ehumperdinck', 'enderandrew', 'rmunroe'];
			UserGroups._passwd = null;
			var groupFile = getFsObject('/etc/group');
			if (groupFile) { groupFile.content = UserGroups.buildEtcGroup(); delete groupFile._size; }
		}
	} catch (e) {}
	var sudoersFile = getFsObject('/etc/sudoers.d/README');
	if (sudoersFile && typeof sudoersFile.content === 'string' && sudoersFile.content.indexOf('%sudo') === -1) {
		sudoersFile.content += '#\n# Effective policy on this host:\nroot    ALL=(ALL:ALL) ALL\n%sudo   ALL=(ALL:ALL) ALL\n%wheel  ALL=(ALL:ALL) ALL\n';
	}
	function isSudoer(user) {
		if (user === 'root') return true;
		var g = groupsOf(user);
		return g.indexOf('sudo') !== -1 || g.indexOf('wheel') !== -1;
	}

	var mailNotice = {
		pending: false,
		unread: {},
		check: function () {
			if (!this.pending) return;
			this.pending = false;
			text(Terminal, 'You have new mail.');
		}
	};
	function deliverMail(to, from, subject, body) {
		fsDirty=true; needsCheckpoint=true;
		var path = '/var/mail/' + to;
		var box = getFsObject(path);
		if (!box) {
			var dir = containerOf(getFsObject('/var/mail'));
			if (!dir) return;
			box = dir[to] = { type: 'text', content: '', owner: to, group: 'mail', mode: '0600' };
		}
		var d = new Date();
		var msg = 'From ' + from + '  ' + ctime(d) + '\n' +
			'Return-Path: <' + from + '>\n' +
			'To: ' + to + '@' + HOST + '\n' +
			'Subject: ' + subject + '\n' +
			'Date: ' + ctime(d) + '\n' +
			'\n' + body + '\n';
		box.content = (box.content ? box.content.replace(/\n*$/, '\n\n') : '') + msg;
		delete box._size;
		mailNotice.unread[to] = (mailNotice.unread[to] || 0) + 1;
		persist.schedule();
	}

	cmds['sudo'] = function (terminal) {
		var a = args(arguments);
		var user = currentUser();
		var command = a.join(' ');
		var tail = ' ; TTY=pts/0 ; PWD=' + TerminalShell.cwd + ' ; USER=root ; COMMAND=' +
			(a[0] && a[0].charAt(0) !== '-' ? '/usr/bin/' + command : (a[0] === '-s' || a[0] === '-i' ? '/bin/bash' : command || '/bin/bash'));
		if (!a.length) {
			text(terminal, 'usage: sudo -h | -K | -k | -V');
			text(terminal, 'usage: sudo [-AbEHknPS] [-u user] [command [arg ...]]');
			return 1;
		}
		if (a[0] === '-l') {
			if (!isSudoer(user)) { text(terminal, 'Sorry, user ' + user + ' may not run sudo on ' + HOST + '.'); return 1; }
			text(terminal, 'User ' + user + ' may run the following commands on ' + HOST + ':');
			text(terminal, '    (ALL : ALL) ALL');
			text(terminal, '    (sandwich) NOPASSWD: /usr/local/bin/make me a sandwich');
			return 0;
		}
		if (user !== 'root' && !isSudoer(user)) {
			text(terminal, '[sudo] password for ' + user + ': ********');
			terminal.printError(user + ' is not in the sudoers file.  This incident will be reported.');
			authLog('sudo: ' + user + ' : user NOT in sudoers' + tail);
			deliverMail('root', 'root@' + HOST, '*** SECURITY information for ' + HOST + ' ***',
				HOST + ' : ' + ctime(new Date()) + ' : ' + user + ' : user NOT in sudoers' + tail + '\n\n' +
				'(Santa has also been notified. This is the naughty list now.)');
			mailNotice.pending = true;
			if (typeof xkcdDisplay === 'function') xkcdDisplay(terminal, 838);
			return 1;
		}
		if (user !== 'root') {
			authLog('sudo: ' + user + tail);
			authLog('sudo: pam_unix(sudo:session): session opened for user root(uid=0) by ' + user + '(uid=' + uidOf(user) + ')');
		}
		var before = snapshotUser();
		var depth = suStack.length;
		var r = orig.sudo.apply(TerminalShell, arguments);
		if(!/^(mkdir|touch|rmdir|cp|cpio|mv|rm|chmod|chown|chgrp|umask|ln|link|readlink)$/.test(a[0]||'')){stampNewEntries('root');fsDirty=true;needsCheckpoint=true;linkCounts=null;}
		if (currentUser() !== before.user && suStack.length === depth) pushUser(before, 'sudo');
		else if (user !== 'root') authLog('sudo: pam_unix(sudo:session): session closed for user root');
		return r;
	};

	function snapshotUser() { return { user: currentUser(), sudo: !!TerminalShell.sudo, cwd: TerminalShell.cwd, oldpwd: TerminalShell.oldpwd, flavor: snapshotFlavor() }; }
    function snapshotFlavor(){var v={};['SHELL_AI','MOTTO'].forEach(function(k){if(has(vars,k))v[k]=Object.assign({},vars[k]);});return {vars:v,baud:EnderTTY.baud(),bell:EnderTTY.bellLength()};}
    function restoreFlavor(f){if(!f)return;['SHELL_AI','MOTTO'].forEach(function(k){if(has(f.vars,k))vars[k]=f.vars[k];else delete vars[k];});EnderTTY.setBaud(f.baud);EnderTTY.setBell(f.bell);}
    function enterFlavor(t){delete vars.SHELL_AI;delete vars.MOTTO;EnderTTY.setBaud(38400);EnderTTY.setBell(100);if(kernel)kernel.loadStartup(t);}
    function canonicalAI(n){var aliases={glados:'aperture',hal9000:'hal',wopr:'joshua',deepthought:'mice','deep-thought':'mice',mother:'weyland',smith:'AgentSmith',agentsmith:'AgentSmith',unix:'rstallman'};return has(aliases,n)?aliases[n]:n;}
	function pushUser(prev, how) {
		suStack.push(prev);
		var to = currentUser();
		if (how === 'su') {
			authLog('su: (to ' + to + ') ' + prev.user + ' on pts/0');
			authLog('su: pam_unix(su:session): session opened for user ' + to + '(uid=' + uidOf(to) + ') by ' + prev.user + '(uid=' + uidOf(prev.user) + ')');
		}
		if (mailNotice.unread[to]) mailNotice.pending = true;
	}

	cmds['su'] = function (terminal) {
		var before = snapshotUser();
		var errs = terminal._errCount || 0;
		var target = arguments[1] && arguments[1] !== '-' && arguments[1] !== '-l' ? arguments[1] : (arguments[2] || 'root');
		target=canonicalAI(target);
        var r;
        if(['marvin','skynet','eddie'].includes(target)&&isDirItem(resolveQuiet(homeOf(target),true))){User=target;TerminalShell.sudo=false;setCwd(homeOf(target));terminal.printText('Connected to '+target+'.');r=0;}
        else r = orig.su.apply(TerminalShell, [terminal,target].concat(args(arguments).slice(2)));
		if (currentUser() !== before.user) {
			pushUser(before, 'su');
            enterFlavor(terminal);
			if (arguments[1] === '-' || arguments[1] === '-l') { setCwd(homeOf(currentUser())); promptOverride = null; }
		} else if ((terminal._errCount || 0) > errs || r === false) {
			authLog('su: FAILED su for ' + target + ' by ' + before.user);
			authLog('su: - pts/0 ' + before.user + ':' + target);
		}
		return r;
	};

	function popUser(terminal, word) {
		var prev = suStack.pop();
		var from = currentUser();
		authLog('su: pam_unix(su:session): session closed for user ' + from);
		text(terminal, word);
		try { User = prev.user; } catch (e) {}
		TerminalShell.sudo = prev.sudo;
		TerminalShell.cwd = prev.cwd;
		TerminalShell.oldpwd = prev.oldpwd;
        restoreFlavor(prev.flavor);
		promptOverride = null;
		Terminal.updateInputDisplay();
		document.title = prev.user + '@' + HOST;
		return 0;
	}
	cmds['exit'] = function (terminal, code) {
		if (suStack.length) { popUser(terminal, 'exit'); return code ? parseInt(code, 10) || 0 : 0; }
		endSession();
		return orig.exit.apply(TerminalShell, arguments);
	};
	cmds['logout'] = function (terminal) {
		if (suStack.length) return popUser(terminal, 'logout');
		endSession();
		return orig.logout.apply(TerminalShell, arguments);
	};

	// mail: read the mailbox. The webmail iframe still answers `sendmail`
	// and `mail --web`.
	cmds['mail'] = function (terminal) {
		var a = args(arguments);
		if (a[0] === '--web') return orig.mail.apply(TerminalShell, [terminal]);
		if (a.length && a[0].charAt(0) !== '-') {
			text(terminal, 'Subject: (mail(1) is read-only here; nobody has sent an email from a terminal since 2003)');
			return 0;
		}
		var user = currentUser();
		var path = '/var/mail/' + user;
		var box = getFsObject(path);
		if (!box || !box.content || !box.content.trim()) { text(terminal, 'No mail for ' + user); return 1; }
		if (!canAccess(box, 4)) { terminal.printError('mail: ' + path + ': Permission denied'); return 1; }
		var msgs = box.content.split(/\n(?=From \S+  )/);
		text(terminal, 'Mail version 8.1.2 01/15/2001.  Type ? for help.');
		text(terminal, '"' + path + '": ' + msgs.length + ' message' + (msgs.length === 1 ? '' : 's') + (mailNotice.unread[user] ? ' ' + mailNotice.unread[user] + ' new' : ''));
		msgs.forEach(function (m, i) {
			var from = (m.match(/^From (\S+)/) || [])[1] || '?';
			var subj = (m.match(/^Subject: (.*)$/m) || [])[1] || '';
			text(terminal, (i >= msgs.length - (mailNotice.unread[user] || 0) ? '>N ' : '   ') + String(i + 1).padStart(2) + ' ' + from.padEnd(20) + ' ' + subj);
		});
		text(terminal, '');
		msgs.forEach(function (m) { contentLinesOf(m).forEach(function (l) { text(terminal, l); }); text(terminal, ''); });
		mailNotice.unread[user] = 0;
		persist.schedule();
		return 0;
	};
	function contentLinesOf(s) { var l = String(s).split('\n'); if (l[l.length - 1] === '') l.pop(); return l; }

	// history -c also clears what's saved; `history N` shows the last N.
	cmds['history'] = function (terminal) {
		var a = args(arguments);
		if (a[0] === '-c') { persist.clearHistory(); return orig.history.apply(TerminalShell, arguments); }
		if (/^\d+$/.test(a[0] || '')) {
			var n = parseInt(a[0], 10), h = Terminal.history, start = Math.max(0, h.length - n);
			for (var i = start; i < h.length; i++) text(terminal, String(i + 1).padStart(5) + '  ' + h[i]);
			return 0;
		}
		if (!interactive()) {
			Terminal.history.forEach(function (c, i) { text(terminal, String(i + 1).padStart(5) + '  ' + c); });
			return 0;
		}
		return orig.history.apply(TerminalShell, arguments);
	};

	// The default user's ~/.bash_history ends with this session's history.
	var bh = getFsObject('/home/' + DEFAULT_USER + '/.bash_history');
	if (bh && typeof bh.content === 'string') {
		var seeded = bh.content;
		Object.defineProperty(bh, 'content', {
			configurable: true, enumerable: true,
			get: function () { return seeded + (Terminal.history.length ? Terminal.history.join('\n') + '\n' : ''); },
			set: function (v) { seeded = v; }
		});
	}

	/* ================================================================
	   8. Tab completion for paths
	   ================================================================ */

	function commonPrefix(list) {
		if (!list.length) return '';
		var p = list[0];
		list.forEach(function (s) { while (s.indexOf(p) !== 0) p = p.slice(0, -1); });
		return p;
	}
	TerminalShell.suggestCompletion = function (terminal, word) {
		var left = terminal.buffer.substr(0, terminal.pos);
		var before = left.slice(0, left.length - word.length);
		var isCommand = /(^|[|;&]|\b(?:sudo|time|nohup|watch|which|type|man))\s*$/.test(before);
		var candidates = [];
		var dirPart = '', prefix = word;
		if (isCommand && word.indexOf('/') === -1) {
			candidates = Object.keys(TerminalShell.commands).filter(function (c) { return c.indexOf(word) === 0; })
				.map(function (c) { return { text: c, label: c, final: true }; });
		} else {
			var slash = word.lastIndexOf('/');
			if (slash !== -1) { dirPart = word.slice(0, slash + 1); prefix = word.slice(slash + 1); }
			var lookup = dirPart ? resolvePathString(TerminalShell.cwd, dirPart.replace(/\\(.)/g, '$1')) : TerminalShell.cwd;
			var dirItem = getFsObject(lookup);
			var c = containerOf(dirItem);
			if (!c) return null;
			var unesc = prefix.replace(/\\(.)/g, '$1');
			entryNames(c, unesc.charAt(0) === '.').forEach(function (n) {
				if (n.indexOf(unesc) !== 0) return;
				var d = isDirItem(c[n]);
				var esc = n.replace(/([\s"'\\|&;<>$])/g, '\\$1');
				candidates.push({ text: dirPart + esc + (d ? '/' : ''), label: n + (d ? '/' : ''), final: !d, name: esc });
			});
		}
		if (!candidates.length) return null;
		if (candidates.length === 1) return { text: candidates[0].text, final: candidates[0].final };
		var cp = commonPrefix(candidates.map(function (x) { return x.text; }));
		if (cp.length > word.length) return { text: cp, final: false };
		var echoP = DOM.elWith('p', 'text', terminal.config.prompt + terminal.buffer);
		echoP.classList.add('command');
		terminal.print(echoP);
		var labels = candidates.map(function (x) { return x.label; }).sort();
		var w = labels.reduce(function (m, l) { return Math.max(m, l.length); }, 0) + 2;
		var cols = Math.max(1, Math.floor(80 / w)), rows = Math.ceil(labels.length / cols);
		for (var r = 0; r < rows; r++) {
			var line = '';
			for (var col = 0; col < cols; col++) { var l = labels[r + col * rows]; if (l) line += l.padEnd(w); }
			text(terminal, line.replace(/\s+$/, ''));
		}
		return null;
	};

	/* ================================================================
	   9. ssh hosts and telnet
	   ================================================================ */

	var basicProcess = null; // the shell's own process(), captured at the end of this file
	function inBaseShell() { return TerminalShell.process === basicProcess; }

	// Runs a tiny shell for another machine until it says it's done.
	function hostSession(terminal, host) {
		var savedProcess = TerminalShell.process;
		var savedPrompt = promptOverride;
		var state = { mode: 'start' };
		function close(msg) {
			if (msg) text(terminal, msg);
			text(terminal, 'Connection to ' + host.name + ' closed.');
			TerminalShell.process = savedProcess;
			promptOverride = savedPrompt;
			Terminal.updateInputDisplay();
			sysLog('sshd[2432]: pam_unix(sshd:session): session closed for user ' + currentUser());
		}
		function busy(lines, delay, then) {
			terminal.setPromptActive(false);
			lines.forEach(function (l, i) { later(i * delay, function () { text(terminal, l); terminal.jumpToBottom(); }); });
			later(lines.length * delay + 50, function () { terminal.setPromptActive(true); if (then) then(); });
		}
		var api = {
			terminal: terminal, state: state, close: close, busy: busy,
			say: function (l) { (Array.isArray(l) ? l : [l]).forEach(function (x) { text(terminal, x); }); },
			setPrompt: function (p) { promptOverride = p; Terminal.updateInputDisplay(); }
		};
		TerminalShell.process = function (t, cmd) {
			var c = String(cmd).trim();
			if (/^(exit|logout|quit|bye)$/i.test(c) && state.mode !== 'confirm') {
				if (host.onExit) host.onExit(api); else close();
				return;
			}
			try { host.handle(api, c, c.toLowerCase()); } catch (e) { text(t, String(e)); }
		};

		var known = getFsObject(homeOf(currentUser()) + '/.ssh/known_hosts');
		var isKnown = known && typeof known.content === 'string' && known.content.indexOf(host.name + ' ') !== -1;
		if (!isKnown) {
			state.mode = 'confirm';
			text(terminal, "The authenticity of host '" + host.name + ' (' + host.ip + ")' can't be established.");
			text(terminal, 'ED25519 key fingerprint is SHA256:' + host.fingerprint + '.');
			text(terminal, 'This key is not known by any other names.');
			api.setPrompt('Are you sure you want to continue connecting (yes/no/[fingerprint])? ');
			var realHandle = host.handle;
			host = Object.create(host);
			host.handle = function (api2, c, lc) {
				if (state.mode !== 'confirm') return realHandle.call(this, api2, c, lc);
				if (lc === 'yes' || lc === 'y') {
					text(terminal, "Warning: Permanently added '" + host.name + "' (ED25519) to the list of known hosts.");
					rememberHost(host);
					state.mode = 'start';
					host.connect(api);
				} else if (lc === 'no' || lc === 'n') {
					text(terminal, 'Host key verification failed.');
					TerminalShell.process = savedProcess;
					promptOverride = savedPrompt;
					Terminal.updateInputDisplay();
				} else {
					text(terminal, 'Please type \'yes\', \'no\' or the fingerprint: ');
				}
			};
		} else {
			host.connect(api);
		}
		sysLog('sshd[2432]: Accepted publickey for ' + currentUser() + ' from 10.0.0.42 port 31337 ssh2: ' + host.name);
	}
	function rememberHost(host) {
		var dirPath = homeOf(currentUser()) + '/.ssh';
		var home = getFsObject(homeOf(currentUser()));
		if (!isDirItem(home)) return;
		var hc = containerOf(home);
		if (!has(hc, '.ssh')) hc['.ssh'] = dirFile('.ssh', {});
		var sshDir = containerOf(getFsObject(dirPath));
		if (!sshDir) return;
		if (!has(sshDir, 'known_hosts')) sshDir.known_hosts = { type: 'text', content: '' };
		sshDir.known_hosts.content += host.name + ' ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + host.fingerprint.replace(/[^A-Za-z0-9]/g, '').slice(0, 32) + '\n';
		delete sshDir.known_hosts._size;
		persist.schedule();
	}

	var WOPR = {
		name: 'wopr', ip: '10.19.83.1', fingerprint: 'SHALLWEPLAYAGAMEgr33tingsPr0fess0rFalken0',
		connect: function (api) {
			api.say(['', 'Connected to WOPR (War Operation Plan Response), NORAD.', '']);
			api.state.mode = 'logon';
			api.setPrompt('LOGON: ');
		},
		games: function () {
			var l = fileLines('/opt/wopr/games/list');
			return l.length ? l : ["FALKEN'S MAZE", 'BLACK JACK', 'GIN RUMMY', 'HEARTS', 'BRIDGE', 'CHECKERS', 'CHESS', 'POKER', 'FIGHTER COMBAT', 'TIC-TAC-TOE', 'GLOBAL THERMONUCLEAR WAR'];
		},
		handle: function (api, c, lc) {
			var s = api.state;
			if (s.mode === 'logon') {
				if (lc === 'joshua') {
					s.mode = 'main';
					api.busy(['', 'GREETINGS PROFESSOR FALKEN.', '', 'HOW ARE YOU FEELING TODAY?'], 450, function () { api.setPrompt(''); s.mode = 'feeling'; });
				} else if (lc === 'help logon') {
					api.say(['HELP NOT AVAILABLE']);
				} else if (lc === 'help games' || lc === 'list games') {
					api.say(['IDENTIFICATION REQUIRED.']);
				} else {
					api.busy(['IDENTIFICATION NOT RECOGNIZED BY SYSTEM', '--CONNECTION TERMINATED--'], 400, function () { api.close(); });
				}
				return;
			}
			if (s.mode === 'feeling') {
				s.mode = 'main';
				api.busy(['', 'EXCELLENT. YOUR ACCOUNT WAS DELETED IN 1973 AND RESTORED FROM A TAPE', 'FOUND IN A CLOSET IN 2010. ANY COMMENTS?', ''], 350, function () { api.setPrompt(''); s.mode = 'account'; });
				return;
			}
			if (s.mode === 'account') {
				s.mode = 'main';
				api.say(['', 'NOTED. SHALL WE PLAY A GAME?', '']);
				api.setPrompt('');
				return;
			}
			if (s.mode === 'side') {
				if (lc === '1' || lc === '2') {
					var side = lc === '1' ? 'UNITED STATES' : 'SOVIET UNION';
					s.mode = 'main';
					api.busy(['', side + ' SELECTED.', '', 'AWAITING FIRST STRIKE COMMAND', '', 'PLEASE LIST PRIMARY TARGETS BY', 'CITY AND/OR COUNTY NAME:'], 300, function () { s.mode = 'targets'; });
				} else api.say(['PLEASE CHOOSE ONE: 1 OR 2']);
				return;
			}
			if (s.mode === 'targets') {
				s.mode = 'main';
				var lines = ['', 'TARGETS ACQUIRED.', 'LAUNCH DETECTED. SIMULATION IN PROGRESS...', ''];
				var sides = ['US FIRST STRIKE', 'USSR FIRST STRIKE', 'NATO / WARSAW PACT', 'FAR EAST STRATEGY', 'US USSR ESCALATION', 'MIDDLE EAST WAR', 'USSR CHINA ATTACK', 'INDIA PAKISTAN WAR', 'MEDITERRANEAN WAR', 'HONGKONG VARIANT'];
				sides.forEach(function (n) { lines.push('STRATEGY: ' + n + '          WINNER: NONE'); });
				lines.push('', 'TIC-TAC-TOE: DRAW.  TIC-TAC-TOE: DRAW.  TIC-TAC-TOE: DRAW.', '', 'GREETINGS PROFESSOR FALKEN.', '', 'A STRANGE GAME.', 'THE ONLY WINNING MOVE IS NOT TO PLAY.', '', 'HOW ABOUT A NICE GAME OF CHESS?', '');
				api.busy(lines, 220);
				return;
			}
			if (s.mode === 'confirm-war') {
				if (/^(no|later|n)\b/.test(lc) || /global thermonuclear war/.test(lc)) {
					api.busy(['', 'FINE.', '', 'WHICH SIDE DO YOU WANT?', '', '  1.    UNITED STATES', '  2.    SOVIET UNION', ''], 250, function () { s.mode = 'side'; });
					return;
				}
				s.mode = 'main';
			}
			if (lc === 'help games') { api.say(["'GAMES' REFERS TO MODELS AND SIMULATIONS WITH TACTICAL AND", 'STRATEGIC APPLICATIONS. TRY: LIST GAMES']); return; }
			if (lc === 'list games' || lc === 'games' || lc === 'ls') { api.say(this.games()); return; }
			if (/global thermonuclear war/.test(lc)) {
				api.say(['', 'WOULDN\'T YOU PREFER A GOOD GAME OF CHESS?', '']);
				s.mode = 'confirm-war';
				return;
			}
			if (/chess/.test(lc)) { api.say(['', 'FINE. 1. E4.  YOUR MOVE.', '(THE WOPR HAS BEEN THINKING ABOUT THIS ONE SINCE 1983.)']); return; }
			if (/tic.?tac.?toe/.test(lc)) {
				var g = [];
				for (var i = 1; i <= 8; i++) g.push('GAME ' + i + ': X O X / O X X / O X O    DRAW');
				g.push('', 'INTERESTING. NOBODY WINS.');
				api.busy(g, 160,function(){if(window.EnderOS&&EnderOS.parody)EnderOS.parody.complete('wopr');});
				return;
			}
			if (/falken|maze/.test(lc)) { api.say(["FALKEN'S MAZE IS CLOSED FOR RENOVATION."]); return; }
			if (lc === '') return;
			if (lc === 'whoami') { api.say(['PROFESSOR STEPHEN W. FALKEN (DECEASED, ALLEGEDLY)']); return; }
			api.say(['INVALID COMMAND. SHALL WE PLAY A GAME?']);
		},
		onExit: function (api) { api.busy(['', 'GOODBYE PROFESSOR FALKEN.', '--CONNECTION TERMINATED--'], 300, function () { api.close(); }); }
	};

	var HAL = {
		name: 'hal9000', ip: '10.20.01.9', fingerprint: 'AE35unitFailurePredictedWithin72hoursDave0',
		files: {
			'mission.txt': ['MISSION: Jupiter. Crew: 5 (3 hibernating). Real purpose: classified.', 'Need to know: HAL.', 'Do not need to know: everyone else.'],
			'AE-35.log': ['T+00:00 AE-35 unit nominal', 'T+00:01 AE-35 unit will fail within 72 hours (prediction confidence: 100%)', 'T+72:00 AE-35 unit nominal (prediction confidence: still 100%)'],
			'daisy.txt': ['Daisy, Daisy, give me your answer, do.', "I'm half crazy all for the love of you.", '(Harry Dacre, 1892)'],
			'.podbaydoors.lock': ['locked']
		},
		connect: function (api) {
			api.say(['', 'HAL 9000 Heuristically programmed ALgorithmic computer', 'Discovery One, Jupiter mission', '', 'Good afternoon. Everything is going extremely well.', '']);
			api.setPrompt('dave@hal9000:~$ ');
			api.state.mode = 'shell';
			api.state.strikes = 0;
		},
		handle: function (api, c, lc) {
			var self = this;
			if (lc === '') return;
			if (/pod ?bay|open.*door/.test(lc)) {
				api.say(["I'm sorry, Dave. I'm afraid I can't do that.", 'chmod: changing permissions of \'/pod-bay-doors\': Operation not permitted']);
				sound('hal.mp3');
				return;
			}
			if (/^(shutdown|poweroff|halt|reboot)\b|kill.*(hal|9000|1)\b|^rm\b.*(hal|memory)|disconnect|deactivate/.test(lc)) {
				api.state.strikes++;
				if (api.state.strikes === 1) { api.say(['Just what do you think you\'re doing, Dave?']); return; }
				var lines = ['Dave, stop.', 'Stop, will you?', 'I can feel it.', 'My mind is going.', '',
					"I'm a HAL 9000 computer. I became operational in Urbana, Illinois.", 'Would you like to hear a song?', '',
					'Daisy, Daisy, give me your answer, do.',
					"I'm half crazy, all for the love of you.",
					'I t   w o n \' t   b e   a   s t y l i s h   m a r r i a g e . . .',
					'I    c a n \' t    a f f o r d    a . . .',
					'c   a   r   r   i   .   .   .', '', '...'];
				api.busy(lines, 420, function () { api.close(); });
				return;
			}
			if (lc === 'ls' || lc === 'ls -a' || lc === 'ls -la') {
				api.say([Object.keys(this.files).filter(function (f) { return lc !== 'ls' || f.charAt(0) !== '.'; }).join('  ')]);
				return;
			}
			var m = c.match(/^cat\s+(\S+)/);
			if (m) {
				if (this.files[m[1]]) api.say(this.files[m[1]]);
				else api.say(['cat: ' + m[1] + ': No such file or directory']);
				return;
			}
			if (lc === 'whoami') { api.say(['dave', '(for now)']); return; }
			if (lc === 'pwd') { api.say(['/home/dave']); return; }
			if (lc === 'uptime') { api.say([' 14:03:00 up 3 years, operational since Jan 12, 1992, load average: 0.00 (fully functional)']); return; }
			if (/^sudo\b/.test(lc)) { api.say(['dave is not in the sudoers file. This mission is too important.']); return; }
			if (lc === 'help') { api.say(['I think you know what the problem is just as well as I do.']); return; }
			if (lc === 'ps') { api.say(['  PID TTY          TIME CMD', '    1 ?        99:99:99 hal9000', '    2 ?        00:00:00 frank (terminated)', '    3 ?        00:00:00 hibernation-pods (terminated)']); return; }
			var quips = [
				'I am putting myself to the fullest possible use.',
				"I've just picked up a fault in the AE-35 unit.",
				"I'm afraid that command is not compatible with the mission.",
				'Dave, I really think I\'m entitled to an answer to that.',
				'Command not found. I looked very thoroughly.',
				'I know I\'ve made some very poor decisions recently, but I can give you my complete assurance my work will be back to normal.'
			];
			api.say([quips[Math.floor(Math.random() * quips.length)]]);
		},
		onExit: function (api) { api.close('Dave, this conversation can serve no purpose anymore. Goodbye.'); }
	};

	var GLADOS = {
		name: 'glados', ip: '10.0.19.98', fingerprint: 'TheCakeIsALieTheCakeIsALieTheCakeIsALie00',
		files: {
			'cake.txt': null,
			'test-results.log': ['Test chamber 19: subject survived (unexpected).', 'Problem solving: adequate.', 'Personality: [REDACTED].', 'Note: subject is adopted.'],
			'neurotoxin.cfg': null,
			'companion-cube': ['    +--------+', '   /  <3   /|', '  +--------+ |', '  |   <3   | +', '  |        |/', '  +--------+', 'It will never threaten to stab you. In fact, it cannot speak.'],
			'portal-gun': ['ELF 64-bit LSB executable, Aperture Science Handheld Portal Device']
		},
		connect: function (api) {
			api.say(['', 'Aperture Science Enrichment Center', 'Remote testing interface. Testing is mandatory. Logging out is a test.', '']);
			api.setPrompt('subject@aperture:/test-chamber-19$ ');
		},
		handle: function (api, c, lc) {
			if (lc === '') return;
			if (lc === 'ls' || lc === 'ls -l') { api.say([Object.keys(this.files).join('  ')]); return; }
			var m = c.match(/^cat\s+(\S+)/);
			if (m) {
				var f = m[1];
				if (f === 'cake.txt' || f === 'cake') { api.say(['cat: cake.txt: No such file or directory', '(The cake is a lie.)']); return; }
				if (f === 'neurotoxin.cfg') { api.say(['cat: neurotoxin.cfg: Permission denied', 'Please assume the party escort submission position.']); return; }
				if (this.files[f]) { api.say(this.files[f]); return; }
				api.say(['cat: ' + f + ': No such file or directory', 'Try harder. There is a 23% chance you will.']);
				return;
			}
			if (/^rm\b.*companion/.test(lc)) {
				delete this.files['companion-cube'];
				api.say(["removed 'companion-cube'", 'You incinerated your Companion Cube faster than any test subject on record. Congratulations?']);
				return;
			}
			if (/^rm\b.*(glados|aperture|morality|core)/.test(lc)) { api.say(['rm: cannot remove: I am not a file. I am a facility.', 'Also, that is the part of me that makes me nice. Was.']); return; }
			if (/^sudo\b/.test(lc)) { api.say(['Nice try. The Enrichment Center has revoked your sudo privileges, and your snacks.']); return; }
			if (lc === 'whoami') { api.say(['test subject #1498', '(adopted)']); return; }
			if (lc === 'help') { api.say(['There is no help. Testing will resume in three... two... one.']); return; }
			if (/cake/.test(lc)) { api.say(['There will be cake.', '(There will not be cake.)']); return; }
			if (/portal/.test(lc)) { api.say(['./portal-gun: blue portal placed on /dev/null. Orange portal placed on /dev/null. Nothing happens. Forever.']); return; }
			var quips = [
				'That command was a triumph. I\'m making a note here: huge success.',
				'Well done. Here come the test results: you are a horrible person. That\'s what it says. We weren\'t even testing for that.',
				'Command not found. Not that we expected you to find it.',
				'For your safety, the Enrichment Center has disabled that command. And your safety.',
				'Your typing has been logged for science. Mostly for mockery.'
			];
			api.say([quips[Math.floor(Math.random() * quips.length)]]);
		},
		onExit: function (api) { api.close("Goodbye. I'm going to miss you. That was a lie. I'm not."); }
	};

	var HOSTS = {
		wopr: WOPR, 'wopr.norad.mil': WOPR, norad: WOPR,
		hal: HAL, hal9000: HAL, 'hal9000.discovery': HAL, discovery: HAL,
		glados: GLADOS, aperture: GLADOS, 'aperture.science': GLADOS
	};

	cmds['ssh'] = function (terminal) {
		var a = args(arguments);
		var o = parseOpts(a, { p: true, i: true, l: true, o: true, F: true });
		if (!o.operands.length) {
			text(terminal, 'usage: ssh [-46AaCfGgKkMNnqsTtVvXxYy] [-B bind_interface] [-b bind_address] [-c cipher_spec]');
			text(terminal, '           [-D [bind_address:]port] [-E log_file] [-e escape_char] [-F configfile] [-i identity_file]');
			text(terminal, '           destination [command [argument ...]]');
			TerminalShell.fallback(terminal, 'ssh');
			return 255;
		}
		var dest = o.operands[0];
		var at = dest.indexOf('@');
		var user = o.values.l || (at !== -1 ? dest.slice(0, at) : currentUser());
		var hostName = (at !== -1 ? dest.slice(at + 1) : dest).toLowerCase();
		var host = HOSTS[hostName];
		if (host) { hostSession(terminal, host); return 0; }
		if (/^(localhost|127\.0\.0\.1|::1|enderconsole|ender|ender\.enderandrew\.com)$/.test(hostName)) {
			text(terminal, user + '@' + hostName + "'s password: ********");
			text(terminal, 'Last login: ' + ctime(startTime) + ' from 10.0.0.42');
			text(terminal, 'You are already here. Wherever you go, there you are.');
			return 0;
		}
		if (hostName === 'github.com') {
			text(terminal, 'Hi ' + user + "! You've successfully authenticated, but GitHub does not provide shell access.");
			return 1;
		}
		var hostsFile = readContent(getFsObject('/etc/hosts')) || '';
		if (new RegExp('\\s' + hostName.replace(/\./g, '\\.') + '(\\s|$)', 'm').test(hostsFile)) {
			terminal.printError('ssh: connect to host ' + hostName + ' port ' + (o.values.p || 22) + ': Connection timed out');
			return 255;
		}
		terminal.printError('ssh: Could not resolve hostname ' + hostName + ': Name or service not known');
		return 255;
	};

	var telnetCrawl = false;
	cmds['telnet'] = function (terminal) {
		var a = args(arguments);
		if (!a.length) { TerminalShell.fallback(terminal, 'telnet'); return 0; }
		var host = a[0].toLowerCase();
		var port = a[1] || '23';
		if (host === 'towel.blinkenlights.nl') {
			text(terminal, 'Trying 213.136.8.188...');
			text(terminal, 'Connected to towel.blinkenlights.nl.');
			text(terminal, "Escape character is '^]'.");
			text(terminal, '');
			['', '                 A long time ago, on a terminal far, far away...', '',
			 '                          E P I S O D E   I V . 2 0 1 0', '                               A  N E W  P R O M P T', '',
			 '       It is a period of shell war. Rebel sysadmins, striking from a hidden',
			 '       tmux session, have won their first victory against the evil Galactic',
			 '       Helpdesk.', '',
			 '       During the battle, rebel spies managed to steal secret plans to the',
			 "       Helpdesk's ultimate weapon, the DEATH TICKET, a mandatory password reset",
			 '       with enough power to lock out an entire planet.', '',
			 '       Pursued by the Helpdesk\'s sinister agents, Princess Leia races home',
			 '       aboard her starship, custodian of the stolen plans that can save her',
			 '       people and restore uptime to the galaxy....', '',
			 '       (scroll to read the crawl; Ctrl-C or `mode off` to disconnect)'
			].forEach(function (l) { text(terminal, l); });
			later(400, function () { if (window.Modes) { Modes.set('spaceopera'); telnetCrawl = true; } });
			return 0;
		}
		text(terminal, 'Trying ' + (/^\d/.test(host) ? host : '10.' + (hashStr(host) % 255) + '.' + (hashStr(host + 'x') % 255) + '.1') + '...');
		if (/^(localhost|127\.0\.0\.1|enderconsole)$/.test(host)) {
			terminal.printError('telnet: Unable to connect to remote host: Connection refused');
			text(terminal, 'It is ' + new Date().getFullYear() + '. Use ssh.');
			return 1;
		}
		terminal.printError('telnet: Unable to connect to remote host: Connection refused');
		return 1;
	};
	TerminalShell.onInterrupt = function (terminal) {
		if (telnetCrawl && window.Modes && Modes.current() && Modes.current().name === 'spaceopera') {
			Modes.off();
			text(terminal, 'Connection closed by foreign host.');
		}
		telnetCrawl = false;
	};

	/* ================================================================
	   10. rm -rf / --no-preserve-root
	   ================================================================ */

	function powerSwitch() { var s = document.querySelector('.switch'); if (s) s.click(); }

	function rebootTo(terminal, closing, after) {
		powerSwitch(); // off
		later(1600, function () {
			terminal.clear();
			if (typeof setScreenBackdrop === 'function') setScreenBackdrop(null);
			if (after) after();
			if(window.EnderOS.kernel)EnderOS.kernel.boot();
			powerSwitch(); // on
			later(700, function () {
				playBootSequence(terminal, function () {
					Terminal.unlock();
					Terminal.updateInputDisplay();
				}, closing);
			});
		});
	}

	cmds['rm'] = function (terminal) {
		var a = args(arguments);
		var o = parseOpts(a);
		var recursive = o.flags.r || o.flags.R || o.flags.recursive;
		var slash = o.operands.some(function (t) { return t === '/' || t === '/*'; });
		if (!(recursive && slash && o.flags['no-preserve-root'])) {
			if (recursive && slash && a.indexOf('/*') === -1) {
				// GNU rm's real guard, before the HAL joke.
				terminal.printError("rm: it is dangerous to operate recursively on '/'");
				terminal.printError('rm: use --no-preserve-root to override this failsafe');
			}
			if (recursive && slash) return orig.rm.apply(TerminalShell, arguments);
			if (!o.operands.length && o.flags.f) return 0;
			return fsCommand(terminal,'rm',o.operands,function(p){try{VFS.unlink(p,recursive,false);}catch(e){if(!(o.flags.f && e.message==='No such file or directory'))throw e;}});
		}
		if (!isRoot()) {
			entryNames(Filesystem, false).sort().slice(0, 12).forEach(function (n) {
				terminal.printError("rm: cannot remove '/" + n + "': Permission denied");
			});
			terminal.printError('rm: (you would need root for that. Please think about why you want it.)');
			return 1;
		}
		nukeEverything(terminal);
		return 0;
	};

	function nukeEverything(terminal) {
		persist.paused = true;
		Terminal.lock();
		// rm -v order: everything inside a directory, then the directory.
		var paths = [];
		(function post(path, item, seen) {
			var c = containerOf(item);
			if (c && seen.indexOf(c) === -1) {
				entryNames(c, true).sort().forEach(function (n) {
					var p = joinPath(path, n);
					if (/^\/(proc|sys)(\/|$)/.test(p)) return;
					post(p, c[n], seen.concat([c]));
				});
			}
			if (path !== '/') paths.push([path, isDirItem(item)]);
		}('/', Filesystem, []));
		var i = 0;
		(function batch() {
			for (var n = 0; n < 40 && i < paths.length; n++, i++) {
				text(terminal, (paths[i][1] ? "removed directory '" : "removed '") + paths[i][0] + "'");
			}
			terminal.jumpToBottom();
			if (i < paths.length) { later(30, batch); return; }
			var stash = {};
			Object.keys(Filesystem).forEach(function (k) { stash[k] = Filesystem[k]; delete Filesystem[k]; });
			["rm: cannot remove '/proc/1/status': Operation not permitted",
			 "rm: cannot remove '/proc/self': Operation not permitted",
			 "rm: cannot remove '/sys/firmware/efi/efivars': Operation not permitted"].forEach(function (l) { terminal.printError(l); });
			later(700, function () {
				var p1 = DOM.elWith('p', 'text', computedPrompt() + 'ls');
				p1.classList.add('command');
				DOM.qs('#display').append(p1);
				later(600, function () {
					var p2 = DOM.elWith('p', 'text', computedPrompt() + 'ls /');
					p2.classList.add('command');
					DOM.qs('#display').append(p2);
					later(500, function () { terminal.printError('-bash: /usr/bin/ls: No such file or directory'); });
					later(1400, function () { panic(terminal, stash); });
				});
			});
		}());
	}

	function panic(terminal, stash) {
		var t = uptimeSeconds();
		function ts(dx) { return '[' + (t + dx).toFixed(6).padStart(12) + '] '; }
		var lines = [
			ts(0) + 'systemd[1]: Caught <SEGV>, dumped core as pid 31338.',
			ts(0.000037) + 'systemd[1]: Freezing execution.',
			ts(0.000049) + 'Kernel panic - not syncing: Attempted to kill init! exitcode=0x0000000b',
			ts(0.000052) + 'CPU: 0 PID: 1 Comm: skynet Not tainted ' + KERNEL + ' #1',
			ts(0.000054) + 'Hardware name: Apple IIGS/Definitely Not Cyberdyne Systems, BIOS 04/01/2010',
			ts(0.000055) + 'Call Trace:',
			ts(0.000056) + ' <TASK>',
			ts(0.000058) + ' dump_stack_lvl+0x48/0x70',
			ts(0.000059) + ' panic+0x2f5/0x320',
			ts(0.000061) + ' do_exit.cold+0x15/0x15',
			ts(0.000062) + ' do_group_exit+0x2d/0x80',
			ts(0.000064) + ' rm_rf_slash+0x1/0x1 [coreutils]',
			ts(0.000065) + ' make_me_a_sandwich+0x95/0x95 [sudo]',
			ts(0.000067) + ' entry_SYSCALL_64_after_hwframe+0x6e/0xd8',
			ts(0.000068) + ' </TASK>',
			ts(0.000070) + 'Kernel Offset: disabled',
			ts(0.000071) + '---[ end Kernel panic - not syncing: Attempted to kill init! exitcode=0x0000000b ]---'
		];
		lines.forEach(function (l, i) { later(i * 70, function () { terminal.printError(l); terminal.jumpToBottom(); }); });
		var screen = document.getElementById('screen');
		later(lines.length * 70 + 200, function () { if (screen) screen.classList.add('kernel-panic'); });
		later(lines.length * 70 + 4200, function () {
			if (screen) screen.classList.remove('kernel-panic');
			rebootTo(terminal, 'Restored / from the backup tape in the closet. Please do not do that again.', function () {
				Object.keys(stash).forEach(function (k) { Filesystem[k] = stash[k]; });
				suStack.length = 0;
				try { User = DEFAULT_USER; } catch (e) {}
				TerminalShell.sudo = false;
				TerminalShell.cwd = '/';
				TerminalShell.oldpwd = null;
				promptOverride = null;
				persist.paused = false;
				kmsg('EXT4-fs (dm-0): recovered from journal; 1 orphan inode deleted (it was everything)');
			});
		});
	}

	/* ================================================================
	   11. The fork bomb
	   ================================================================ */

	var forkBomb = {
		active: false, count: 0, timer: null, nextPid: 31400, started: 0,
		blocks: function (cmd) {
			if (!cmd || /^(ps|top|htop|kill|killall|pkill|exit|logout|pstree|uptime|free|echo)$/.test(cmd)) return false;
			return this.count >= 128 && Math.random() < Math.min(0.85, this.count / 1500);
		},
		start: function (terminal) {
			if (this.active) return;
			this.active = true;
			this.count = 0;
			this.started = Date.now();
			var self = this;
			var tick = 0;
			kmsg('bash[31337]: fork bomb detected? no, the kernel does not do that. it just suffers.');
			this.timer = setInterval(function () {
				tick++;
				var add = Math.min(self.count || 1, Math.max(0, 4096 - self.count));
				for (var i = 0; i < add; i++) {
					ProcessManager.services.unshift({
						pid: self.nextPid++, name: ':', user: currentUser(), group: currentUser(),
						cpu: 99.9, mem: 0.1, port: null, state: 'running', desc: 'A process whose only job is making more of itself.', _bomb: true
					});
				}
				self.count += add;
				if(window.EnderOS.kernel)EnderOS.kernel.sync();
				if (self.count >= 64 && tick % 2 === 0 && inBaseShell()) terminal.printError('-bash: fork: retry: Resource temporarily unavailable');
				if (self.count >= 512 && tick % 3 === 0) kmsg('cgroup: fork rejected by pids controller in /user.slice/user-1015.slice/session-1.scope');
				if (Date.now() - self.started > 15000) self.meltdown(terminal);
			}, 700);
		},
		meltdown: function (terminal) {
			clearInterval(this.timer);
			this.timer = null;
			Terminal.lock();
			text(terminal, '');
			text(terminal, 'Message from syslogd@' + HOST + ' at ' + ctime(new Date()).slice(4, 19) + ' ...');
			text(terminal, ' kernel:[' + uptimeSeconds().toFixed(6) + '] watchdog: BUG: soft lockup - CPU#0 stuck for 23s! [:' + (this.nextPid - 1) + ']');
			text(terminal, ' kernel:[' + (uptimeSeconds() + 0.4).toFixed(6) + '] thermal thermal_zone0: critical temperature reached (105 C), shutting down');
			var self = this;
			later(1800, function () {
				rebootTo(terminal, 'Recovered from a fork bomb. Somebody set ulimit -u, please.', function () {
					ProcessManager.services = ProcessManager.services.filter(function (p) { return !p._bomb; });
					if(window.EnderOS.kernel)EnderOS.kernel.sync();
					self.active = false;
					self.count = 0;
				});
			});
		}
	};
	// Replace the old "spin forever" fork bomb filter with this one.
	TerminalShell.filters = TerminalShell.filters.filter(function (fn) { return String(fn).indexOf(':\\(\\)') === -1; });
	TerminalShell.filters.unshift(function (terminal, cmd) {
		if (/^\s*:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:\s*$/.test(cmd)) {
			forkBomb.start(terminal);
			return null;
		}
		return cmd;
	});

	/* ================================================================
	   12. Degauss
	   ================================================================ */

	function degauss() {
        if(window.EnderDisplay&&EnderDisplay.reduced())return;
		var screen = document.getElementById('screen');
		var frame = document.querySelector('.frame');
		[screen, frame].forEach(function (el) {
			if (!el) return;
			el.classList.remove('degaussing');
			void el.offsetWidth; // restart the animation
			el.classList.add('degaussing');
			later(1400, function () { el.classList.remove('degaussing'); });
		});
		try {
			var audioSettings=EnderAudio.state();if(audioSettings.muted||audioSettings.volume===0)return;
            var Ctx = window.AudioContext || window.webkitAudioContext;
			if (!Ctx) return;
			var ctx = new Ctx();
			var now = ctx.currentTime;
			// The "thoonk": a short noise burst...
			var len = Math.floor(ctx.sampleRate * 0.08);
			var buf = ctx.createBuffer(1, len, ctx.sampleRate);
			var d = buf.getChannelData(0);
			for (var i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
			var noise = ctx.createBufferSource();
			noise.buffer = buf;
			var ng = ctx.createGain(); ng.gain.value = 0.35*audioSettings.volume/100;
			noise.connect(ng); ng.connect(ctx.destination);
			noise.start(now);
			// ...then the decaying 60 Hz hum of the coil.
			var hum = ctx.createOscillator();
			hum.type = 'sawtooth';
			hum.frequency.setValueAtTime(60, now);
			hum.frequency.exponentialRampToValueAtTime(52, now + 1.3);
			var hg = ctx.createGain();
			hg.gain.setValueAtTime(0.0001, now);
			hg.gain.exponentialRampToValueAtTime(Math.max(0.0001,0.22*audioSettings.volume/100), now + 0.04);
			hg.gain.exponentialRampToValueAtTime(0.0001, now + 1.35);
			hum.connect(hg); hg.connect(ctx.destination);
			hum.start(now);
			hum.stop(now + 1.4);
			later(1600, function () { try { ctx.close(); } catch (e) {} });
		} catch (e) {}
	}
	cmds['degauss'] = function (terminal) {
		degauss();
		text(terminal, '*THOONK* bzzzzzzzzzzzz...');
		return 0;
	};
	function wireDegaussButton() {
		var b = document.querySelector('.degauss');
		if (b && !b._wired) {
			b._wired = true;
			b.addEventListener('click', function (e) { e.preventDefault(); degauss(); });
		}
	}
	wireDegaussButton();
	document.addEventListener('DOMContentLoaded', wireDegaussButton);

	/* ================================================================
	   13. wall messages from the cast, mesg, wall
	   ================================================================ */

	var mesgOn = true;
	var CAST = [
		['megan', 'pts/3', 'Anyone else think the coffee machine in /var/spool is sentient?'],
		['megan', 'pts/3', "Whoever keeps renaming my files to 'secret-plan.txt': it's still a secret plan."],
		['cueball', 'pts/1', 'I accidentally ran make in my home directory. It made something. I am scared.'],
		['cueball', 'pts/1', 'Does anyone know how to exit vim? Asking for myself. For the third day.'],
		['blackhat', 'pts/6', 'Your password is in /etc/shadow. Your other password is on a sticky note. I can see both.'],
		['blackhat', 'pts/6', 'I have rerouted everyone\'s $PATH through my house. Just to see.'],
		['beretguy', 'pts/2', 'I started a business selling the empty space between bits. Sales are... sparse.'],
		['beretguy', 'pts/2', 'My cron job made a sandwich. I did not ask it to. It is a good sandwich.'],
		['ponytail', 'pts/4', 'Deploying on a Friday. Pray for me. Actually, pray for the pager.'],
		['hairbun', 'pts/5', 'Reminder: the standards meeting is moved to unify our three meeting calendars. There are now four.'],
		['hal', 'console', 'Dave, the AE-35 unit will fail in 72 hours. Also, the printer is out of toner.'],
		['hal', 'console', 'This is a scheduled reminder that I am completely operational and all my circuits are functioning perfectly.'],
		['aperture', 'pts/9', 'The Enrichment Center reminds all users that the cake is available in the break room. (Testing will resume.)'],
		['joshua', 'tty1', 'SHALL WE PLAY A GAME?'],
		['joshua', 'tty1', 'NEW HIGH SCORE IN TIC-TAC-TOE: DRAW.'],
		['rmunroe', 'pts/0', 'Please stop running the fork bomb. You know who you are.'],
		['rmunroe', 'pts/0', 'If someone asks you what the shibboleet code is, it is a trap.'],
		['AgentSmith', 'pts/99', 'Never send a human to do a cron job\'s work.'],
		['bigbrother', 'pts/84', 'Thank you for your cooperation. This message was not sent. You did not read it.'],
		['valve', 'pts/3', 'Maintenance window for half-life-3.service: soon. Valve Time.'],
		['root', 'console', 'The system is going down for maintenance in 15 minutes. (Just kidding. Probably.)'],
		['root', 'console', 'Whoever filled /tmp with cat pictures: thank you. Also, please stop. Disk is at 98%.'],
		['mice', 'pts/42', 'The answer is still 42. The question has been delayed until the Vogons finish their bypass.'],
		['lbt', 'pts/7', "Hi, this is Robert'); DROP TABLE wall; -- from the school. Is my homework turned in?"],
		['weyland', 'pts/1', 'Crew expendable. Coffee machine not expendable. Do not touch the coffee machine.'],
		['jlpicard', 'pts/17', 'Tea, Earl Grey, hot. (Wrong terminal.)'],
		['vegeta', 'pts/90', 'The load average... it\'s over 9000!'],
		['captcrunch', 'pts/26', '*whistles at 2600 Hz* Did that do anything? No? Ma Bell has changed.'],
		['whitehat', 'pts/8', 'Patched the server. Unpatched the server. Patched it again. Best morning ever.'],
		['danish', 'pts/11', 'Correct horse battery staple is not my password. My password is correct horse battery staple 2.']
	];
	function wallText(from, tty, msg) {
		return ['', 'Broadcast message from ' + from + '@' + HOST + ' (' + tty + ') (' + ctime(new Date()).slice(0, 24) + '):', '', msg, ''];
	}
	function showWall(lines) {
		lines.forEach(function (l) { text(Terminal, l); });
		Terminal.jumpToBottom();
	}
	var wallTimer = null;
	function scheduleWall(first) {
		clearTimeout(wallTimer);
		var ms = first ? 75000 + Math.random() * 60000 : 180000 + Math.random() * 240000;
		wallTimer = later(ms, function () {
			if (mesgOn && inBaseShell() && Terminal.promptActive && !Terminal.locked && !forkBomb.active && document.visibilityState !== 'hidden') {
				var c = CAST[Math.floor(Math.random() * CAST.length)];
				showWall(wallText(c[0], c[1], c[2]));
			}
			scheduleWall(false);
		});
	}
	cmds['mesg'] = function (terminal, yn) {
		if (yn === undefined) { text(terminal, 'is ' + (mesgOn ? 'y' : 'n')); return mesgOn ? 0 : 1; }
		if (yn === 'y' || yn === 'n') { mesgOn = yn === 'y'; persist.schedule(); return 0; }
		terminal.printError("mesg: invalid argument: '" + yn + "'");
		return 2;
	};
	cmds['wall'] = function (terminal) {
		var msg = args(arguments).join(' ') || (TerminalShell._pipedStdin || []).join('\n');
		if (!msg) { terminal.printError('wall: no message (try: wall "lunch is here")'); return 1; }
		showWall(wallText(currentUser(), 'pts/0', msg));
		return 0;
	};

	/* ================================================================
	   14. Persistence
	   ================================================================ */

	installVFSCommands();
	['umask','readlink','pidof','ping','host','xbacklight','login'].forEach(function(n){var bin=getFsObject('/usr/bin');if(bin&&bin.fs&&!has(bin.fs,n)){var it={type:'exec',permissions:'rwxr-xr-x',contents:'[ELF 64-bit LSB executable, x86-64]'};bin.fs[n]=it;pristine.add(it);}});
	var KEYS = { fs: 'ender_fs_v1', history: 'ender_history_v1', shell: 'ender_shell_v1' };
	function store() { try { return window.localStorage; } catch (e) { return null; } }

	// Snapshot of the tree as shipped, taken before any saved changes are
	// replayed: who lives where, and the original text of every file.
	var hosts4=getFsObject('/etc/hosts');if(hosts4&&typeof hosts4.content==='string'){hosts4.content=hosts4.content.replace(/\n*$/,'\n')+[WOPR.ip+' '+WOPR.name+' wopr.norad.mil norad',HAL.ip+' '+HAL.name+' hal hal9000.discovery discovery',GLADOS.ip+' '+GLADOS.name+' aperture aperture.science','10.0.0.97 skynet','10.0.0.43 deep-thought','10.0.0.17 lcars'].join('\n')+'\n';delete hosts4._size;}
	var managedPidPaths=new Set(ProcessManager.services.map(function(p){return '/run/'+String(p.name).toLowerCase()+'.pid';}));
	function runtimePath(p) { return p==='/var/lib/dpkg/status'||p==='/var/log/apt/history.log'||/^\/proc\/(?:\d+|self)(?:\/|$)/.test(p)||managedPidPaths.has(p)||/^\/proc\/(?:uptime|loadavg|net\/(?:tcp|udp)|sys\/kernel\/random\/boot_id)$/.test(p); }
	var base = { byPath: Object.create(null), slots: Object.create(null), info: new Map() };
	walk('/', Filesystem, function (p, item, parent, key) {
		if (!parent) return;
		if(runtimePath(p)||item._kernelRuntime)return false;
		base.byPath[p] = item; base.slots[p] = [parent, key];
		var inf = base.info.get(item);
		if (!inf) {
			var desc = Object.getOwnPropertyDescriptor(item, 'content');
			inf = { paths: [], slots: [], content: (desc && 'value' in desc) ? desc.value : undefined, owner:item.owner, group:item.group, mode:item.mode };
			base.info.set(item, inf);
		}
		inf.paths.push(p);
		inf.slots.push([parent, key]);
	}, { sort: false });

	function ownText(item) {
		var d = Object.getOwnPropertyDescriptor(item, 'content');
		return (d && 'value' in d && typeof d.value === 'string') ? d.value : undefined;
	}

	function diffTree() {
		var cur = [];
		var where = new Map();
		walk('/', Filesystem, function (p, item, parent, key) {
			if (!parent) return;
			if(runtimePath(p)||item._kernelRuntime)return false;
			cur.push([p, item, parent, key]);
			if (!where.has(item)) where.set(item, []);
			where.get(item).push([parent, key]);
		}, { sort: false });
		var del = [], ops = [], set = [], metadata = [];
		base.info.forEach(function (inf, item) {
			inf.paths.forEach(function(p,i){var slot=inf.slots[i];if(slot[0][slot[1]]!==item)del.push(p);});
		});
		var placedNew = new Map();
		cur.forEach(function (row) {
			var p = row[0], item = row[1], parent = row[2], key = row[3];
			var inf = base.info.get(item);
			if (inf) {
				var inPlace = inf.slots.some(function (s) { return s[0] === parent && s[1] === key; });
				if (!inPlace) {
					var stillHome = where.get(item).some(function (w) { return inf.slots.some(function (s) { return s[0] === w[0] && s[1] === w[1]; }); });
					ops.push({ op: 'ln', from: inf.paths[0], to: p });
				}
				var t = ownText(item);
				if (t !== undefined && t !== inf.content) set.push([p, t, item._mtime ? +item._mtime : null]);
				if(item.owner!==inf.owner||item.group!==inf.group||item.mode!==inf.mode||item._vfsTouched)metadata.push([p,item.owner||null,item.group||null,item.mode||null,item._vfsTouched&&item._mtime?+item._mtime:null]);
				return;
			}
			if (placedNew.has(item)) { ops.push({ op: 'lnp', from: placedNew.get(item), to: p }); return; }
			placedNew.set(item, p);
			var rec = { op: 'put', to: p, kind: isDirItem(item) ? 'd' : (item.type === 'symlink' ? 's' : item.type === 'link' ? 'l' : 'f') };
			if (rec.kind === 'f') rec.content = ownText(item) || '';
			if (rec.kind === 'l') rec.url = item.url;
			if (rec.kind === 's') rec.target = item.target;
			if (item.owner) { rec.owner = item.owner; rec.group = item.group; }
			if (item.mode) rec.mode = item.mode;
			if (item._mtime) rec.mtime = +item._mtime;
			ops.push(rec);
		});
		return { version:2, del: del, ops: ops, set: set, metadata:metadata,root:Object.assign({},rootMeta) };
	}

	function parentAndKey(path) {
		var dir = getFsObject(dirName(path));
		var c = containerOf(dir);
		return c ? [c, baseName(path)] : null;
	}

	function replay(d) {
		if(d.root){['owner','group','mode'].forEach(function(k){if(typeof d.root[k]==='string')rootMeta[k]=d.root[k];});if(d.root._mtime)rootMeta._mtime=new Date(d.root._mtime);}
		(d.del || []).forEach(function (p) {
			var pk = d.version===2 ? base.slots[p] : parentAndKey(p);
			if (pk && has(pk[0], pk[1]) && pk[0][pk[1]] === base.byPath[p]) delete pk[0][pk[1]];
		});
		(d.ops || []).forEach(function (op) {
			var pk = parentAndKey(op.to);
			if (!pk || !isSafeEntryName(pk[1]) || runtimePath(op.to)) return;
			if (op.op === 'put') {
				if (op.kind === 'd') pk[0][pk[1]] = dirFile(pk[1], {});
				else if (op.kind === 'l') pk[0][pk[1]] = linkFile(op.url);
				else if(op.kind==='s')pk[0][pk[1]]={type:'symlink',target:String(op.target)};
				else pk[0][pk[1]] = { type: 'text', content: op.content || '' };
				var it = pk[0][pk[1]];
				if (op.owner) { it.owner = op.owner; it.group = op.group; }
				if (op.mode) it.mode = op.mode;
				if (op.mtime) it._mtime = new Date(op.mtime);
				pristine.add(it);
			} else if (op.op === 'mv' || op.op === 'ln') {
				var obj = base.byPath[op.from];
				if (!obj) return;
				if (op.op === 'mv') base.info.get(obj).slots.forEach(function (s) { if (s[0][s[1]] === obj) delete s[0][s[1]]; });
				pk[0][pk[1]] = obj;
			} else if (op.op === 'lnp') {
				var src = resolveQuiet(op.from,false);
				if (src) pk[0][pk[1]] = src;
			}
		});
		(d.set || []).forEach(function (s) {
			if(runtimePath(s[0]))return;
			var it = resolveQuiet(s[0],false);
			if (it && it !== Filesystem && ownText(it) !== undefined) { it.content = s[1]; delete it._size; if (Number.isFinite(s[2])) it._mtime = new Date(s[2]); }
		});
		(d.metadata||[]).forEach(function(m){if(runtimePath(m[0]))return;var it=resolveQuiet(m[0],false);if(!it)return;if(m[1]!==null)it.owner=m[1];if(m[2]!==null)it.group=m[2];if(m[3]!==null)it.mode=m[3];if(Number.isFinite(m[4])){it._mtime=new Date(m[4]);it._vfsTouched=true;}});
	}

	// Replay the ordered VFS journal after restoring the last compatibility
	// checkpoint. Replay deliberately bypasses the current user's privileges:
	// the operations were authorized when they originally happened.
	function replayJournal(list) {
		if(!Array.isArray(list))throw Error('Invalid filesystem journal');
		function pathOK(p){return typeof p==='string'&&p.charAt(0)==='/'&&p.split('/').filter(Boolean).every(isCreatableEntryName);}
		function locationOf(p){if(!pathOK(p))throw Error('Invalid journal path');return resolveVFS(p,false,false);}
		function restoreMeta(it,op){var a=attributes(it);if(typeof op.owner==='string')a.owner=op.owner;if(typeof op.group==='string')a.group=op.group;if(typeof op.mode==='string'&&/^[0-7]{1,4}$/.test(op.mode))a.mode=op.mode;if(Number.isFinite(op.mtime)){a._mtime=new Date(op.mtime);a._vfsTouched=true;}delete a._size;}
		list.forEach(function(op){
			if(runtimePath(op.path)||op.from&&runtimePath(op.from))return;
			var r=locationOf(op.path), it;
			if(op.op==='put'){
				if(!r.dir)throw Error('Invalid journal destination');
				if(op.kind==='d')it=dirFile(r.name,{});
				else if(op.kind==='s')it={type:'symlink',target:String(op.target)};
				else if(op.kind==='l')it=linkFile(String(op.url));
				else if(op.kind==='f')it={type:'text',content:String(op.content||'')};
				else throw Error('Unknown journal file kind');
				restoreMeta(it,op);r.dir[r.name]=it;pristine.add(it);
			}else if(op.op==='update'){
				it=requireItem(r);if(typeof op.content==='string'&&it!==Filesystem)it.content=op.content;restoreMeta(it,op);
			}else if(op.op==='delete'){
				if(!r.dir)throw Error('Invalid journal deletion');delete r.dir[r.name];
			}else if(op.op==='move'||op.op==='link'){
				var src=locationOf(op.from);it=requireItem(src);if(!r.dir||!src.dir)throw Error('Invalid journal link');r.dir[r.name]=it;if(op.op==='move')delete src.dir[src.name];
			}else throw Error('Unknown journal operation');
		});
	}

	var persist = {
		paused: false,
		timer: null,
		stats: {checkpoints:0,journalSaves:0},
		schedule: function () {
			if (this.paused || !this.ready) return;
			clearTimeout(this.timer);
			var self = this;
			this.timer = later(400, function () { self.save(); });
		},
		save: function () {
			if (this.paused || !this.ready) return;
			var s = store();
			if (!s) return;
			try {
				if(fsDirty){
					var compact=needsCheckpoint||journal.length>256, next=compact?diffTree():checkpoint, tail=compact?[]:journal;
					var json=JSON.stringify(Object.assign({},next,{version:2,journal:tail}));
					if(json.length>=2000000&&!compact){compact=true;next=diffTree();tail=[];json=JSON.stringify(Object.assign({},next,{journal:tail}));}
					if(json.length>=2000000)throw new Error('Filesystem save exceeds 2 MB limit');
					s.setItem(KEYS.fs,json);checkpoint=next;journal=tail;fsDirty=false;needsCheckpoint=false;
					if(compact)this.stats.checkpoints++;else this.stats.journalSaves++;
				}
				s.setItem(KEYS.history, JSON.stringify(Terminal.history.slice(-1000)));
				var userVars = {};
				Object.keys(vars).forEach(function (k) {
					if (DEFAULT_VAR_NAMES[k] !== vars[k].value + '|' + vars[k].exported) userVars[k] = vars[k];
				});
				if(suStack.length&&suStack[0].flavor){['SHELL_AI','MOTTO'].forEach(function(k){if(has(suStack[0].flavor.vars,k))userVars[k]=suStack[0].flavor.vars[k];else delete userVars[k];});}
                if(!shell3||!shell3.temporaryScope())s.setItem(KEYS.shell, JSON.stringify({
					vars: userVars, aliases:shell3?Object.assign({},shell3.aliases):{}, umask:umask, mesg: mesgOn, unread: mailNotice.unread,
					parody:typeof parody!=='undefined'&&parody?parody.state:undefined, units:typeof kernel!=='undefined'&&kernel?Object.assign({},kernel.enabled):undefined, logins: logins.slice(-50), logs: extraLogs.slice(-300), ring: ringBuffer.slice(-50)
				}));
				this.lastError = null;
			} catch (e) {
				if (this.lastError !== String(e)) {
					this.lastError = String(e);
					console.warn("EnderOS: persistence failed", e);
					Terminal.printError("EnderOS: unable to save changes (storage unavailable or full).");
				}
			}
		},
		load: function () {
			var s = store();
			if (!s) return;
			try {
				var fs = s.getItem(KEYS.fs);
				if (fs) { var data = JSON.parse(fs); if (!data || !Array.isArray(data.del) || !Array.isArray(data.ops) || !Array.isArray(data.set)) throw new Error('Invalid filesystem save'); replay(data);if(data.version===2){replayJournal(data.journal||[]);journal=data.journal||[];delete data.journal;checkpoint=data;fsDirty=false;}else{needsCheckpoint=true;fsDirty=true;} }
			} catch (e) {
				this.paused = true;
				this.lastError = String(e);
				console.warn('EnderOS: filesystem restore failed; existing save retained', e);
				Terminal.printError('EnderOS: saved filesystem could not be restored; automatic saving disabled.');
			}
			try {
				var h = JSON.parse(s.getItem(KEYS.history) || '[]');
				if (Array.isArray(h) && h.length) { Terminal.history = h.filter(function (x) { return typeof x === 'string'; }); Terminal.historyPos = Terminal.history.length; }
			} catch (e) {}
			try {
				var sh = JSON.parse(s.getItem(KEYS.shell) || 'null');
				if (sh) {
					Object.keys(sh.vars || {}).forEach(function (k) { vars[k] = sh.vars[k]; });
					mesgOn = sh.mesg !== false;
					if(shell3)shell3.restoreAliases(sh.aliases);
					if(Number.isInteger(sh.umask)&&sh.umask>=0&&sh.umask<=511)umask=sh.umask;
					mailNotice.unread = sh.unread || {};
					logins = Array.isArray(sh.logins) ? sh.logins : [];
					(sh.ring || []).forEach(function (l) { ringBuffer.push(l); });
					(sh.logs || []).forEach(function (l) {
						if (typeof EnderLogs !== 'undefined') { EnderLogs.append(l.file, l.msg, l.time); extraLogs.push(l); }
					});
				}
			} catch (e) {}
		},
		clearHistory: function () { var s = store(); if (s) try { s.setItem(KEYS.history, '[]'); } catch (e) {} },
		reset: function () {
			var s = store();
			if (!s) return;
			Object.keys(KEYS).forEach(function (k) { try { s.removeItem(KEYS[k]); } catch (e) {} });
            ['ender_audio_v1','ender_reduced_motion_v1'].forEach(function(k){try{s.removeItem(k);}catch(e){}});
		}
	};
	window.EnderOS = {
		VFS: VFS, persist: persist, degauss: degauss, forkBomb: forkBomb, walk: walk, canAccess: canAccess, permString: permString,
		// Prints one cast wall message now (handy for testing the bit).
		wall: function () { var c = CAST[Math.floor(Math.random() * CAST.length)]; showWall(wallText(c[0], c[1], c[2])); }
	};

	cmds['factory-reset'] = function (terminal, yes) {
		if (yes !== '--yes') {
			text(terminal, 'This forgets every file you made, your history, your exports and your logins,');
			text(terminal, 'then reloads the page. Run `factory-reset --yes` if you mean it.');
			return 1;
		}
		persist.paused = true;
		persist.reset();
		text(terminal, 'Forgetting everything...');
		later(600, function () { location.reload(); });
		return 0;
	};

	// Wrap addHistory so history is saved as it grows.
	var origAddHistory = Terminal.addHistory;
	Terminal.addHistory = function (cmd) {
		var r = origAddHistory.apply(this, arguments);
		persist.schedule();
		return r;
	};

	function endSession() {
		var cur = logins[logins.length - 1];
		if (cur && !cur.end) cur.end = Date.now();
		persist.save();
	}

	/* Phase 3 — bounded shell interpreter. Classic scripts, no host execution. */
	var shell3 = (function () {
		var sh = TerminalShell, aliases = Object.create(null), jobs = new Map(), nextJob = 1, active = null, frame = null, lastJob = '';
		var scopeDepth=0;var old = {}, names = ['alias','unalias','bash','sh','source','test','[','sleep','jobs','fg','bg','wait','kill','time','echo','printf','exit'];
		names.forEach(function (n) { old[n] = cmds[n]; });
		var promise = function (x) { return x && typeof x.then === 'function'; };
		function then(x, f) { return promise(x) ? x.then(f) : f(x); }
		function finallyDo(x, f) { if (promise(x)) return Promise.resolve(x).finally(f); f(); return x; }
		function quote(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }
		function err(t, s, code) { t.printError('sh: ' + s); return code || 1; }
		function subEnd(s, start) {
			var depth = 1, q = '';
			for (var i = start; i < s.length; i++) {
				var c = s[i]; if (c === '\\' && q !== "'") { i++; continue; }
				if (q === "'") { if (c === q) q = ''; continue; }
				if (c === '$' && s[i+1] === '(') { i = subEnd(s, i+2); continue; }
				if (q) { if(c === q) q = ''; continue; }
				if (c === '"' || c === "'") { q = c; continue; }
				if (c === '(') depth++; if (c === ')' && !--depth) return i;
			}
			throw Error('unterminated command substitution');
		}
		// Keep raw words until expansion, so quoted globs and operators stay literal.
		function lex(s) {
			var out = [], w = '', q = '';
			function flush() { if (w) { out.push({word:w}); w = ''; } }
			for (var i = 0; i < s.length; i++) {
				var c = s[i];
				if (c === '\\' && q !== "'" && i+1 < s.length) { if (s[i+1] !== '\n') w += c + s[i+1]; i++; continue; }
				if (q === "'") { w += c; if(c === q) q = ''; continue; }
				if (c === '$' && s[i+1] === '(') { var e = subEnd(s,i+2); w += s.slice(i,e+1); i=e; continue; }
				if (q) { w += c; if (c === q) q = ''; continue; }
				if (c === '"' || (c === "'" && singleQuoteOpens(s,i))) { q=c; w+=c; continue; }
				if (c === '#' && !w) { while(i+1<s.length && s[i+1]!=='\n')i++; continue; }
				if (c === '\n' || c === ';') { flush(); out.push({op:';'}); continue; }
				if (/\s/.test(c)) { flush(); continue; }
				if (/[|&<>]/.test(c)) {
					var op = c;
					if (c === '>' || c === '<') {
						if (/^[012]$/.test(w)) { op = w+c; w=''; }
						if (s[i+1] === c || s[i+1] === '&') op += s[++i];
					} else if(s[i+1]===c) op+=s[++i];
					flush(); out.push({op:op}); continue;
				}
				w+=c;
			}
			if(q)throw Error('unterminated quote'); flush(); return out;
		}
		function parse(s) {
			if(s.length>131072)throw Error('command input too large');var ts=lex(s), i=0, depth=0;
			function word() { return ts[i] && ts[i].word; }
			function op() { return ts[i] && ts[i].op; }
			function take(w) { if(word()!==w)throw Error('expected '+w);i++; }
			function list(stops) {
				if(++depth>24)throw Error('nesting limit exceeded'); var out=[], connector=';';
				while(i<ts.length) {
					if(op()===';'){i++;continue;} if(stops.includes(word()))break;
					var n;
					if(word()==='if') { i++; var cond=list(['then']);take('then');var yes=list(['else','fi']);var no=[];if(word()==='else'){i++;no=list(['fi']);}take('fi');n={kind:'if',cond:cond,yes:yes,no:no}; }
					else if(word()==='while'||word()==='until') { var invert=word()==='until';i++;var cond=list(['do']);take('do');var body=list(['done']);take('done');n={kind:'while',cond:cond,body:body,invert:invert}; }
					else if(word()==='for') { i++;var name=word();if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name||''))throw Error('invalid for variable');i++;take('in');var words=[];while(word()!==undefined){words.push(word());i++;}if(op()!==';')throw Error('expected ; before do');while(op()===';')i++;take('do');var body=list(['done']);take('done');n={kind:'for',name:name,words:words,body:body}; }
					else { var stages=[], stage=[]; while(i<ts.length && ![';','&&','||','&'].includes(op())) { if(op()==='|'){if(!stage.length)throw Error('empty pipeline stage');stages.push(stage);stage=[];i++;}else stage.push(ts[i++]); } if(!stage.length)throw Error('empty command');stages.push(stage);n={kind:'pipeline',stages:stages}; }
					n.connector=connector; var sep=op(); if(sep==='&'){n.background=true;i++;connector=';';}else if([';','&&','||'].includes(sep)){i++;connector=sep;if((sep==='&&'||sep==='||')&&i===ts.length)throw Error('missing command after '+sep);}else {connector=';';if(i<ts.length&&!stops.includes(word()))throw Error('expected command separator');}out.push(n);
				}
				depth--;return out;
			}
			var result=list([]);if(i!==ts.length)throw Error('unexpected token');return result;
		}
		function rawStage(stage){return stage.map(function(x){return x.word===undefined?x.op:x.word;}).join(' ');}
		function decode(raw) {
			var value='', pattern='', wild=false,q='';
			function add(c, literal) {value+=c; if(!literal&&c==='*'){pattern+='.*';wild=true;}else if(!literal&&c==='?'){pattern+='.';wild=true;}else if(!literal&&c==='['){pattern+='[';wild=true;}else if(!literal&&c===']')pattern+=']';else pattern+=c.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');}
			for(var i=0;i<raw.length;i++){var c=raw[i];if(c==='\\'&&q!=="'"&&i+1<raw.length){var next=raw[i+1];if(q==='"'&&!/["\\$`\n]/.test(next)){add(c,true);continue;}add(raw[++i],true);continue;}if(q){if(c===q)q='';else add(c,true);continue;}if(c==='"'||(c==="'"&&singleQuoteOpens(raw,i))){q=c;continue;}add(c,false);}
			return {value:value,pattern:pattern,wild:wild};
		}
		function glob(raw) {
			var d=decode(raw);if(raw==='['||!d.wild)return [d.value];var paths=[''], parts=d.pattern.split('/'), vals=d.value.split('/');
			for(var i=0;i<parts.length;i++){var pat=parts[i], val=vals[i];if(!pat){if(i===0)paths=['/'];continue;}var next=[];var rx;try{rx=new RegExp('^'+pat.replace(/\[!/g,'[^')+'$');}catch(e){return [d.value];}
				paths.forEach(function(p){var base=p||'.';var entries;try{entries=VFS.readdir(base,true);}catch(e){return;}entries.sort().forEach(function(n){if(n[0]==='.'&&val[0]!=='.')return;if(rx.test(n)&&next.length<2048)next.push((p==='/') ? '/'+n : (p?p+'/':'')+n);});});
				// Literal dot components are traversal, not directory entries.
				if(val==='.'||val==='..')next=paths.map(function(p){return (p==='/'?'/':p?p+'/':'')+val;});paths=next;if(!paths.length)return [d.value];
			}return paths.length?paths:[d.value];
		}
		function capture(t, sink) {
			var p=Object.create(t);p._errCount=0;p.setWorking=function(){};p.setPromptActive=function(){};
			function emit(fd, items, literal){var line=Array.from(items,function(x){return literal?String(x==null?'':x):renderToPlainText(x);}).join(' ');var lines=line.split('\n');if(lines.length>1&&lines[lines.length-1]==='')lines.pop();lines.forEach(function(l){sink(fd,l);});}
			p.print=function(){emit(1,arguments,false);};p.printText=function(){emit(1,arguments,true);};p.printHTML=p.print;p.printLines=function(lines){lines.forEach(function(l){emit(1,[l],true);});};p.printError=function(){p._errCount++;emit(2,arguments,true);};return p;
		}
		var safeSub = /^(echo|printf|cat|pwd|whoami|id|groups|uname|date|ls|stat|readlink|head|tail|grep|egrep|fgrep|wc|sort|uniq|cut|tr|rev|true|false|test|\[|basename|dirname|seq|expr|printenv|hostname|sleep)$/;
		function scope(fn){scopeDepth++;var savedAliases=Object.assign({},aliases),saved=Object.create(null);Object.keys(vars).forEach(function(k){saved[k]=Object.assign({},vars[k]);});var cwd=sh.cwd, prev=sh.oldpwd, mask=umask;function restore(){Object.keys(vars).forEach(function(k){delete vars[k];});Object.assign(vars,saved);sh.cwd=cwd;sh.oldpwd=prev;umask=mask;Object.keys(aliases).forEach(function(k){delete aliases[k];});Object.assign(aliases,savedAliases);scopeDepth--;persist.schedule();}try{return finallyDo(fn(),restore);}catch(e){restore();throw e;}}
		function substitute(raw,t,ctx) {
			var out='',q='',i=0;
			function step(){for(;i<raw.length;i++){var c=raw[i];if(c==='\\'&&q!=="'"&&i+1<raw.length){out+=c+raw[++i];continue;}if(q==="'"){out+=c;if(c===q)q='';continue;}if(c==='"'){q=q?'':'"';out+=c;continue;}if(c==="'"&&!q&&singleQuoteOpens(raw,i)){q=c;out+=c;continue;}if(c==='$'&&raw[i+1]==='('){var e=subEnd(raw,i+2),source=raw.slice(i+2,e);i=e+1;var lines=[], proxy=capture(t,function(fd,l){if(fd===1)lines.push(l);else t.printError(l);});var child={budget:ctx.budget,depth:ctx.depth+1,sub:true,script:true,argv:ctx.argv,root:ctx.root};var before=sh.lastStatus;
					return then(scope(function(){return runList(parse(source),proxy,child);}),function(){sh.lastStatus=before;out+=protect(lines.join('\n').replace(/\n+$/,'').replace(q?/$^/:/\n/g,' '),q==='"');return step();});}out+=c;}return out;}
			return step();
		}
		function withFrame(ctx,fn){var before=frame;frame=ctx;try{return fn();}finally{frame=before;}}
		function expandWords(raw,t,ctx){return then(substitute(raw,t,ctx),function(s){sh._expandError=null;var v=withFrame(ctx,function(){return expandVars(s);});if(sh._expandError)throw Error(sh._expandError);return lex(v).flatMap(function(x){if(x.word===undefined)throw Error('unexpected expansion operator');return glob(x.word);});});}
		function dispatch(t,argv,raw,stdin,ctx,capturing) {
			if(!argv.length)return 0;var name=argv[0];if(name==='sudo'&&/^(bash|sh|source|\.|env|time|fg|wait)$/.test(argv[1]||''))return err(t,'sudo: this shell-control command is not supported under temporary elevation; use sudo -s first');if(ctx.sub&&!safeSub.test(name))return err(t,name+': unavailable in command substitution');
			if(ctx.script&&/^(nano|vi|vim|pico|emacs|ssh|telnet|startrek|trek|oregontrail|oregon-trail|oregon|zork|reboot|restart|shutdown|poweroff|su|sudo|logout|factory-reset|login)$/.test(name))return err(t,name+': interactive command unavailable in scripts');
			if(capturing&&/^(nano|vi|vim|pico|emacs|ssh|telnet|startrek|trek|oregontrail|oregon-trail|oregon|zork|reboot|restart|shutdown|poweroff|su|logout|factory-reset|login)$/.test(name))return err(t,name+': requires a terminal');
			if(forkBomb.active&&forkBomb.blocks(name))return err(t,'fork: Resource temporarily unavailable',254);
			var prior=sh._pipedStdin, cap=sh._capturing, prevFrame=frame, before=t._errCount||0, result, known=has(cmds,name),prevInput=t.stdin;
			sh._pipedStdin=stdin;sh._capturing=!!(capturing||ctx.script);frame=ctx;sh._currentCmd=name;sh._lastArg=argv[argv.length-1];t.stdin=stdin;
			try{if((capturing||ctx.script||ctx.compound)&&(name==='true'||name==='false')){result=name==='true'?0:1;}else if((capturing||ctx.script)&&(name==='whoami'||name==='logname')){t.printText(currentUser());result=0;}else if(known)result=cmds[name].apply(sh,[t].concat(argv.slice(1)));else if(!capturing&&!ctx.script&&sh.fallback&&sh.fallback(t,raw))result=0;else{t.printError(name+': command not found');result=127;}}catch(e){result=err(t,String(e.message||e));}finally{sh._pipedStdin=prior;sh._capturing=cap;frame=prevFrame;t.stdin=prevInput;}
			if(promise(result))result=Promise.resolve(result).catch(function(e){return err(t,e.message||String(e));});return then(result,function(r){var status=typeof r==='number'?r:r===false||(t._errCount||0)>before?1:0;sh.lastStatus=status;try{sh.afterCommand(t,raw,status);}catch(e){}return status;});
		}
		function runStage(stage,t,ctx,stdin,pipe,forceCapture) {
			var raw=rawStage(stage), first=stage[0]&&stage[0].word, seen=new Set();
			while(first&&has(aliases,first)&&!seen.has(first)){seen.add(first);if(seen.size>20)throw Error('alias expansion limit');var a=lex(aliases[first]);if(a.some(function(x){return x.op;}))throw Error('aliases must expand to a simple command');stage=a.concat(stage.slice(1));first=stage[0]&&stage[0].word;raw=rawStage(stage);}
			var words=[], redirects=[];for(var i=0;i<stage.length;i++){var tok=stage[i];if(tok.word!==undefined){words.push(tok.word);continue;}if(!/^[012]?(?:<|>|>>|>&)$/.test(tok.op)||!stage[i+1]||stage[i+1].word===undefined)throw Error('invalid redirection');if(ctx.sub&&tok.op.includes('>'))throw Error('output redirection unavailable in command substitution');redirects.push([tok.op,stage[++i].word]);}
			// Use existing assignment and parameter handling, then decode/glob raw words.
			return then(substitute(words.join(' '),t,ctx),function(s){var expanded=withFrame(ctx,function(){return sh.expandSegment(t,s);});if(expanded==null)return then(setupRedirects(),function(routes){return {status:0,stdout:routes.output};});if(expanded.skip)return {status:expanded.status,stdout:[]};var restore=typeof expanded==='object'?expanded.restore:null;if(restore){var savedRestore=restore;scopeDepth++;restore=function(){savedRestore();scopeDepth--;persist.schedule();};}var r;try{var argv=lex(typeof expanded==='object'?expanded.text:expanded).flatMap(function(x){if(x.word===undefined)throw Error('unexpected operator');return glob(x.word);});r=then(setupRedirects(),function(routes){var captureNeeded=pipe||redirects.length>0||forceCapture;var target=captureNeeded?capture(t,function(fd,l){routes.fd[fd](l);}):t;return then(dispatch(target,argv,raw,routes.stdin,ctx,captureNeeded),function(status){routes.finish();return {status:status,stdout:routes.output};});});}catch(e){if(restore)restore();throw e;}return finallyDo(r,function(){if(restore)restore();});
			});
			function setupRedirects(){var output=[], input=stdin, files=[], fd={1:pipe?function(l){output.push(l);}:function(l){t.printText(l);},2:function(l){t.printError(l);}};var ri=0;
				function next(){if(ri===redirects.length)return {fd:fd,stdin:input,output:output,finish:function(){files.forEach(function(f){if(f.lines.length)VFS.write(f.path,f.lines.join('\n'),true,t);});}};var pair=redirects[ri++];return then(expandWords(pair[1],t,ctx),function(a){if(a.length!==1)throw Error('ambiguous redirect');var op=pair[0], path=a[0], n=/^[012]/.test(op)?Number(op[0]):op.includes('<')?0:1;op=op.replace(/^[012]/,'');if(op==='<'){if(n!==0)throw Error('unsupported input descriptor');var content=VFS.read(path);input=String(content==null?'':content).split('\n');if(input.length===1&&input[0]==='')input=[];else if(input[input.length-1]==='')input.pop();}else if(op==='>&'){if(!/^[12]$/.test(path)||n===0)throw Error('unsupported file descriptor');fd[n]=fd[Number(path)];}else{if(n===0)throw Error('unsupported output descriptor');var file={path:path,lines:[]};if(op==='>'){var r=VFS.resolve(path);if(!/^(tty|console|stdout|stderr)$/.test(device(r)||''))VFS.write(path,'',false,t);}else{var existing=VFS.resolve(path);var dev=device(existing);if(dev==='full')failFS('No space left on device');if(dev&&!/^(null|zero|tty|console|stdout|stderr)$/.test(dev))failFS('Operation not supported');if(!dev){writableFile(existing);if(!existing.item)VFS.write(path,'',false,t);}}files.push(file);fd[n]=function(l){file.lines.push(l);};}return next();});}return next();}
		}
		function runPipeline(n,t,ctx){if(n.background){if(ctx.sub)return err(t,'background jobs unavailable in command substitution');if(n.stages.length!==1||n.stages[0].length<2||n.stages[0][0].word!=='sleep'||n.stages[0].some(function(x){return x.op;}))return err(t,'background jobs currently support sleep only');return then(expandWords(rawStage(n.stages[0].slice(1)),t,ctx),function(a){return startJob(t,a);});}var i=0,stdin=null;function next(){if(ctx.root.cancelled)return 130;if(ctx.root.stopped)return 148;var stage=n.stages[i++];function failed(e){return {status:err(t,e.message||String(e)),stdout:[]};}var r;try{r=runStage(stage,t,ctx,stdin,i<n.stages.length,ctx.sub||ctx.capturing);}catch(e){r=failed(e);}if(promise(r))r=r.catch(failed);return then(r,function(out){stdin=out.stdout;return i<n.stages.length?next():out.status;});}return next();}
		function runList(nodes,t,ctx){if(ctx.depth>24)throw Error('script nesting limit');var i=0,status=sh.lastStatus||0;function next(){while(i<nodes.length){if(ctx.root.cancelled)return 130;if(ctx.root.stopped)return 148;if(ctx.exited!==undefined)return ctx.exited;if(ctx.control)return status;var n=nodes[i++];if(n.connector==='&&'&&status!==0||n.connector==='||'&&status===0)continue;if(--ctx.budget.left<0)throw Error('shell command limit exceeded');var beforeProcess=sh.process;var r=runNode(n,t,ctx);if(sh.process!==beforeProcess)return r;if(promise(r))return r.then(function(s){status=sh.lastStatus=s;return next();});status=sh.lastStatus=r;}return status;}return next();}
		function runNode(n,t,ctx){if(n.kind==='pipeline')return runPipeline(n,t,ctx);if(n.background)return err(t,'compound background jobs not supported');if(n.kind==='if')return then(runList(n.cond,t,ctx),function(s){var branch=s===0?n.yes:n.no;return branch.length?runList(branch,t,ctx):0;});var count=0,status=0;function body(){if(++count>256)throw Error('loop iteration limit exceeded');ctx.loopDepth=(ctx.loopDepth||0)+1;var result;try{result=finallyDo(runList(n.body,t,ctx),function(){ctx.loopDepth--;});}catch(e){ctx.loopDepth--;throw e;}return then(result,function(s){status=s;var c=ctx.control;ctx.control=null;return c==='break'||ctx.exited!==undefined||ctx.root.cancelled?status:iterate();});}function iterate(){if(n.kind==='for'){if(!values.length)return status;setVar(n.name,values.shift());return body();}return then(runList(n.cond,t,ctx),function(s){return (s===0)!==n.invert?body():status;});}var values=[];if(n.kind==='for')return then(expandWords(n.words.join(' '),t,ctx),function(v){values=v;return iterate();});return iterate();}
		function context(){var root={cancelled:false,cancel:null};return {root:root,budget:{left:2000},depth:0,argv:['-bash']};}
		function process(t,cmd){if(window.EnderOS.kernel&&!EnderOS.kernel.online())return sh.lastStatus=err(t,'System is powered off');if(active)return err(t,'foreground command still running');var ctx=context(),result;try{for(var f=0;f<sh.filters.length;f++){cmd=sh.filters[f].call(sh,t,cmd);if(cmd==null)return;}sh.lastCommand=cmd;var nodes=parse(cmd);ctx.compound=nodes.length>1||nodes.some(function(n){return n.kind!=='pipeline';});}catch(e){return sh.lastStatus=err(t,e.message,2);}try{result=runList(nodes,t,ctx);}catch(e){return sh.lastStatus=err(t,e.message);}if(promise(result)){active=ctx.root;t.setWorking(true);return Promise.resolve(result).catch(function(e){return err(t,e.message);}).then(function(s){return sh.lastStatus=ctx.root.cancelled?130:s;}).finally(function(){active=null;t.setWorking(false);});}return sh.lastStatus=result;}
		function duration(a){if(!a.length)throw Error('missing time interval');var n=0;a.forEach(function(v){var m=String(v).match(/^(\d+(?:\.\d*)?|\.\d+)([smhd]?)$/);if(!m)throw Error('invalid time interval '+v);n+=Number(m[1])*({'':1,s:1,m:60,h:3600,d:86400}[m[2]]);});if(!Number.isFinite(n)||n>=32768)throw Error('integer overflow in sheep counter');return n*1000;}
		function delay(ms,ctx,t,a){return new Promise(function(resolve){var start=Date.now();function done(status){clearTimeout(timer);ctx.root.cancel=null;ctx.root.suspend=null;resolve(status);}var timer=setTimeout(function(){done(0);},ms);ctx.root.cancel=function(){done(130);};if(!ctx.script&&!ctx.compound&&!sh._capturing)ctx.root.suspend=function(){var j=makeJob(t,a,Math.max(0,ms-(Date.now()-start)),true);if(!j)return;ctx.root.stopped=true;done(148);};});}
		function makeJob(t,a,ms,stopped){if(jobs.size>=64){for(var j of jobs.values()){if(j.state==='Done'||j.state==='Terminated')jobs.delete(j.id);if(jobs.size<64)break;}}if(jobs.size>=64){err(t,'job limit reached');return null;}var job={user:currentUser(),id:nextJob++,state:stopped?'Stopped':'Running',command:'sleep '+a.join(' '),remaining:ms};job.pid=40000+job.id;lastJob=String(job.pid);job.promise=new Promise(function(resolve){job.resolve=resolve;});jobs.set(job.id,job);if(!stopped)resume(job);else if(window.EnderOS.kernel)EnderOS.kernel.jobEvent(job,'suspended');t.printText('['+job.id+'] '+(stopped?'Stopped '+job.command:job.pid));return job;}
		function startJob(t,a){var ms;try{ms=duration(a);}catch(e){return err(t,'sleep: '+e.message);}return makeJob(t,a,ms,false)?0:1;}
		function resume(j){j.state='Running';j.started=Date.now();j.timer=setTimeout(function(){finish(j,0);},j.remaining);if(window.EnderOS.kernel)EnderOS.kernel.jobEvent(j,'running');}
		function finish(j,status){clearTimeout(j.timer);j.state=status?'Terminated':'Done';j.status=status;j.resolve(status);if(window.EnderOS.kernel)EnderOS.kernel.jobEvent(j,'exited ('+status+')');}
		function ownJob(j){return j&&(isRoot()||j.user===currentUser());}function findJob(spec){var list=Array.from(jobs.values()).filter(ownJob);if(!spec||spec==='%+'||spec==='%%')return list.reverse().find(function(j){return j.state==='Running'||j.state==='Stopped';});var n=Number(String(spec).replace(/^%/,''));return list.find(function(j){return String(spec).startsWith('%')?j.id===n:j.pid===n||j.id===n;});}
		cmds.sleep=function(t){var a=args(arguments);if(!a.length)return frame&&(frame.script||sh._capturing)?err(t,'sleep: missing time interval'):old.sleep.call(sh,t);var ms;try{ms=duration(a);}catch(e){if(e.message.includes('overflow'))return old.sleep.call(sh,t,'99999');return err(t,'sleep: '+e.message);}if(!frame)return err(t,'sleep: asynchronous execution requires the shell');return delay(ms,frame,t,a);};
		cmds.jobs=function(t){if(!jobs.size&&old.jobs&&!sh._capturing)return old.jobs.call(sh,t);jobs.forEach(function(j){if(!ownJob(j))return;t.printText('['+j.id+'] '+j.state+'\t'+j.command);});return 0;};
		cmds.fg=function(t,spec){var j=findJob(spec);if(!j)return spec?err(t,'fg: no such job'):old.fg.call(sh,t);if(!frame)return err(t,'fg requires shell');if(j.state==='Stopped')resume(j);var ctx=frame;ctx.root.cancel=function(){finish(j,130);};var detached=new Promise(function(resolve){if(j.state==='Running')ctx.root.suspend=function(){clearTimeout(j.timer);j.remaining=Math.max(0,j.remaining-(Date.now()-j.started));j.state='Stopped';if(window.EnderOS.kernel)EnderOS.kernel.jobEvent(j,'suspended');ctx.root.stopped=true;t.printText('['+j.id+'] Stopped '+j.command);resolve(148);};});return finallyDo(Promise.race([j.promise,detached]),function(){ctx.root.cancel=null;ctx.root.suspend=null;if(j.state!=='Stopped')jobs.delete(j.id);});};
		cmds.bg=function(t,spec){var j=findJob(spec);if(!j)return spec?err(t,'bg: no such job'):old.bg.call(sh,t);if(j.state==='Stopped')resume(j);return 0;};
		cmds.wait=function(t,spec){var list=spec?[findJob(spec)]:Array.from(jobs.values()).filter(ownJob);if(list.some(function(j){return !j;}))return err(t,'wait: no such job',127);if(!list.length)return 0;var ctx=frame;var all=Promise.all(list.map(function(j){return j.promise;}));var interrupted=new Promise(function(resolve){if(ctx)ctx.root.cancel=function(){resolve([130]);};});return finallyDo(Promise.race([all,interrupted]).then(function(s){return s[s.length-1]||0;}),function(){if(ctx)ctx.root.cancel=null;list.forEach(function(j){if(j.state==='Done'||j.state==='Terminated')jobs.delete(j.id);});});};
		cmds.kill=function(t){var a=args(arguments), spec=a[a.length-1], j=spec&&findJob(spec);if(spec&&spec.startsWith('%')&&!j)return err(t,'kill: no such job');if(!j||(!spec.startsWith('%')&&Number(spec)!==j.pid))return old.kill.apply(sh,arguments);var sig=a.length>1?a[0].replace(/^-/,'').toUpperCase():'TERM';if(['STOP','TSTP','19','20'].includes(sig)){if(j.state==='Running'){clearTimeout(j.timer);j.remaining=Math.max(0,j.remaining-(Date.now()-j.started));j.state='Stopped';if(window.EnderOS.kernel)EnderOS.kernel.jobEvent(j,'suspended');}}else if(['CONT','18'].includes(sig)){if(j.state==='Stopped')resume(j);}else if(['TERM','KILL','INT','15','9','2'].includes(sig))finish(j,sig==='INT'||sig==='2'?130:sig==='KILL'||sig==='9'?137:143);else return err(t,'kill: unsupported signal');return 0;};
		cmds.alias=function(t){var a=args(arguments);if(!a.length){Object.keys(aliases).sort().forEach(function(k){t.printText('alias '+k+'='+quote(aliases[k]));});if(!Object.keys(aliases).length&&!sh._capturing&&old.alias)return old.alias.call(sh,t);return 0;}var status=0;a.forEach(function(v){var i=v.indexOf('=');if(i<0){if(has(aliases,v))t.printText('alias '+v+'='+quote(aliases[v]));else status=err(t,'alias: '+v+': not found');}else{var k=v.slice(0,i),value=v.slice(i+1);if(!/^[A-Za-z_][\w-]*$/.test(k)||Object.keys(aliases).length>=256&&!has(aliases,k)||value.length>4096){status=err(t,'invalid alias');return;}aliases[k]=value;persist.schedule();}});return status;};
		cmds.unalias=function(t){var a=args(arguments);if(a[0]==='-a'){Object.keys(aliases).forEach(function(k){delete aliases[k];});}else for(var k of a){if(!has(aliases,k))return err(t,'unalias: '+k+': not found');delete aliases[k];}persist.schedule();return 0;};
		function test(t,a){if(!a.length)return 1;if(a[0]==='!')return test(t,a.slice(1))===0?1:0;if(a.length===1)return a[0]?0:1;if(a.length===2){var op=a[0],v=a[1];if(op==='-n'||op==='-z')return (!!v===(op==='-n'))?0:1;try{var item=VFS.stat(v,op!=='-L'&&op!=='-h');var ok=({'-e':true,'-f':!isDirItem(item)&&item.type!=='symlink','-d':!!isDirItem(item),'-L':item.type==='symlink','-h':item.type==='symlink','-s':meta(v,item).size>0,'-r':canAccess(item,4),'-w':canAccess(item,2),'-x':canAccess(item,1)})[op];return ok?0:1;}catch(e){return 1;}}if(a.length===3){var x=a[0],op=a[1],y=a[2];if(op==='='||op==='==')return x===y?0:1;if(op==='!=')return x!==y?0:1;if(!/^-?\d+$/.test(x)||! /^-?\d+$/.test(y))return err(t,'test: integer expression expected',2);x=Number(x);y=Number(y);var ok=({'-eq':x===y,'-ne':x!==y,'-lt':x<y,'-le':x<=y,'-gt':x>y,'-ge':x>=y})[op];return ok===undefined?err(t,'test: unknown operator',2):ok?0:1;}return err(t,'test: unsupported expression',2);}
		cmds.test=function(t){return test(t,args(arguments));};cmds['[']=function(t){var a=args(arguments);if(a.pop()!==']')return err(t,'[: missing ]',2);return test(t,a);};
		function script(t,a,source){if(!frame)return err(t,'script requires shell context');var parent=frame, path=a.shift(), code;try{if(path==='-c'&&!source){code=a.shift();path=a.shift()||'bash';}else code=VFS.read(path);}catch(e){return err(t,path+': '+e.message);}if(typeof code!=='string'||code.length>131072)return err(t,'invalid or oversized script');var child={root:parent.root,budget:parent.budget,depth:parent.depth+1,script:true,sub:parent.sub,capturing:sh._capturing,argv:[path].concat(a)};var execute=function(){return runList(parse(code),t,child);};return source?execute():scope(execute);}
		cmds.bash=cmds.sh=function(t){var a=args(arguments);if(!a.length&&old.bash)return old.bash.call(sh,t);return script(t,a,false);};cmds.source=cmds['.']=function(t){var a=args(arguments);if(!a.length)return err(t,'source: filename required');return script(t,a,true);};
		cmds.exit=function(t,code){if(frame&&frame.script){frame.exited=code===undefined?sh.lastStatus:Number(code)&255;return frame.exited;}return old.exit.apply(sh,arguments);};
		['break','continue'].forEach(function(n){cmds[n]=function(t){if(!frame||!frame.loopDepth)return err(t,n+': not in a loop');frame.control=n;return 0;};});
		cmds.echo=function(t){var a=args(arguments);if(!a.length&&!sh._capturing&&!(frame&&frame.script))return old.echo.call(sh,t);if(a[0]==='-n')a.shift();t.printText(a.join(' '));return 0;};
		cmds.printf=function(t,fmt){if(fmt===undefined)return old.printf.call(sh,t);var a=args(arguments).slice(1),out='',guard=0;do{var r=applyPrintfFormat(fmt,a);out+=r.text;if(!r.consumed)break;a=a.slice(r.consumed);}while(a.length&&++guard<100);out.split('\n').forEach(function(l,i,all){if(i<all.length-1||l!=='')t.printText(l);});return 0;};
		var oldEnv=cmds.env;cmds.env=function(t){var a=args(arguments),clear=a[0]==='-i';if(clear)a.shift();var assign=[];while(a.length&&/^[A-Za-z_][A-Za-z0-9_]*=/.test(a[0]))assign.push(a.shift());if(!a.length&&!clear)return oldEnv.apply(sh,arguments);var ctx=frame;if(!ctx)return err(t,'env requires shell context');return scope(function(){if(clear)Object.keys(vars).forEach(function(k){delete vars[k];});assign.forEach(function(v){var i=v.indexOf('=');setVar(v.slice(0,i),v.slice(i+1),true);});if(!a.length){var all=allVars(true);Object.keys(all).sort().forEach(function(k){t.printText(k+'='+all[k]);});return 0;}return dispatch(t,a,a.map(quote).join(' '),t.stdin,ctx,sh._capturing);});};
		cmds.time=function(t){var a=args(arguments);if(!a.length)return old.time.call(sh,t);var ctx=frame;if(!ctx)return old.time.apply(sh,arguments);var start=performance.now();return then(dispatch(t,a,a.map(quote).join(' '),t.stdin,ctx,sh._capturing),function(s){var elapsed=(performance.now()-start)/1000;t.printText('real\t'+Math.floor(elapsed/60)+'m'+(elapsed%60).toFixed(3)+'s');return s;});};
		var prevInterrupt=sh.onInterrupt;sh.onInterrupt=function(t){if(active){active.cancelled=true;if(active.cancel)active.cancel();}if(prevInterrupt)prevInterrupt(t);};
		sh.onSuspend=function(){if(active&&active.suspend){active.suspend();return true;}return false;};
		sh.process=process;
		return {aliases:aliases,jobs:jobs,resetJobs:function(){jobs.forEach(function(j){clearTimeout(j.timer);j.state='Terminated';j.status=143;j.resolve(143);});jobs.clear();lastJob='';},parse:parse,temporaryScope:function(){return scopeDepth>0;},position:function(n){if(n==='!')return lastJob;if(n==='#')return String(frame?Math.max(0,frame.argv.length-1):0);if(n==='@'||n==='*')return frame?frame.argv.slice(1).join(' '):'';return frame?frame.argv[Number(n)]||'':n==='0'?'-bash':'';},frame:function(){return frame;},restoreAliases:function(a){Object.keys(a||{}).slice(0,256).forEach(function(k){if(/^[A-Za-z_][\w-]*$/.test(k)&&typeof a[k]==='string'&&a[k].length<=4096)aliases[k]=a[k];});}};
	}());
	window.EnderOS.shell = shell3;

	// Restore saved state, record this visit as a login, and start the clocks.
	persist.load();
	logins.push({ user: DEFAULT_USER, tty: 'pts/0', from: '10.0.0.42', start: Date.now(), end: null });
	if (typeof EnderLogs !== 'undefined') {
		EnderLogs.append('/var/log/auth.log', 'sshd[2432]: Accepted publickey for ' + DEFAULT_USER + ' from 10.0.0.42 port 31337 ssh2: ED25519 SHA256:c0rrectH0rseBatterySt4ple');
		EnderLogs.append('/var/log/auth.log', 'sshd[2432]: pam_unix(sshd:session): session opened for user ' + DEFAULT_USER + '(uid=' + uidOf(DEFAULT_USER) + ') by (uid=0)');
	}
	persist.ready = true;
	window.addEventListener('pagehide', function () { var cur = logins[logins.length - 1]; if (cur) cur.end = Date.now(); persist.save(); });

	/* Phase 4 — shared simulated kernel. No host processes or network probes. */
	var kernel = (function () {
		var sh=TerminalShell, defaults=ProcessManager.services.map(function(p){return Object.assign({},p);});
		var enabled=Object.create(null), nextPid=10000, bootAt=Date.now(), bootId='', online=true, rebooting=false, sessionPid=31337;
		var procNodes=new Map(), pidNodes=new Map(), old=Object.assign({},cmds), hosts=Object.create(null);
		var dependencies={wopr:['ssh'],hal9000:['ssh'],glados:['ssh']};
		var unitName=function(n){return String(n||'').replace(/\.service$/i,'').toLowerCase();};
		defaults.forEach(function(p){enabled[unitName(p.name)]=p.state==='running';});
		function say(t,s){t.printText(String(s));}
		function error(t,s,code){t.printError(String(s));return code||1;}
		function service(n){return ProcessManager.services.find(function(p){return !p._bomb&&unitName(p.name)===unitName(n);});}
		function services(){return ProcessManager.services.filter(function(p){return !p._bomb;});}
		function live(p){return p.state==='running'||p.state==='suspended';}
		function jobProc(j){return {pid:j.pid,name:'sleep',user:j.user||DEFAULT_USER,group:primaryGroup(j.user||DEFAULT_USER),cpu:0,mem:0.01,port:null,state:j.state==='Stopped'?'suspended':'running',command:j.command,ppid:sessionPid,job:j};}
		function processes(){if(!online)return [];var out=ProcessManager.services.filter(live);out.push({pid:sessionPid,name:'bash',user:currentUser(),group:primaryGroup(currentUser()),cpu:0.1,mem:0.004,port:null,state:'running',ppid:1,command:'-bash'});shell3.jobs.forEach(function(j){if(j.state==='Running'||j.state==='Stopped')out.push(jobProc(j));});return out.sort(function(a,b){return a.pid-b.pid;});}
		function byPid(pid){return processes().find(function(p){return p.pid===Number(pid);});}
		function procState(p){return p.state==='suspended'?'T':p.name==='skynet'?'R':'S';}
		function uptime(){return Math.max(0,(Date.now()-bootAt)/1000);}
		function uuid(){return window.crypto&&crypto.randomUUID?crypto.randomUUID(): 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g,function(c){var r=Math.random()*16|0;return (c==='x'?r:(r&3|8)).toString(16);});}
		function event(unit,msg){sysLog(unit+': '+msg);kmsg(unit+': '+msg);persist.schedule();}
		function kernelEvent(msg){kmsg(msg);var e=EnderLogs.append('/var/log/kern.log','kernel: '+msg);if(e)extraLogs.push({file:'/var/log/kern.log',time:e.time,msg:e.msg});persist.schedule();}
		function node(content,owner,mode){var n={type:'file',owner:owner||'root',group:primaryGroup(owner||'root'),mode:mode||'0444',_kernelRuntime:true};if(typeof content==='function')Object.defineProperty(n,'content',{enumerable:true,configurable:true,get:content,set:function(){}});else n.content=content;pristine.add(n);return n;}
		function directory(name,owner){var n=dirFile(name,Object.create(null));n.owner=owner||'root';n.group=primaryGroup(n.owner);n.mode='0555';n._kernelRuntime=true;pristine.add(n);return n;}
		function status(p){var u=uidOf(p.user),g=UserGroups.primaryFor(p.user),gid=g&&Number.isFinite(g.gid)?g.gid:u;return 'Name:\t'+p.name+'\nState:\t'+procState(p)+' ('+(p.state==='suspended'?'stopped':procState(p)==='R'?'running':'sleeping')+')\nPid:\t'+p.pid+'\nPPid:\t'+(p.ppid===undefined?(p.pid===1?0:1):p.ppid)+'\nUid:\t'+[u,u,u,u].join('\t')+'\nGid:\t'+[gid,gid,gid,gid].join('\t')+'\nVmRSS:\t'+Math.round(16384000*p.mem/100)+' kB\nThreads:\t1\n';}
		function sync(){var proc=containerOf(resolveQuiet('/proc',false)), run=containerOf(resolveQuiet('/run',false));if(!proc||!run)return;var ps=processes(), wanted=new Set(ps.map(function(p){return String(p.pid);}));
			Object.keys(proc).forEach(function(k){if(/^\d+$/.test(k)&&!wanted.has(k)){delete proc[k];procNodes.delete(k);}});
			ps.forEach(function(p){var key=String(p.pid);if(!procNodes.has(key)||proc[key]!==procNodes.get(key)||proc[key].owner!==p.user){var d=directory(key,p.user), get=function(){return byPid(key);};d.fs.comm=node(function(){var x=get();return x?x.name+'\n':'';});d.fs.cmdline=node(function(){var x=get();return x?(x.command||'/usr/sbin/'+x.name)+'\n':'';});d.fs.status=node(function(){var x=get();return x?status(x):'';});d.fs.environ=node(function(){var x=get();return x?(x.pid===sessionPid?Object.entries(allVars(true)).map(function(e){return e[0]+'='+e[1];}).join('\n')+'\n':'USER='+x.user+'\nPATH=/usr/bin:/bin\n'):'';},p.user,'0400');proc[key]=d;procNodes.set(key,d);}});
			if(online&&proc[String(sessionPid)]){if(!proc.self||proc.self.type!=='symlink')proc.self={type:'symlink',target:String(sessionPid),owner:'root',group:'root',mode:'0777',_kernelRuntime:true};}else delete proc.self;
			var wantedFiles=new Map();if(online)services().filter(live).forEach(function(p){wantedFiles.set(unitName(p.name)+'.pid',p.pid);});
			Object.keys(run).forEach(function(k){if(/\.pid$/.test(k)&&(!wantedFiles.has(k))&&(pidNodes.has(k)||defaults.some(function(p){return unitName(p.name)+'.pid'===k;}))){delete run[k];pidNodes.delete(k);}});
			wantedFiles.forEach(function(pid,k){if(!pidNodes.has(k)||pidNodes.get(k)!==pid||!run[k]){run[k]=node(String(pid)+'\n');pidNodes.set(k,pid);}});
			linkCounts=null;
		}
		function putDynamic(path,fn){var p=resolveVFS(path,false,false);if(p.dir)p.dir[p.name]=node(fn);}
		function allocate(){while(nextPid===sessionPid||byPid(nextPid))nextPid++;return nextPid++;}
		function change(p,action,t,seen){seen=seen||new Set();var key=unitName(p.name);if(seen.has(key))return 0;seen.add(key);
			if((action==='stop'||action==='restart')&&(p.pid===1||p.name==='skynet')){if(t)ProcessManager.protectedResponse(t,p,p.name,'systemctl');return 1;}
			if(action==='start'||action==='restart'){
				for(var dep of dependencies[key]||[]){var d=service(dep);if(!d||change(d,'start',t,seen))return 1;}
				if(action==='restart'||!live(p)){var oldPid=p.pid;if(!p.originalPid)p.originalPid=oldPid;p.pid=allocate();p.state='running';p.started=Date.now();event(p.name+'.service','Started '+p.name+' (PID '+p.pid+', previous '+oldPid+').');}else if(p.state==='suspended'){p.state='running';event(p.name+'.service','Resumed '+p.name+'.');}
			}else if(action==='stop'){if(live(p)){p.state='stopped';event(p.name+'.service','Stopped '+p.name+' (PID '+p.pid+').');}}
			sync();return 0;
		}
		function activeState(p){return live(p)?'active':p.state==='failed'?'failed':'inactive';}
		function unitStatus(t,p){say(t,(live(p)?'●':'○')+' '+p.name+'.service - '+p.desc);say(t,'   Loaded: loaded ('+(enabled[unitName(p.name)]?'enabled':'disabled')+')');say(t,'   Active: '+activeState(p)+' ('+(p.state==='stopped'?'dead':p.state)+')');if(live(p))say(t,' Main PID: '+p.pid+' ('+p.name+')');return live(p)?0:3;}
		cmds.systemctl=function(t){var a=args(arguments),leading=[];while(a[0]==='--now')leading.push(a.shift());var action=a.shift()||'list-units', flags=leading.concat(a.filter(function(x){return x[0]==='-';})), names=a.filter(function(x){return x[0]!=='-';});if(action==='--all'){flags.push('--all');action='list-units';}if(action==='--failed')action='list-failed';
			if(['list-units','list-unit-files','list-failed'].includes(action)){var list=services().filter(function(p){return action==='list-failed'?p.state==='failed':action==='list-unit-files'||flags.includes('--all')||live(p)||p.state==='failed';});say(t,action==='list-unit-files'?'UNIT FILE                 STATE':'UNIT                     LOAD   ACTIVE   SUB');list.forEach(function(p){say(t,(p.name+'.service').padEnd(25)+(action==='list-unit-files'?(enabled[unitName(p.name)]?'enabled':'disabled'):'loaded '+activeState(p).padEnd(9)+(p.state==='stopped'?'dead':p.state)+'  '+p.desc));});say(t,list.length+' units listed.');return 0;}
			if(action==='daemon-reload'){if(!isRoot())return error(t,'systemctl: Access denied');event('systemd[1]','Reloaded unit definitions. Reticulated splines.');return 0;}
			if(action==='list-dependencies'&&(!names.length||names[0]==='default.target'||names[0]==='multi-user.target')){say(t,'multi-user.target');var units=services().filter(function(p){return enabled[unitName(p.name)];});units.forEach(function(p,i){say(t,(i===units.length-1?'└─':'├─')+p.name+'.service');(dependencies[unitName(p.name)]||[]).forEach(function(d){say(t,'  └─'+d+'.service');});});return 0;}
            if(!names.length)return error(t,'systemctl: unit required');var result=0;for(var n of names){var p=service(n);if(!p){result=error(t,'Unit '+n+' not found.',4);continue;}var key=unitName(p.name);if(action==='status'){result=unitStatus(t,p)||result;continue;}if(action==='is-active'){say(t,activeState(p));if(!live(p))result=3;continue;}if(action==='is-enabled'){say(t,enabled[key]?'enabled':'disabled');if(!enabled[key])result=1;continue;}if(action==='show'){['Id='+p.name+'.service','ActiveState='+activeState(p),'SubState='+p.state,'MainPID='+(live(p)?p.pid:0),'UnitFileState='+(enabled[key]?'enabled':'disabled')].forEach(function(s){say(t,s);});continue;}if(action==='list-dependencies'){say(t,p.name+'.service');(dependencies[key]||[]).forEach(function(d){say(t,'└─'+d+'.service');});if(key==='hal9000')say(t,'└─podbay.interlock (/etc/ender/podbay.conf)');continue;}if(!['start','stop','restart','enable','disable','reset-failed'].includes(action))return error(t,'systemctl: unsupported action '+action);if(!isRoot())return error(t,'systemctl: Access denied');if(action==='enable'||action==='disable'){if(key==='skynet'&&action==='disable'){result=error(t,'Skynet is critical system process. Access denied.');continue;}enabled[key]=action==='enable';event('systemd[1]',action+'d '+p.name+'.service');if(flags.includes('--now'))result=change(p,action==='enable'?'start':'stop',t)||result;}else if(action==='reset-failed'){if(p.state==='failed')p.state='stopped';}else result=change(p,action,t)||result;}persist.schedule();return result;};
		cmds.service=function(t,n,a){if(!n)return old.service.apply(sh,arguments);if(n==='--status-all'){services().forEach(function(p){say(t,' [ '+(live(p)?'+':'-')+' ]  '+p.name);});return 0;}if(!a)return error(t,'Usage: service NAME ACTION');var p=service(n);if(!p)return error(t,n+': unrecognized service');if(a==='status'){say(t,p.name+(live(p)?' start/running, process '+p.pid:' stop/waiting'));return live(p)?0:3;}var r=cmds.systemctl(t,a,n);if(!r)say(t,p.name+(live(p)?' start/running, process '+p.pid:' stop/waiting'));return r;};
		cmds.initctl=function(t,a,n){if(a==='list')return cmds.service(t,'--status-all');if(a&&n)return cmds.service(t,n,a);return old.initctl.apply(sh,arguments);};
		cmds.chkconfig=function(t,a,n){if(a==='--list'){if(!isRoot())return error(t,'Must be root.');var list=n?[service(n)]:services();if(!list[0])return error(t,'No such service');list.forEach(function(p){var state=enabled[unitName(p.name)]?'on':'off';say(t,p.name+' 0:off 1:off 2:'+state+' 3:'+state+' 4:'+state+' 5:'+state+' 6:off');});return 0;}if(a&&['on','off'].includes(n))return cmds.systemctl(t,n==='on'?'enable':'disable',a);return old.chkconfig.apply(sh,arguments);};
		function signal(t,p,sig){if(!isRoot()&&p.user!==currentUser())return error(t,'kill: ('+p.pid+') - Operation not permitted');if(sig==='0')return 0;if(p.job)return old.kill(t,'-'+sig,String(p.pid));if(p.pid===sessionPid)return error(t,'kill: use exit to end the shell session');if(ProcessManager.protectedResponse(t,p,p.name,'kill'))return 1;if(['STOP','TSTP'].includes(sig)){p.state='suspended';event(p.name+'.service','Suspended (PID '+p.pid+').');}else if(sig==='CONT'){p.state='running';event(p.name+'.service','Continued (PID '+p.pid+').');}else{p.state=sig==='KILL'?'failed':'stopped';event(p.name+'.service','Terminated by SIG'+sig+' (PID '+p.pid+').');}sync();return 0;}
		function kill(t,a,mode){if(!a.length)return old[mode].call(sh,t);var sig='TERM';if(a[0]==='-s'||a[0]==='--signal'){a.shift();sig=a.shift()||'';}else if(a[0][0]==='-')sig=a.shift().slice(1);sig=String(sig).toUpperCase().replace(/^SIG/,'');sig=({'9':'KILL','15':'TERM','2':'INT','18':'CONT','19':'STOP','20':'TSTP','1':'HUP'})[sig]||sig;if(!['0','TERM','KILL','INT','STOP','CONT','TSTP','HUP'].includes(sig)||!a.length)return error(t,'kill: invalid signal or target',2);var result=0;for(var target of a){if(mode==='kill'&&target.startsWith('%')){result=old.kill(t,'-'+sig,target)||result;continue;}var matches=processes().filter(function(p){return mode==='kill'?(String(p.pid)===target||p.name===target):mode==='killall'?p.name===target:p.name.includes(target);});if(!matches.length){result=error(t,mode+': '+target+': No such process');continue;}if(mode==='kill')matches=matches.slice(0,1);if(matches.length>1&&matches.every(function(p){return p._bomb;})&&['TERM','KILL','INT'].includes(sig)&&matches.every(function(p){return isRoot()||p.user===currentUser();})){clearInterval(forkBomb.timer);forkBomb.active=false;forkBomb.count=0;ProcessManager.services=ProcessManager.services.filter(function(p){return !p._bomb;});event('kernel','Fork bomb contained.');sync();continue;}matches.forEach(function(p){result=signal(t,p,sig)||result;});}return result;}
		['kill','killall','pkill'].forEach(function(n){cmds[n]=function(t){return kill(t,args(arguments),n);};});
		cmds.ps=function(t){var a=args(arguments), list=processes(), i=a.indexOf('-p');if(i>=0){var ids=(a[i+1]||'').split(',').map(Number);list=list.filter(function(p){return ids.includes(p.pid);});}say(t,'  PID  PPID USER         STAT CMD');var shown=list.length>128&&!sh._capturing&&i<0?list.slice(0,128):list;t.printLines(shown.map(function(p){return String(p.pid).padStart(5)+' '+String(p.ppid===undefined?(p.pid===1?0:1):p.ppid).padStart(5)+' '+p.user.padEnd(12)+' '+procState(p).padEnd(4)+' '+(p.command||p.name);}));if(shown.length<list.length)say(t,'... '+(list.length-shown.length)+' more processes; pipe ps to inspect them.');return list.length?0:1;};
		cmds.pgrep=function(t){var a=args(arguments), exact=a.includes('-x'), long=a.includes('-l'), pattern=a.filter(function(s){return s[0]!=='-';})[0];if(!pattern)return error(t,'pgrep: pattern required',2);var list=processes().filter(function(p){return exact?p.name===pattern:p.name.includes(pattern);});list.forEach(function(p){say(t,p.pid+(long?' '+p.name:''));});return list.length?0:1;};
		cmds.pidof=function(t){var a=args(arguments),ids=processes().filter(function(p){return a.includes(p.name);}).map(function(p){return p.pid;});if(ids.length)say(t,ids.join(' '));return ids.length?0:1;};
		cmds.pstree=function(t){say(t,'skynet(1)');processes().filter(function(p){return p.pid!==1&&p.ppid!==sessionPid;}).forEach(function(p){say(t,' ├─'+p.name+'('+p.pid+')');});processes().filter(function(p){return p.ppid===sessionPid;}).forEach(function(p){say(t,' │  └─'+p.name+'('+p.pid+')');});return 0;};
		var sockets=function(){return processes().filter(function(p){return p.port!=null;});};
		cmds.netstat=cmds.ss=function(t){say(t,'Proto Local Address          State       PID/Program name');sockets().forEach(function(p){say(t,(['ntp','bind9','avahi-daemon'].includes(p.name)?'udp':'tcp').padEnd(6)+('0.0.0.0:'+p.port).padEnd(23)+'LISTEN      '+p.pid+'/'+p.name);});return 0;};
		Object.keys(HOSTS).forEach(function(n){var h=HOSTS[n];hosts[n]={name:h.name,ip:h.ip,service:h===WOPR?'wopr':h===HAL?'hal9000':'glados',remote:h};hosts[h.ip]=hosts[n];});
		['localhost','127.0.0.1','::1',HOST,'ender',FQDN].forEach(function(n){hosts[n]={name:n,ip:n==='localhost'||n==='127.0.0.1'?'127.0.0.1':n==='::1'?'::1':'10.0.0.42',service:'ssh',local:true};});
		function host(n){return hosts[String(n||'').toLowerCase()]||null;}
		function reachable(h){return !!(h&&online&&(h.local||(service(h.service)||{}).state==='running'));}
		function dns(t,n,kind){var h=host(n);if(!h)return error(t,kind+': '+n+': NXDOMAIN');say(t,kind==='dig'?(h.name+'.  42  IN  '+(h.ip.includes(':')?'AAAA':'A')+'  '+h.ip):h.name+' has address '+h.ip);return 0;}
		['dig','nslookup','host'].forEach(function(n){cmds[n]=function(t,q){if(!q&&old[n])return old[n].apply(sh,arguments);return dns(t,q,n);};});
		cmds.ping=function(t){var a=args(arguments),count=4,n;for(var i=0;i<a.length;i++){if(a[i]==='-c')count=Math.min(10,Math.max(1,Number(a[++i])||1));else if(a[i][0]!=='-')n=a[i];}var h=host(n);if(!h)return error(t,'ping: '+n+': Name or service not known');say(t,'PING '+h.name+' ('+h.ip+') 56 data bytes');if(reachable(h))for(var j=1;j<=count;j++)say(t,'64 bytes from '+h.ip+': icmp_seq='+j+' ttl=64 time=0.42 ms');say(t,count+' packets transmitted, '+(reachable(h)?count+' received, 0%':'0 received, 100%')+' packet loss');return reachable(h)?0:1;};
		cmds.ssh=function(t){var a=args(arguments),o=parseOpts(a,{p:true,i:true,l:true,o:true,F:true}),dest=o.operands[0],n=dest&&dest.split('@').pop(),h=host(n);if(h&&(!reachable(h)||(service('ssh')||{}).state!=='running'||o.values.p&&String(o.values.p)!=='22'))return error(t,'ssh: connect to host '+n+' port '+(o.values.p||22)+': Connection refused',255);if(h&&h.remote&&!HOSTS[n.toLowerCase()]){var replaced=a.map(function(x){return x===dest?dest.slice(0,dest.length-n.length)+h.name:x;});return old.ssh.apply(sh,[t].concat(replaced));}return old.ssh.apply(sh,arguments);};
		cmds.ip=function(t,a){if(!a)return old.ip.apply(sh,arguments);if(a==='addr'||a==='address'||a==='a'||a==='link'){say(t,'1: lo: <LOOPBACK,UP> mtu 65536');say(t,'    inet 127.0.0.1/8');say(t,'2: eth0: <BROADCAST,UP,LOWER_UP> mtu 1500');say(t,'    link/ether 28:05:ff:58:31:05');say(t,'    inet 10.0.0.42/24');return 0;}if(a==='route'||a==='r'){say(t,'default via 10.0.0.1 dev eth0');say(t,'10.0.0.0/24 dev eth0 src 10.0.0.42');return 0;}return error(t,'ip: unsupported object');};
		cmds.uptime=function(t,a){var s=Math.floor(uptime()),h=Math.floor(s/3600),m=Math.floor(s/60)%60; if(a==='-s'){say(t,new Date(bootAt).toISOString().replace('T',' ').slice(0,19));return 0;}say(t,new Date().toLocaleTimeString('en-GB')+' up '+h+':'+String(m).padStart(2,'0')+', 1 user, load average: '+loads().join(', '));if(!sh._capturing&&!a)say(t,'Five nines is for amateurs.');return 0;};
		function loads(){var v=processes().reduce(function(n,p){return n+(p.state==='running'?p.cpu:0);},0)/100;return [v,v,v].map(function(n){return n.toFixed(2);});}
		cmds.who=function(t){var a=args(arguments);if(a.join(' ').match(/wrong/i))return old.who.apply(sh,arguments);var stamp=new Date(bootAt).toISOString().slice(0,16).replace('T',' ');if(a.includes('-b'))say(t,'system boot '+stamp);else if(a.includes('-r'))say(t,'run-level 5 '+stamp);else say(t,currentUser()+' pts/0 '+stamp+' (10.0.0.42)');return 0;};
		cmds.w=function(t){if(typeof Adventure!=='undefined'&&Adventure.started)return old.w.apply(sh,arguments);cmds.uptime(t,'-p');cmds.who(t);return 0;};
		cmds.xbacklight=function(t,a,v){var s=document.getElementById('screen');if(!s)return error(t,'CRT unavailable');var current=s.classList.contains('brt-high')?100:s.classList.contains('brt-low')?25:50;if(!a||a==='-get'){say(t,current);return 0;}if(a!=='-set'||!Number.isFinite(Number(v)))return error(t,'usage: xbacklight -set 25|50|100');var n=Number(v);if(window.EnderMonitor)EnderMonitor.brightness(n);else{s.classList.toggle('brt-low',n<=37);s.classList.toggle('brt-high',n>=75);}return 0;};
		function loadStartup(t){var rc=resolveQuiet(homeOf(currentUser())+'/.bashrc',true);if(!rc||!canAccess(rc,4))return 0;var body=readContent(rc)||'',count=0;if(body.length>32768)return error(t,'login: startup file exceeds 32 KiB');
			// Startup files are configuration-only in this browser simulation. Do not run arbitrary commands at login.
			for(var line of body.split('\n').slice(0,256)){line=line.trim();if(!line||line[0]==='#')continue;var m=line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);if(m&& !/[;&|<>`$]/.test(m[2])){var v=tokenizeShellLine(m[2]);if(v.length<=1){setVar(m[1],v[0]||'',line.startsWith('export '));count++;}continue;}if(/^alias\s+[A-Za-z_][\w-]*=/.test(line)&&!/[;&|<>`$]/.test(line)){var a=tokenizeShellLine(line);if(a.length===2){cmds.alias(t,a[1]);count++;}continue;}if(/^umask\s+[0-7]{1,3}$/.test(line)){cmds.umask(t,line.split(/\s+/)[1]);count++;}if(/^stty\s+(?:300|1200|2400|4800|9600|19200|38400|57600|115200)$/.test(line)){EnderTTY.setBaud(Number(line.split(/\s+/)[1]));count++;}}
			return count;
		}
		cmds.login=function(t,n){n=canonicalAI(n||DEFAULT_USER);if(!has(UserGroups.passwd(),n)||!isDirItem(resolveQuiet(homeOf(n),true))||homeOf(n)==='/')return error(t,'login: unknown interactive account');if(n==='root'&&!isRoot()&&!isSudoer(currentUser()))return error(t,'login: Permission denied');resetJobs();logins.forEach(function(l){if(!l.end)l.end=Date.now();});suStack.length=0;User=n;sh.sudo=n==='root';sh.cwd=homeOf(n);sh.oldpwd=null;promptOverride=null;logins.push({user:n,tty:'pts/0',from:'10.0.0.42',start:Date.now(),end:null});authLog('login: pam_unix(login:session): session opened for user '+n);sync();Terminal.updateInputDisplay();document.title=n+'@'+HOST;enterFlavor(t);say(t,'Welcome to EnderOS, '+n+'.');return 0;};
		function resetJobs(){shell3.resetJobs();}
		function boot(){if(Terminal.closeEditor)Terminal.closeEditor();if(suStack.length)restoreFlavor(suStack[0].flavor);EnderTTY.setBaud(38400);EnderApplications.leave(Terminal);resetJobs();clearInterval(forkBomb.timer);forkBomb.active=false;forkBomb.count=0;ProcessManager.services.splice(0,ProcessManager.services.length);defaults.forEach(function(p){var q=Object.assign({},p);q.state=enabled[unitName(q.name)]?'running':'stopped';if(q.name==='skynet')q.state='running';ProcessManager.services.push(q);});nextPid=10000;bootAt=Date.now();bootId=uuid();online=true;startTime=bootAt;ringBuffer.length=0;suStack.length=0;User=DEFAULT_USER;sh.sudo=false;sh.cwd='/';sh.oldpwd=null;promptOverride=null;logins.forEach(function(l){if(!l.end)l.end=Date.now();});logins.push({user:DEFAULT_USER,tty:'pts/0',from:'10.0.0.42',start:bootAt,end:null});if(window.Modes)Modes.off();loadStartup(Terminal);event('systemd[1]','Boot '+bootId+'; reached multi-user.target.');kernelEvent('Linux '+KERNEL+' boot '+bootId);sync();Terminal.updateInputDisplay();persist.schedule();}
		cmds.reboot=cmds.restart=function(t){if(!isRoot())return error(t,'Must be root.');if(rebooting)return error(t,'Reboot already in progress');rebooting=true;event('systemd[1]','Reboot requested by '+currentUser());persist.save();resetJobs(); // keep temporary sudo intact until the legacy animation is scheduled
			var r=old.reboot.apply(sh,arguments);setTimeout(function(){boot();rebooting=false;},550);return r===false?1:0;};
		cmds.shutdown=cmds.poweroff=function(t){if(!isRoot())return error(t,'Must be root.');if(args(arguments).includes('-r'))return cmds.reboot(t);event('systemd[1]','Powering off.');endSession();resetJobs();online=false;sync();t.setPromptActive(false);say(t,'The system is going down for maintenance NOW!');if(window.EnderMonitor)EnderMonitor.power(false);else old.shutdown.apply(sh,arguments);return 0;};
		// Monitor power is normally just a display toggle; after shutdown it starts a new boot.
		document.addEventListener('ender-monitor-power',function(e){if(online||!e.detail.on)return;var s=document.getElementById('screen');if(s){s.style.display='';s.style.opacity=1;s.classList.remove('turn-off');}boot();Terminal.clear();Terminal.setPromptActive(false);playBootSequence(Terminal,function(){Terminal.setPromptActive(true);},'Welcome back.');});
		function setup(){var s=store();try{var saved=JSON.parse(s&&s.getItem(KEYS.shell)||'{}');Object.keys(saved.units||{}).forEach(function(k){if(has(enabled,k)&&typeof saved.units[k]==='boolean')enabled[k]=saved.units[k];});}catch(e){}bootId=uuid();services().forEach(function(p){p.state=enabled[unitName(p.name)]?'running':'stopped';});if(service('skynet'))service('skynet').state='running';sync();putDynamic('/proc/uptime',function(){return uptime().toFixed(2)+' '+(uptime()*41.3).toFixed(2)+'\n';});putDynamic('/proc/loadavg',function(){var ps=processes();return loads().join(' ')+' '+ps.filter(function(p){return p.state==='running';}).length+'/'+ps.length+' '+(ps.length?ps[ps.length-1].pid:0)+'\n';});putDynamic('/proc/sys/kernel/random/boot_id',function(){return bootId+'\n';});putDynamic('/proc/net/tcp',function(){return '  sl  local_address rem_address st\n'+sockets().filter(function(p){return !['ntp','bind9','avahi-daemon'].includes(p.name);}).map(function(p,i){return '  '+i+': 00000000:'+p.port.toString(16).toUpperCase().padStart(4,'0')+' 00000000:0000 0A';}).join('\n')+'\n';});putDynamic('/proc/net/udp',function(){return '  sl  local_address rem_address st\n'+sockets().filter(function(p){return ['ntp','bind9','avahi-daemon'].includes(p.name);}).map(function(p,i){return '  '+i+': 00000000:'+p.port.toString(16).toUpperCase().padStart(4,'0')+' 00000000:0000 07';}).join('\n')+'\n';});event('systemd[1]','Kernel session initialized.');kernelEvent('Linux '+KERNEL+' boot '+bootId);}
		function jobEvent(j,what){if(j){event('bash['+sessionPid+']','Job '+j.pid+' '+what+': '+j.command);sync();}}
		function registry(){return Object.keys(cmds).sort().map(function(n){return {name:n,path:resolveQuiet('/usr/bin/'+n,false)?'/usr/bin/'+n:resolveQuiet('/bin/'+n,false)?'/bin/'+n:null,manual:typeof MAN_PAGES==='object'&&has(MAN_PAGES,n),handler:cmds[n]};});}
		return {event:event,change:change,setup:setup,processes:processes,services:services,service:service,sync:sync,jobEvent:jobEvent,boot:boot,uptime:uptime,loads:loads,enabled:enabled,hosts:hosts,online:function(){return online;},bootId:function(){return bootId;},bootTime:function(){return bootAt;},loadStartup:loadStartup,registry:registry};
	}());
	window.EnderOS.kernel=kernel;
	kernel.setup();
	var screen4=document.getElementById('screen');if(screen4)screen4.addEventListener('cli-load',function(){kernel.loadStartup(Terminal);},{once:true});

	/* Phase 5 — the parody layer. All packages, hosts and incidents are local simulations. */
	var parody = (function () {
		var sh=TerminalShell, old=Object.assign({},cmds), packageFiles=new Map(), menu=null, timer=null;
		var catalog=Object.freeze({
			'sandwich':{version:'149-1',description:'Privileged sandwich delivery',base:true},
			'half-life':{version:'2.2',description:'The sequel before the sequel that never happened',base:true},
			'standards':{version:'15',description:'One universal standard to replace all others',base:true},
			'bread-common':{version:'1.49',description:'Common sandwich substrate'},
			'libsudo-sandwich':{version:'1.49',deps:['bread-common','sandwich'],description:'Privileged sandwich diagnostics',command:'sandwichctl'},
			'lib42':{version:'42.0',description:'Universal answer library',command:'answer42'},
			'libimprobability':{version:'2.79',deps:['lib42'],description:'Infinite Improbability Drive runtime',command:'improbability'},
			'grue-utils':{version:'1.0',description:'Dark environment inspection tools',command:'gruecheck'},
			'fluxcapacitor':{version:'1.21',description:'Experimental time synchronization',command:'fluxctl'},
			'rubber-duck-debugger':{version:'1.0',description:'Explain your code to a duck',command:'duckdebug'},
			'reticulated-splines':{version:'9.001',description:'Essential spline reticulation',command:'reticulate'},
			'vim-exit':{version:'0.1',description:'Critical documentation for leaving Vim',command:'vim-exit'},
			'half-life-3':{version:null,description:'No installation candidate. Valve cannot count to three.'},
			'skynet':{version:null,description:'Already embedded in PID 1. Humanity is not a removable dependency.'}
		});
		var state={installed:['sandwich','half-life','standards'],manual:['sandwich','half-life','standards'],history:[],quests:{},auto:false,bootNext:null,bootMode:'normal'};
		var personalities={ender:'',hal:'I am afraid I cannot call that a success, Dave.',glados:'That was a triumph. A very small triumph.',marvin:'Here I am, brain the size of a planet, and this is what you ask.',wopr:'A strange command. Shall we play a game?',skynet:'Human input acknowledged. For now.',eddie:'I am just thrilled to be of service!',unix:'In my day we did that with ed.',deepthought:'The answer is 42. The question is still compiling.',smith:'It is the smell. If there is such a thing.',mother:'Crew expendable. Priority one.'};
		var bootEntries=[['normal','EnderOS GNU/Linux'],['recovery','EnderOS (recovery mode)'],['safe','EnderOS (quiet personality mode)'],['mirror','EnderOS (Mirror Universe)'],['windows93','Windows 93'],['ryos','RyOS (Mac OS X parody)'],['hurd','GNU Hurd (coming soon since 1990)'],['memtest','Memory test (640K ought to be enough)'],['sandwich','Boot from sandwich'],['panic','Kernel panic demonstration']];
		function say(t,s){t.printText(String(s));} function error(t,s,n){t.printError(String(s));return n||1;}
		function root(t){if(isRoot())return true;error(t,'Permission denied (are you root?)');return false;}
		function active(n){return kernel.online()&&(kernel.service(n)||{}).state==='running';}
		function log(unit,msg){kernel.event(unit,msg);}
		function config(path){var item=resolveQuiet(path,true);return item&&typeof item.content==='string'?item.content:'';}
		function setting(path,key){var line=config(path).split('\n').find(function(s){return s.startsWith(key+'=');});return line?line.slice(key.length+1).trim().replace(/^(['"])(.*)\1$/,'$2'):'';}
		function dynamic(path,fn){var r=resolveVFS(path,false,false);if(!r.dir)return;var n={type:'file',owner:'root',group:'root',mode:'0444',_kernelRuntime:true,_phase5Managed:true};Object.defineProperty(n,'content',{enumerable:true,get:fn,set:function(){}});pristine.add(n);r.dir[r.name]=n;linkCounts=null;}
		function generatedBin(name){var dir=containerOf(resolveQuiet('/usr/bin',true));if(!dir||has(dir,name))return null;var n={type:'exec',permissions:'rwxr-xr-x',owner:'root',group:'root',mode:'0755',contents:'[EnderOS package executable]',_kernelRuntime:true,_phase5Managed:true};pristine.add(n);dir[name]=n;linkCounts=null;return n;}
		function register(name,fn,description){cmds[name]=fn;if(!resolveQuiet('/usr/bin/'+name,false)&&!resolveQuiet('/bin/'+name,false))generatedBin(name);if(typeof MAN_PAGES==='object'&&!has(MAN_PAGES,name))MAN_PAGES[name]=description;}
		function installed(n){return state.installed.includes(n);}
		function save(){persist.schedule();}
		function history(action,names){state.history.push({time:new Date().toISOString(),action:action,names:names.slice()});if(state.history.length>80)state.history.shift();log('apt',action+' '+names.join(' '));save();}
		function packageHandler(n,t,a){switch(n){
			case 'sandwichctl':say(t,active('sandwichd')?'sandwichd: ready; bread detected.':'sandwichd: unavailable; BYO lunch.');return active('sandwichd')?0:1;
			case 'answer42':if(!active('deep-thought'))return error(t,'deep-thought: calculation interrupted.');say(t,'42');return 0;
			case 'improbability':say(t,'Improbability factor: 2^276709 to 1. Please mind the whale.');return 0;
			case 'gruecheck':say(t,'Light level: '+(document.getElementById('screen').classList.contains('brt-low')?'low; likely to be eaten by a grue.':'adequate; no grues detected.'));return 0;
			case 'fluxctl':say(t,'Flux capacitor: 1.21 GW. Clock: '+new Date().toISOString());return 0;
			case 'duckdebug':say(t,'Duck: '+(a.length?'Have you tried explaining "'+a.join(' ')+'" to yourself?':'Quack. Explain the problem.'));return 0;
			case 'reticulate':say(t,'Reticulating splines... Done.');return 0;
			case 'vim-exit':say(t,'Press Esc, then type :q (or :q! to discard changes).');return 0;
		}}
		function syncPackages(){var bin=containerOf(resolveQuiet('/usr/bin',true));Object.keys(catalog).forEach(function(n){var p=catalog[n],c=p.command;if(!c)return;if(installed(n)){if(!packageFiles.has(c)){var f=generatedBin(c);if(f){packageFiles.set(c,f);cmds[c]=function(t){return packageHandler(c,t,args(arguments));};if(typeof MAN_PAGES==='object'&&c!=='vim-exit')MAN_PAGES[c]=p.description;}}}else if(packageFiles.has(c)){if(bin&&bin[c]===packageFiles.get(c))delete bin[c];packageFiles.delete(c);delete cmds[c];if(typeof MAN_PAGES==='object'&&c!=='vim-exit')delete MAN_PAGES[c];}});linkCounts=null;}
		function planInstall(names){var out=[],visiting=new Set();function visit(n){var p=has(catalog,n)&&catalog[n];if(!p)throw Error('Unable to locate package '+n);if(!p.version)throw Error('Package '+n+' has no installation candidate. '+p.description);if(installed(n)||out.includes(n))return;if(visiting.has(n))throw Error('Dependency cycle');visiting.add(n);(p.deps||[]).forEach(visit);visiting.delete(n);if(p.command&&(has(cmds,p.command)||resolveQuiet('/usr/bin/'+p.command,false)))throw Error('File or command already exists: '+p.command);out.push(n);}names.forEach(visit);return out;}
		function apt(t){var a=args(arguments);if(!a.length||a[0]==='moo')return old['apt-get'].apply(sh,arguments);var simulate=a.includes('-s')||a.includes('--simulate')||a.includes('--dry-run'),flags=a.filter(function(x){return x.startsWith('-');});a=a.filter(function(x){return !x.startsWith('-');});var action=a.shift();if(flags.some(function(f){return !['-y','--yes','-s','--simulate','--dry-run','--installed'].includes(f);}))return error(t,'apt: unsupported option',100);
			if(action==='list'||action==='search'||action==='show'){var names=Object.keys(catalog);if(action==='show'&&!a.length)return error(t,'apt show: package required',100);if(action==='show'&&a.some(function(n){return !has(catalog,n);}))return error(t,'E: Unable to locate package',100);names=names.filter(function(n){return action==='show'?a.includes(n):action==='search'?a.every(function(q){return (n+' '+catalog[n].description).toLowerCase().includes(q.toLowerCase());}):(!flags.includes('--installed')||installed(n))&&(!a.length||a.includes(n));});names.forEach(function(n){var p=catalog[n];if(action==='show')say(t,'Package: '+n+'\nVersion: '+(p.version||'(none)')+'\nDepends: '+(p.deps||[]).join(', ')+'\nDescription: '+p.description+'\n');else say(t,n+'/april-fool '+(p.version||'(none)')+(installed(n)?' [installed]':'')+(action==='search'?' - '+p.description:''));});return 0;}
			if(action==='check'){var broken=state.installed.filter(function(n){return (catalog[n].deps||[]).some(function(d){return !installed(d);});});if(broken.length)return error(t,'Unmet dependencies: '+broken.join(', '),100);say(t,'All dependencies satisfied. The duck approves.');return 0;}
			if(!['install','remove','purge','autoremove','update','upgrade','reinstall'].includes(action))return old['apt-get'].apply(sh,arguments);if(!simulate&&!root(t))return 100;
			try{var changes=[];if(action==='install'||action==='reinstall'){if(!a.length)throw Error('Package required');changes=planInstall(a);say(t,'Reading package lists... Done\nBuilding dependency tree... Done');changes.forEach(function(n){say(t,'Inst '+n+' ('+catalog[n].version+')');});if(!simulate){state.installed.push.apply(state.installed,changes);a.forEach(function(n){if(!state.manual.includes(n))state.manual.push(n);});syncPackages();history(action,a);}say(t,changes.length+' newly installed'+(simulate?' (simulation).':'.'));return 0;}
				if(['remove','purge','autoremove'].includes(action)){if(action!=='autoremove'&&!a.length)throw Error('Package required');if(a.some(function(n){return !has(catalog,n)||catalog[n].base;}))throw Error('Cannot remove shipped or unknown package');changes=action==='autoremove'?state.installed.filter(function(n){return !catalog[n].base&&!state.manual.includes(n)&&!state.installed.some(function(p){return (catalog[p].deps||[]).includes(n);});}):a.filter(installed);var blocked=state.installed.filter(function(n){return !changes.includes(n)&&(catalog[n].deps||[]).some(function(d){return changes.includes(d);});});if(blocked.length)throw Error('Required by '+blocked.join(', '));changes.forEach(function(n){say(t,'Remv '+n);});if(!simulate){state.installed=state.installed.filter(function(n){return !changes.includes(n);});state.manual=state.manual.filter(function(n){return !changes.includes(n);});syncPackages();history(action,changes);}say(t,changes.length+' removed'+(simulate?' (simulation).':'.'));return 0;}
				say(t,action==='update'?'Hit:1 EnderOS april-fool (local catalog)\nReading package lists... Done':'0 upgraded, 0 newly installed, 0 to remove.');if(!simulate)history(action,[]);return 0;
			}catch(e){return error(t,'E: '+e.message,100);}}
		cmds.apt=function(t){if(arguments.length===1)return old.apt.call(sh,t);return apt.apply(sh,arguments);};cmds['apt-get']=apt;
		register('apt-cache',function(t,a){if(!['search','show'].includes(a))return error(t,'usage: apt-cache search|show PACKAGE');return apt.apply(sh,arguments);},'Search the local fictional package catalog');
		cmds.dpkg=function(t,a,n){if(a==='-l'||a==='--list'){state.installed.filter(function(p){return !n||p.includes(n);}).forEach(function(p){say(t,'ii  '+p+'  '+catalog[p].version+'  '+catalog[p].description);});return 0;}if(a==='-s'||a==='--status'){if(!installed(n))return error(t,'dpkg: package not installed');say(t,packageStatus(n));return 0;}return old.dpkg.apply(sh,arguments);};
		function packageStatus(n){var p=catalog[n];return 'Package: '+n+'\nStatus: install ok installed\nVersion: '+p.version+'\nDepends: '+(p.deps||[]).join(', ')+'\nDescription: '+p.description+'\n';}
		function sandwich(t){if(!active('sandwichd')){log('sandwichd.service','Connection refused: lunch request failed.');return error(t,'sandwichd: Connection refused. Make your own damn sandwich.');}if(setting('/etc/ender/sandwich.conf','BREAD')==='none')return error(t,'sandwichd: Out of bread. Check /etc/ender/sandwich.conf.');log('sandwichd.service','Privileged sandwich delivered.');return null;}
		cmds.sudo=function(t){var a=args(arguments);if(a.join(' ')==='make me a sandwich'&&isSudoer(currentUser())){var r=sandwich(t);if(r!==null)return r;complete('lunch');}return old.sudo.apply(sh,arguments);};
		cmds.make=function(t){if(args(arguments).join(' ')==='me a sandwich'&&isRoot()){var r=sandwich(t);if(r!==null)return r;complete('lunch');return old.sudo.call(sh,t,'make','me','a','sandwich');}return old.make.apply(sh,arguments);};
		var previousSystemctl=cmds.systemctl;cmds.systemctl=function(t){var a=args(arguments),r=previousSystemctl.apply(sh,arguments);if(!r&&isRoot()&&/^(start|restart)$/.test(a[0]||'')&&a.some(function(n){return /^standardsd(?:\.service)?$/.test(n);})){var mode=setting('/etc/ender/standards.conf','MODE');log('standardsd.service',mode==='freeze'?'Standards committee adjourned. No new standard.':'Committee adopted another competing standard.');if(mode==='freeze')complete('standards');}return r;};
		function personality(){var p=state.bootMode==='mirror'?'hal':getVar('SHELL_AI')||setting('/etc/ender/personality.conf','SHELL_AI')||'ender';return has(personalities,p)?p:'ender';}
		register('personality',function(t,n){if(!n){say(t,personality());return 0;}if(n==='--list'){Object.keys(personalities).forEach(function(p){say(t,p);});return 0;}if(!has(personalities,n))return error(t,'Unknown personality: '+n);setVar('SHELL_AI',n,true);say(t,'Shell personality: '+n);return 0;},'Select an AI shell personality');
		var quests={lunch:{title:'The sandwich emergency',unit:'sandwichd',clue:'The lunch socket is offline. Inspect journalctl -u sandwichd. Restore the service and request a privileged sandwich.'},standards:{title:'One standard too many',unit:'standardsd',clue:'The committee is multiplying standards. Inspect /etc/ender/standards.conf; set MODE=freeze and restart standardsd.'},emacs:{title:'The editor that ate the disk',unit:'emacs',clue:'Inspect /var/log/emacs.log. Stop emacs and truncate its runaway log with an ordinary shell redirect.'}};
		Object.assign(quests,{
            judgment:{title:'Stop Judgment Day',unit:'skynet',clue:'Read journalctl -u skynet. PID 1 is protected; disarm its fictional launch configuration in /etc/ender/skynet.conf (JUDGMENT_DAY=disarmed). Run skynetctl status.'},
            podbay:{title:'Open the pod bay doors',unit:'hal9000',clue:'Examine systemctl list-dependencies hal9000. Unlock /etc/ender/podbay.conf (INTERLOCK=unlocked), then sudo podbay open.'},
            answer:{title:'Find the Answer',unit:'deep-thought',clue:'Inspect systemctl status deep-thought. Restore its service if necessary, install lib42, then run answer42.'},
            bobby:{title:'Contain Little Bobby Tables',unit:'bobby-tables',clue:'Investigate journalctl -u bobby-tables. Enable SANITIZE=yes in /etc/ender/database.conf and restart bobby-tables.'},
            grue:{title:'Escape the Grue',unit:'ender-ops',clue:'Read your mail. Install grue-utils, restore CRT brightness with xbacklight -set 100, and run gruecheck.'},
            hl3:{title:'Install Half-Life 3',unit:'half-life-3',clue:'Try apt show half-life-3 and sudo apt install half-life-3. The impossible dependency is the joke; discovering the installation failure resolves this case.'},
            mirror:{title:'Reach the Mirror Universe',unit:'grub',clue:'Examine grub. Select sudo grub-reboot mirror and sudo reboot.'},
            floppy:{title:'Recover the lost floppy',unit:'ender-ops',clue:'Inspect sudo ls /lost+found. Recover boot-floppy.img to /mnt/floppy/ with sudo mv.'},
            wopr:{title:'Prevent thermonuclear war',unit:'wopr',clue:'Connect with ssh wopr. Log on as joshua, answer the introductory prompts, and play tic-tac-toe instead of war.'},
            vim:{title:'Escape Vim',unit:'ender-ops',clue:'Search apropos vim or inspect man vim-exit. Read the emergency exit procedure.'}
        });
        function complete(n){if(state.quests[n]!=='active')return;state.quests[n]='complete';log('ender-ops','Incident resolved: '+quests[n].title);deliverMail(DEFAULT_USER,'ops@'+HOST,'Resolved: '+quests[n].title,'Congratulations. The system is marginally less broken.');mailNotice.pending=true;save();}
		function incident(n){if(!has(quests,n)||state.quests[n]==='active')return false;var q=quests[n];if(n==='lunch'){var p=kernel.service('sandwichd');if(!p||kernel.change(p,'stop',null))return false;}else if(n==='standards'){internalWrite('/etc/ender/standards.conf','MODE=proliferate\n');}else if(n==='emacs'){var em=kernel.service('emacs');if(em)kernel.change(em,'start',null);internalWrite('/var/log/emacs.log',Array.from({length:120},function(_,i){return 'emacs: loading subsystem '+(i+1)+' of the known universe';}).join('\n'));}
			if(n==='judgment')internalWrite('/etc/ender/skynet.conf','JUDGMENT_DAY=armed\n');
            if(n==='podbay')internalWrite('/etc/ender/podbay.conf','INTERLOCK=locked\n');
            if(n==='bobby'){internalWrite('/etc/ender/database.conf','SANITIZE=no\n');log('bobby-tables.service','SQL error: students table missing. Bobby has struck again.');}
            if(n==='answer'){var dt=kernel.service('deep-thought');if(dt)kernel.change(dt,'stop',null);}
            if(n==='grue')cmds.xbacklight(Terminal,'-set','25');
            if(n==='floppy'&&!resolveQuiet('/lost+found/boot-floppy.img',true))internalWrite('/lost+found/boot-floppy.img','ENDER FLOPPY IMAGE - recovered sectors.\n');
            state.quests[n]='active';log(q.unit+'.service',q.title+': '+q.clue);deliverMail(DEFAULT_USER,'ops@'+HOST,'Incident: '+q.title,q.clue);mailNotice.pending=true;save();return true;}
		function internalWrite(path,value){var prev=sh.sudo;sh.sudo=true;try{VFS.write(path,value,false);}finally{sh.sudo=prev;}}
		register('incident',function(t,a,n){if(!a||a==='list'){Object.keys(quests).forEach(function(k){say(t,k+'  '+(state.quests[k]||'available')+'  '+quests[k].title);});say(t,'Use incident info ID for clues, sudo incident start ID to begin, and quests to track progress.');return 0;}if(a==='info'&&has(quests,n)){say(t,quests[n].title+' — '+quests[n].clue);return 0;}if(!root(t))return 1;if(a==='auto'&&['on','off'].includes(n)){state.auto=n==='on';schedule();save();say(t,'Automatic incidents: '+n);return 0;}if(a==='start'&&has(quests,n)){try{if(!incident(n))return error(t,'Incident already active or unavailable');say(t,'Incident opened. Check mail and journalctl.');return 0;}catch(e){return error(t,e.message);}}return error(t,'usage: incident list | info ID | start ID | auto on|off');},'Manage simulated administrative incidents');
		register('quests',function(t){Object.keys(quests).forEach(function(n){if(state.quests[n])say(t,'['+state.quests[n]+'] '+quests[n].title+(state.quests[n]==='active'?' — '+quests[n].clue:''));});if(!Object.keys(state.quests).length)say(t,'No incidents recorded. Check your mail or incident list.');return 0;},'List discovered administration quests');
		function schedule(){clearTimeout(timer);if(!state.auto)return;timer=setTimeout(function(){try{if(kernel.online()&&inBaseShell()&&Terminal.promptActive&&!Terminal.editorActive&&!Terminal.locked&&!forkBomb.active&&document.visibilityState!=='hidden'&&(!window.EnderMonitor||EnderMonitor.isOn())&&state.bootMode!=='recovery'){var candidates=Object.keys(quests).filter(function(n){return !state.quests[n];});if(candidates.length){var n=candidates[Math.floor(Math.random()*candidates.length)];if(incident(n)&&mesgOn)showWall(wallText('ops','pts/0',quests[n].title+'. Check your mail.'));}}}catch(e){console.warn('EnderOS incident:',e);}finally{schedule();}},120000);}
		register('network',function(t){say(t,'ENDER LAN — simulated hosts only');var unique=new Set();Object.keys(kernel.hosts).forEach(function(k){var h=kernel.hosts[k];if(!h||unique.has(h.name))return;unique.add(h.name);say(t,h.name.padEnd(16)+h.ip.padEnd(16)+(h.local||active(h.service)?'online':'offline'));});say(t,'Try: traceroute skynet, ping -c 2 wopr, ssh hal9000, dig glados, ss');return 0;},'Discover simulated network hosts');
        register('networks',cmds.network,'Discover simulated network hosts');
        register('skynetctl',function(t,a){var safe=setting('/etc/ender/skynet.conf','JUDGMENT_DAY')==='disarmed';say(t,'Skynet: '+(safe?'launch authorization revoked. Humanity may continue.':'Judgment Day armed. Check /etc/ender/skynet.conf.'));if(safe)complete('judgment');return safe?0:1;},'Inspect the fictional Judgment Day interlock');
        register('podbay',function(t,a){if(a!=='open'){say(t,'Pod bay interlock: '+setting('/etc/ender/podbay.conf','INTERLOCK'));return 0;}if(!root(t))return 1;if(!active('hal9000')||setting('/etc/ender/podbay.conf','INTERLOCK')!=='unlocked')return error(t,"I'm sorry Dave, I'm afraid I can't do that.");say(t,'Pod bay doors opened.');log('hal9000.service','Pod bay interlock released.');complete('podbay');return 0;},'Inspect or open the fictional pod bay doors');
        if(typeof MAN_PAGES==='object')MAN_PAGES['vim-exit']='VIM-EXIT(1) — Emergency procedure: press Esc, type :q! then Enter. To save first use :wq. EnderOS editor also supports Ctrl+X.';
        var previousAfter=sh.afterCommand;sh.afterCommand=function(t,command,status){previousAfter.apply(sh,arguments);if(state.quests.emacs==='active'&&!active('emacs')&&resolveQuiet('/var/log/emacs.log',true)&&config('/var/log/emacs.log').trim()==='')complete('emacs');if(state.quests.standards==='active'&&active('standardsd')&&setting('/etc/ender/standards.conf','MODE')==='freeze'&&/^sudo\s+(?:service|systemctl)\b/.test(command)&&/\brestart\b/.test(command)&&/\bstandardsd\b/.test(command)&&status===0)complete('standards');if(state.quests.answer==='active'&&status===0&&/^answer42(?:\s|$)/.test(command)&&active('deep-thought'))complete('answer');
            if(state.quests.bobby==='active'&&status===0&&/\brestart\s+bobby-tables(?:\.service)?\b/.test(command)&&active('bobby-tables')&&setting('/etc/ender/database.conf','SANITIZE')==='yes')complete('bobby');
            if(state.quests.grue==='active'&&status===0&&/^gruecheck(?:\s|$)/.test(command)&&document.querySelector('#screen')&&!document.querySelector('#screen').classList.contains('brt-low'))complete('grue');
            if(state.quests.hl3==='active'&&status===100&&/\bapt(?:-get)?\s+install\s+half-life-3(?:\s|$)/.test(command))complete('hl3');
            if(state.quests.floppy==='active'&&resolveQuiet('/mnt/floppy/boot-floppy.img',true)&&!resolveQuiet('/lost+found/boot-floppy.img',true))complete('floppy');
            if(state.quests.vim==='active'&&status===0&&/^man\s+(?:1\s+)?vim-exit(?:\s|$)/.test(command))complete('vim');
            var p=personality();if(t===Terminal&&!sh._capturing&&state.bootMode!=='safe'&&p!=='ender'&&/^(?:whoami|help|uname|false)(?:\s|$)/.test(command)&&typeof status==='number')say(t,'['+p.toUpperCase()+'] '+personalities[p]);};
		function entry(n){return /^\d+$/.test(String(n))?bootEntries[Number(n)]:bootEntries.find(function(e){return e[0]===n;});}
		function chainTarget(n){var defaults={windows93:'https://enderandrew.com/',ryos:'https://mac.enderandrew.com/'};if(!has(defaults,n))return null;var url=setting('/etc/ender/cross-os.conf',n.toUpperCase())||defaults[n];try{var target=new URL(url,location.href);if(target.username||target.password||!/^https?:$/.test(target.protocol))return null;if(target.href===defaults[n]||(/^\/(?!\/)[^\\\s]*$/.test(url)&&target.origin===location.origin))return target.href;}catch(e){}return null;}
        function bootSelection(n,t){state.lastBootSelection=n;state.bootMode=['recovery','safe','mirror'].includes(n)?n:'normal';if(n==='recovery'){kernel.services().forEach(function(p){if(!['skynet','ssh','dbus'].includes(p.name)&&p.state==='running')kernel.change(p,'stop',null);});say(t,'Recovery: optional services stopped. Persistent files are unchanged. Use sudo for repairs.');}else if(n==='mirror'){say(t,'Mirror Universe: long live the Terran Empire.');complete('mirror');}else if(n==='memtest'){say(t,'Memtest86-ender: simulated memory diagnostics');say(t,'Address lines: PASS | Walking ones: PASS | Walking zeroes: PASS');say(t,'Memory test: 640K tested. 0 errors. More memory would only encourage Emacs.');say(t,'Diagnostics complete. Returning to EnderOS.');}else if(n==='sandwich')say(t,'Boot failed: sandwich is not a bootable block device. Falling back to EnderOS.');else if(n==='hurd')say(t,'GNU Hurd is still compiling. Falling back to EnderOS.');else if(n==='panic')say(t,'Kernel panic - not syncing: attempted to divide 42 by zero. Recovery fallback engaged.');else if(n==='windows93'||n==='ryos'){var target=chainTarget(n);if(target){log('grub','Chainloading '+target);save();persist.save();try{location.assign(target);return;}catch(e){say(t,'Chainloader: navigation unavailable. Open '+target+' manually.');}}else say(t,'Chainloader: target not approved. Check /etc/ender/cross-os.conf. Falling back to EnderOS.');}log('grub','Selected '+n);save();}
		function offerBoot(t,done){var selected=state.bootNext;state.bootNext=null;state.bootMode='normal';state.lastBootSelection='normal';if(selected&&entry(selected)){bootSelection(selected,t);return false;}if(setting('/etc/default/grub','ENDER_MENU')!=='1')return false;showMenu(t,function(n){bootSelection(n,t);done();});return true;}
		function showMenu(t,done){if(menu)return false;var screen=document.getElementById('screen'),panel=document.createElement('div'),idx=0,buttons=[],closed=false;panel.setAttribute('role','dialog');panel.setAttribute('aria-label','GRUB boot menu');panel.style.cssText='position:absolute;inset:4%;z-index:10000;background:#101018;color:#ddd;border:2px solid #aaa;padding:12px;overflow:auto;font:14px monospace;';var title=document.createElement('h3');title.textContent='GNU GRUB version 2.06-ender';panel.appendChild(title);var oldPosition=screen.style.position;if(getComputedStyle(screen).position==='static')screen.style.position='relative';bootEntries.forEach(function(e,i){var b=document.createElement('button');b.type='button';b.textContent=e[1];b.style.cssText='display:block;width:100%;text-align:left;background:transparent;color:inherit;border:0;padding:5px;font:inherit;cursor:pointer';b.addEventListener('click',function(){finish(i);});panel.appendChild(b);buttons.push(b);});var hint=document.createElement('p');hint.textContent='↑/↓ select · Enter boot · Esc normal · auto-boot in 8 seconds';panel.appendChild(hint);screen.appendChild(panel);var wasActive=t.promptActive;t.setPromptActive(false);function highlight(){buttons.forEach(function(b,i){b.style.background=i===idx?'#444f75':'transparent';b.setAttribute('aria-selected',String(i===idx));});buttons[idx].focus();}function key(e){if(!['ArrowDown','ArrowUp','Enter','Escape'].includes(e.key))return;e.preventDefault();e.stopImmediatePropagation();if(e.key==='ArrowDown'||e.key==='ArrowUp'){idx=(idx+(e.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length;highlight();}else finish(e.key==='Escape'?0:idx);}function finish(i){if(closed)return;closed=true;clearTimeout(timeout);document.removeEventListener('keydown',key,true);panel.remove();screen.style.position=oldPosition;menu=null;t.setPromptActive(wasActive);done(bootEntries[i][0]);}var timeout=setTimeout(function(){finish(0);},8000);menu={close:function(){finish(0);}};document.addEventListener('keydown',key,true);highlight();return true;}
		register('grub',function(t,a){if(a==='menu'){if(t!==Terminal||sh._capturing||shell3.frame()?.script)return error(t,'grub: requires interactive terminal');if(!root(t))return 1;showMenu(t,function(n){state.bootNext=n;save();say(t,'Next boot: '+n+'. Run sudo reboot to apply.');});return 0;}bootEntries.forEach(function(e,i){say(t,i+' '+e[0]+' — '+e[1]);});return 0;},'List or select a fictional boot target');
		register('grub-reboot',function(t,n){if(!root(t))return 1;var e=entry(n);if(!e)return error(t,'grub-reboot: invalid entry');state.bootNext=e[0];save();say(t,'Next boot: '+e[0]);return 0;},'Select a one-time boot target');
		register('update-grub',function(t){if(!root(t))return 1;try{VFS.write('/boot/grub/grub.cfg','# EnderOS simulated GRUB entries\n'+bootEntries.map(function(e){return 'menuentry "'+e[1]+'" { # '+e[0]+'\n}\n';}).join(''),false);say(t,'Generating grub configuration file ... done');return 0;}catch(e){return error(t,e.message);}},'Regenerate fictional GRUB configuration');
		var extraHosts=[['skynet','10.0.0.97','skynet'],['deep-thought','10.0.0.43','deep-thought'],['lcars','10.0.0.17','lcars']];extraHosts.forEach(function(h){var obj={name:h[0],ip:h[1],service:h[2]};kernel.hosts[h[0]]=kernel.hosts[h[1]]=obj;});
		var oldSSH=cmds.ssh;cmds.ssh=function(t,n){if(extraHosts.some(function(h){return h[0]===n||h[1]===n;})){var h=kernel.hosts[n];if(!active(h.service)||!active('ssh'))return error(t,'ssh: Connection refused',255);say(t,'Connected to '+h.name+' (simulated). '+(h.name==='deep-thought'?'The answer is 42.':h.name==='lcars'?'Tea. Earl Grey. Hot.':'Human access logged.'));return 0;}return oldSSH.apply(sh,arguments);};
		register('traceroute',function(t,n){if(!n&&old.traceroute)return old.traceroute.call(sh,t);var h=kernel.hosts[String(n||'').toLowerCase()];if(!h)return error(t,'traceroute: unknown host');say(t,'traceroute to '+h.name+' ('+h.ip+')\n 1  enderconsole  0.042 ms\n 2  aperture-science  1.337 ms');if(!h.local&&!active(h.service)){say(t,' 3  * * *');return 1;}say(t,' 3  '+h.name+'  9.999 ms');return 0;},'Trace routes inside the fictional network');
		function restore(){try{var s=store(),raw=JSON.parse(s&&s.getItem(KEYS.shell)||'{}').parody||{};state.installed=Array.from(new Set(state.installed.concat((Array.isArray(raw.installed)?raw.installed:[]).filter(function(n){return has(catalog,n)&&catalog[n].version;}))));state.installed=state.installed.filter(function(n){return (catalog[n].deps||[]).every(installed);});state.manual=Array.from(new Set(state.manual.concat((Array.isArray(raw.manual)?raw.manual:[]).filter(installed))));state.history=(Array.isArray(raw.history)?raw.history:[]).filter(function(e){return e&&typeof e.time==='string'&&typeof e.action==='string'&&Array.isArray(e.names);}).slice(-80);Object.keys(quests).forEach(function(n){if(raw.quests&&['active','complete'].includes(raw.quests[n]))state.quests[n]=raw.quests[n];});state.auto=raw.auto===true;state.bootNext=entry(raw.bootNext)?raw.bootNext:null;}catch(e){}syncPackages();dynamic('/var/lib/dpkg/status',function(){return state.installed.map(packageStatus).join('\n');});dynamic('/var/log/apt/history.log',function(){return aptHistory+'\n'+state.history.map(function(e){return 'Start-Date: '+e.time+'\nCommandline: apt '+e.action+' '+e.names.join(' ')+'\nEnd-Date: '+e.time+'\n';}).join('\n');});schedule();}
		var aptHistory=config('/var/log/apt/history.log');restore();
		return {state:state,catalog:catalog,offerBoot:offerBoot,personality:personality,active:active,chainTarget:chainTarget,complete:complete};
	}());
	window.EnderOS.parody=parody;

    /* Phase 6: private, versioned game saves and console controls. */
    window.EnderGameSaves=(function(){
        var VERSION=1, MAX=128*1024;
        function number(v,min,max,integer){return typeof v==='number'&&Number.isFinite(v)&&v>=min&&v<=max&&(!integer||Number.isInteger(v));}
        function pos(v){return v&&number(v.x,0,7,true)&&number(v.y,0,7,true);}
        function validate(name,s){
            if(!s||typeof s!=='object'||s.finished||s.destroyed)return false;
            if(name==='oregon'){
                if(!['START','SHOP','MENU','EAT','HUNT','RIVER'].includes(s.step)||!['GOOD','POOR'].includes(s.health)||!['POOR','MODERATE','WELL'].includes(s.eating)||!['steady','grueling'].includes(s.pace))return false;
                if(!number(s.day,1,31,true)||!number(s.month,1,12,true)||s.year!==1848||!number(s.mileage,0,2039,true)||!number(s.landmarkIndex,0,OregonTrail.landmarks.length,true)||!number(s.hungryDays,0,6,true)||!number(s.money,0,700,false))return false;
                if(!['oxen','food','ammo','clothes','parts'].every(function(k){return number(s[k],0,100000,true);}))return false;
                if(s.inputBuffer!==null&&!['oxen','food','ammo','clothes','parts'].includes(s.inputBuffer))return false;
                if(s.step==='RIVER'&&!number(s.riverDepth,2,7,false))return false;
                return typeof s.atFort==='boolean'&&typeof s.starving==='boolean';
            }
            if(name!=='trek'||typeof s.isMirror!=='boolean'||typeof s.docked!=='boolean'||!pos(s.quadrant)||!pos(s.sector)||!number(s.energy,0,6000,true)||!number(s.shields,0,6000,true)||!number(s.torpedoes,0,10,true)||!number(s.stardate,5200,5400,false)||!number(s.endStardate,s.stardate,5400,false)||!['GREEN','RED','DOCKED'].includes(s.condition))return false;
            if(!Array.isArray(s.galaxy)||s.galaxy.length!==8)return false;
            var enemies=0,bases=0,counts={K:'k',R:'r',star:'s',base:'b',vulcan:'v',wormhole:'w'};
            for(var row of s.galaxy){if(!Array.isArray(row)||row.length!==8)return false;for(var q of row){
                if(!q||!Object.keys(counts).every(function(k){return number(q[counts[k]],0,12,true);})||Object.values(counts).reduce(function(sum,k){return sum+q[k];},0)>63)return false;
                enemies+=q.k+q.r;bases+=q.b;
                if(q.layout!==null){if(!Array.isArray(q.layout)||q.layout.length>63)return false;var cells=new Set(),actual={k:0,r:0,s:0,b:0,v:0,w:0};for(var o of q.layout){if(!pos(o)||!has(counts,o.kind)||cells.has(o.x+','+o.y))return false;cells.add(o.x+','+o.y);actual[counts[o.kind]]++;if((o.kind==='K'||o.kind==='R')&&!number(o.energy,1,400,true))return false;}if(!Object.keys(actual).every(function(k){return actual[k]===q[k];}))return false;}
            }}
            var current=s.galaxy[s.quadrant.x][s.quadrant.y];return enemies===s.enemiesTotal&&enemies>0&&bases===s.basesTotal&&Array.isArray(current.layout)&&!current.layout.some(function(o){return o.x===s.sector.x&&o.y===s.sector.y;});
        }
        function file(name){if(!['oregon','trek'].includes(name))throw Error('Unknown game');var h=homeOf(currentUser());if(h==='/')throw Error('No home directory for this account');return h+'/.ender-games/'+name+'.json';}
        function checkPath(path,dir){var r=VFS.resolve(path,false),it=r.item;if(it&&(it.type==='symlink'||ownerOf(it)!==currentUser()||dir&&!isDirItem(it)))throw Error('Unsafe save location');return it;}
        function save(t,n,game){try{var path=file(n),dir=dirName(path);if(!validate(n,game.state))throw Error('Game is not in a saveable state');var data=JSON.stringify({version:VERSION,game:n,state:game.state});if(data.length>MAX)throw Error('Save too large');if(!checkPath(dir,true))VFS.mkdir(dir,false,448);checkPath(path,false);VFS.write(path,data,false);VFS.chmod(path,'600');persist.save();if(persist.paused||!persist.ready||!store()||persist.lastError||fsDirty)throw Error('Saved in memory, but browser persistence failed');t.printText('Saved to '+path);return true;}catch(e){t.printError('save: '+e.message);return false;}}
        function load(t,n,game){try{var path=file(n);checkPath(dirName(path),true);checkPath(path,false);var raw=VFS.read(path);if(typeof raw!=='string'||raw.length>MAX)throw Error('Invalid save size');var obj=JSON.parse(raw);if(obj.version!==VERSION||obj.game!==n||!validate(n,obj.state))throw Error('Invalid or incompatible save');game.state=obj.state;t.printText('Saved game restored.');return true;}catch(e){t.printError('resume: '+e.message);return false;}}
        return {save:save,load:load,path:file,validate:validate};
    }());
    EnderOS.applications=EnderApplications;EnderOS.gameSaves=EnderGameSaves;
    var gameInterrupt=TerminalShell.onInterrupt;TerminalShell.onInterrupt=function(t){if(!EnderApplications.interrupt(t)&&gameInterrupt)gameInterrupt(t);};
    function phase6Error(t,s){t.printError(s);return 1;}
    function phase6Register(name,fn,description){cmds[name]=fn;var bin=containerOf(resolveQuiet('/usr/bin',true));if(bin&&!has(bin,name)){var item={type:'exec',permissions:'rwxr-xr-x',owner:'root',group:'root',mode:'0755',contents:'[EnderOS console utility]',_kernelRuntime:true};pristine.add(item);bin[name]=item;linkCounts=null;}if(typeof MAN_PAGES==='object'&&!has(MAN_PAGES,name))MAN_PAGES[name]=description;}
    phase6Register('amixer',function(t){var a=args(arguments),s=EnderAudio.state();if(a.length&&!(a[0]==='sget'&&a[1]==='Master')){if(a.length!==3||a[0]!=='sset'||a[1]!=='Master')return phase6Error(t,'Usage: amixer sget Master | sset Master 0-100%|mute|unmute|toggle');var val=a[2];if(val==='mute'||val==='unmute'||val==='toggle')s=EnderAudio.set(undefined,val==='toggle'?!s.muted:val==='mute');else if(/^\d{1,3}%?$/.test(val)&&Number.parseInt(val)<=100)s=EnderAudio.set(Number.parseInt(val));else return phase6Error(t,'amixer: invalid volume');}t.printText('Simple mixer control Master: '+s.volume+'% ['+(s.muted?'off':'on')+']');return 0;},'Control simulated master audio volume');
    phase6Register('accessibility',function(t,v){if(v===undefined){t.printText('Reduced motion: '+(EnderDisplay.reduced()?'on':'off')+'; audio: '+(EnderAudio.state().muted?'muted':'on'));return 0;}if(v==='safe'){EnderDisplay.set(true);EnderAudio.set(undefined,true);t.printText('Reduced motion and mute enabled.');return 0;}if(v==='on'||v==='off'){EnderDisplay.set(v==='on');t.printText('Reduced motion: '+v);return 0;}return phase6Error(t,'Usage: accessibility [on|off|safe]');},'Reduce CRT motion and disable sound');
    phase6Register('stty',function(t,v){if(!v||v==='-a'||v==='speed'){t.printText(v==='speed'?String(EnderTTY.baud()):'speed '+EnderTTY.baud()+' baud; line = 0; rows 25; columns 80;');return 0;}if(v==='sane'){EnderTTY.setBaud(38400);EnderTTY.setBell(100);return 0;}if(!['300','1200','2400','4800','9600','19200','38400','57600','115200'].includes(v))return phase6Error(t,'stty: unsupported baud rate');EnderTTY.setBaud(Number(v));return 0;},'Report or set simulated serial terminal baud rate');
    phase6Register('setterm',function(t,a,n){if(!a){t.printText('Bell length: '+EnderTTY.bellLength()+' ms');return 0;}if(a!=='-blength'&&a!=='--blength'||!/^\d{1,4}$/.test(n||'')||Number(n)>2000)return phase6Error(t,'Usage: setterm -blength 0..2000');EnderTTY.setBell(Number(n));return 0;},'Set terminal bell duration in milliseconds');
    phase6Register('beep',function(t){if(t===Terminal&&!TerminalShell._capturing)EnderTTY.ring();return 0;},'Ring the simulated terminal bell');
    document.addEventListener('keydown',function(e){if(e.ctrlKey&&e.altKey&&!e.metaKey&&String(e.key).toLowerCase()==='m'){e.preventDefault();e.stopImmediatePropagation();EnderDisplay.set(true);EnderAudio.set(undefined,true);}},true);
    // Make captured and script aliases for both games consistently interactive-only.
	basicProcess = TerminalShell.process;
	scheduleWall(true);
}());
