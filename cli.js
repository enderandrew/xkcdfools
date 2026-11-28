/* 	
 Client-side logic for Wordpress CLI theme
 R. McFarland, 2006, 2007, 2008
 http://thrind.xamai.ca/
 
 jQuery rewrite and overhaul
 Chromakode, 2010
 http://www.chromakode.com/

 Documentation and minor hacking/extensions added Stephan Beal, 2010.
 http://wanderinghorse.net/

*/

/*
 Audio preloading/caching.

 The site has ~30 scattered `new Audio('foo.mp3')` calls, many of them
 inside command handlers, so the exact same file (hal.mp3 alone shows up
 over a dozen times) was being fetched and decoded from scratch every
 single time a joke fired. This wraps the global Audio constructor so
 every one of those call sites keeps working exactly as written, but
 transparently benefits from a shared cache: known sounds are preloaded
 in the background as soon as this script runs, and `new Audio(src)`
 hands back a clone of the already-loading/loaded master element for that
 src instead of starting a cold fetch+decode every time.
*/
var AudioCache = (function () {
	var NativeAudio = window.Audio;

	// Every sound file referenced anywhere in cli.js / xkcd_cli.js.
	var manifest = [
		"./sound/button.mp3", "./sound/click.mp3",
		"./sound/key1.mp3", "./sound/key2.mp3", "./sound/key3.mp3", "./sound/key4.mp3",
		"9000.mp3", "almost.mp3", "aol.mp3", "boot.mp3", "game-over.mp3", "game.mp3",
		"goodbye.mp3", "hal.mp3", "help.mp3", "power.mp3", "supplies.mp3",
		"trap.mp3", "winner.mp3", "wizard.mp3", "yahoo.mp3"
	];

	var masters = {};

	function master(src) {
		if (!masters[src]) {
			var a = new NativeAudio(src);
			a.preload = 'auto';
			masters[src] = a;
		}
		return masters[src];
	}

	function preload(list) {
		list.forEach(function (src) {
			try { master(src).load(); } catch (e) { /* ignore — worst case, no preload win for this file */ }
		});
	}

	// The interface sounds (keys, buttons, power, boot) are needed in the
	// first seconds, so they load right away. The joke sounds wait until
	// the page has loaded and the browser is idle, so 15 mp3 downloads
	// don't compete with the scripts, the font and the first comic. A
	// joke sound needed before then still works: master() loads it on
	// first use.
	var CORE = ["./sound/button.mp3", "./sound/click.mp3",
		"./sound/key1.mp3", "./sound/key2.mp3", "./sound/key3.mp3", "./sound/key4.mp3",
		"boot.mp3", "power.mp3"];
	function preloadAll() {
		preload(CORE);
		// Optional joke sounds are loaded on first use.

	}

	// Replace window.Audio with a wrapper. Existing call sites are
	// unaffected: `new Audio(src)` still returns a playable element with
	// the same interface, it just may be a clone of an already-cached
	// master rather than a brand-new element starting from zero.
	window.Audio = function (src) {
		if (src && manifest.indexOf(src) !== -1) {
			return master(src).cloneNode(true);
		}
		return new NativeAudio(src);
	};

	preloadAll();

	return { master: master, manifest: manifest };
}());

let buttonSound = new Audio("./sound/button.mp3");
let clickSound = new Audio("./sound/click.mp3");

// A small pool of clones per key sample (not just one element each) so
// rapid typing doesn't cut off a sound that's still playing — the old
// code reused a single element per sample and reset currentTime=0 on it,
// which chopped playback short and made fast typing sound like a stutter.
const KEY_SOUND_FILES = ["./sound/key1.mp3", "./sound/key2.mp3", "./sound/key3.mp3", "./sound/key4.mp3"];
const CLONES_PER_KEY_SOUND = 3;
let keys = [];
KEY_SOUND_FILES.forEach(function (src) {
	for (let i = 0; i < CLONES_PER_KEY_SOUND; i++) {
		keys.push(new Audio(src));
	}
});

// Shared audio controls; keep original per-effect volume and bound live voices.
window.EnderAudio = (function(){
    var volume=100, muted=false, voices=new Map(), levels=new WeakMap();
    try {var saved=JSON.parse(localStorage.getItem('ender_audio_v1')||'{}'); if(Number.isFinite(saved.volume))volume=Math.max(0,Math.min(100,saved.volume));muted=saved.muted===true;}catch(e){}
    function apply(a){a.muted=muted;a.volume=(levels.get(a)||0)*volume/100;}
    function set(v,m){if(v!==undefined)volume=v;if(m!==undefined)muted=m;voices.forEach(function(_,a){apply(a);});try{localStorage.setItem('ender_audio_v1',JSON.stringify({volume:volume,muted:muted}));}catch(e){}return state();}
    function state(){return {volume:volume,muted:muted};}
    function play(a){try{
        if(!levels.has(a))levels.set(a,a.volume);
        if(!voices.has(a)){
            if(voices.size>=24){var oldest=Array.from(voices.keys()).find(function(x){return !x.loop;});if(!oldest)return;oldest.pause();voices.get(oldest)?.();}
            function release(){a.removeEventListener('ended',release);a.removeEventListener('error',release);a.removeEventListener('pause',release);voices.delete(a);}
            voices.set(a,release);a.addEventListener('ended',release);a.addEventListener('error',release);a.addEventListener('pause',release);
        }
        apply(a);var pending=a.play();if(pending&&pending.catch)pending.catch(function(){if(a.paused)voices.get(a)?.();});
    }catch(e){voices.get(a)?.();}}
    return {play:play,set:set,state:state};
}());
function playSound(audio) { EnderAudio.play(audio); }

function button() {
	playSound(buttonSound);
}
function click() {
	playSound(clickSound);
}

function typeSound() {
	if (EnderAudio.state().muted) return;
	let available = keys.filter(function(k){return k.paused;});
	let snd = available[Math.floor(Math.random()*available.length)];
	if(!snd)return;
	snd.currentTime = 0;
	playSound(snd);
}

/* ============================================================
   DOM — a small vanilla helper layer replacing the jQuery calls
   this codebase actually used. Deliberately not a jQuery clone:
   just the handful of operations present in cli.js/xkcd_cli.js,
   so call sites stay one-liners during the migration away from
   jQuery. jQuery is still loaded for the print() element-creation
   contract; these helpers shrink everything around it.
   ============================================================ */
var DOM = (function () {
	function qs(sel, root) { return (root || document).querySelector(sel); }
	function qsa(sel, root) {
		return Array.prototype.slice.call((root || document).querySelectorAll(sel));
	}

	// jQuery's :visible test — an element with no layout boxes.
	function isVisible(el) {
		return !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
	}

	// Clearing the inline style only reveals an element if the stylesheet
	// doesn't also hide it. #welcome, #spinner and the sticky-key
	// indicators are all display:none in style-crt.css, so for those an
	// explicit value has to win over the rule.
	function displayFor(el) {
		return /^(SPAN|A|B|I|EM|STRONG|CODE|LABEL|MARK|SMALL)$/.test(el.tagName) ? 'inline' : 'block';
	}
	function show(el) {
		if (!el) return;
		el.style.display = '';
		if (window.getComputedStyle && getComputedStyle(el).display === 'none') {
			el.style.display = displayFor(el);
		}
	}
	function hide(el) { if (el) el.style.display = 'none'; }
	function toggle(el, state) { if (el) { if (state) show(el); else hide(el); } }

	// jQuery's fadeIn/fadeOut default to 400ms opacity animations, with
	// fadeOut ending at display:none. Reproduced with a CSS transition;
	// the double rAF guarantees the browser paints the starting opacity
	// as its own frame, otherwise the transition is skipped entirely.
	function fadeIn(el, ms) {
		if (!el) return;
		ms = ms || 400;
		show(el);
		el.style.opacity = '0';
		el.style.transition = 'opacity ' + ms + 'ms';
		requestAnimationFrame(function () {
			requestAnimationFrame(function () { el.style.opacity = '1'; });
		});
	}
	function fadeOut(el, ms) {
		if (!el) return;
		ms = ms || 400;
		el.style.transition = 'opacity ' + ms + 'ms';
		el.style.opacity = '0';
		window.setTimeout(function () { el.style.display = 'none'; }, ms);
	}

	/* Mirrors $.each's callback signature — fn(indexOrKey, value) with
	   `this` bound to the value — so existing callbacks port unchanged.
	   Array-likes iterate by index, plain objects by key. */
	function each(collection, fn) {
		if (!collection) return collection;
		var isArrayLike = Array.isArray(collection) ||
			(typeof collection.length === 'number' && typeof collection !== 'function' && !collection.nodeType);
		if (isArrayLike) {
			for (var i = 0; i < collection.length; i++) {
				if (fn.call(collection[i], i, collection[i]) === false) break;
			}
		} else {
			for (var k in collection) {
				if (Object.prototype.hasOwnProperty.call(collection, k)) {
					if (fn.call(collection[k], k, collection[k]) === false) break;
				}
			}
		}
		return collection;
	}

	/* Replaces jQuery's .triggerHandler(): a non-bubbling custom event.
	   Native CustomEvents still reach jQuery-bound .on()/.bind() handlers
	   (xkcd_cli.js listens for cli-load/cli-ready that way), so the
	   listeners don't have to migrate at the same time. */
	function trigger(el, name) {
		if (!el) return;
		el.dispatchEvent(new CustomEvent(name, { bubbles: false }));
	}

	/* Replaces jQuery's .animate({scrollTop: n}, speed, 'linear').
	   Native scrollTo({behavior:'smooth'}) would be shorter but ignores
	   config.scrollSpeed, so the linear tween is done by hand. Each call
	   cancels the element's in-flight scroll first, matching the
	   .stop(true, true) the old code used to avoid stacking one
	   animation per print() during multi-line output. */
	var _scrollRAF = new WeakMap();
	function stopScroll(el) {
		var handle = _scrollRAF.get(el);
		if (handle) { cancelAnimationFrame(handle); _scrollRAF.delete(el); }
	}
	function animateScrollTop(el, target, ms) {
		if (!el) return;
		stopScroll(el);
		var start = el.scrollTop;
		var delta = target - start;
		if ((window.EnderDisplay&&EnderDisplay.reduced()) || !ms || ms <= 0 || delta === 0) { el.scrollTop = target; return; }
		var t0 = null;
		function step(ts) {
			if (t0 === null) t0 = ts;
			var p = Math.min(1, (ts - t0) / ms);
			el.scrollTop = start + delta * p;   // linear, as before
			if (p < 1) {
				_scrollRAF.set(el, requestAnimationFrame(step));
			} else {
				_scrollRAF.delete(el);
			}
		}
		_scrollRAF.set(el, requestAnimationFrame(step));
	}

	/* Parses an author-written HTML literal into a real element — the
	   vanilla stand-in for jQuery's $('<tag ...>') element creation.
	   <template> is used rather than a throwaway <div> because template
	   content parses table-context tags (<tr>, <td>, <th>) correctly,
	   which innerHTML on a div silently drops.

	   This is for STATIC literals in this codebase only. Never pass user
	   input here — that's what the text-node paths in the command echo,
	   echo, and the error handler are for. */
	function el(html) {
		var t = document.createElement('template');
		t.innerHTML = String(html).trim();
		return t.content.firstElementChild;
	}

	/* Creates <tag> and fills it — the stand-in for jQuery's
	   $('<tag>').text(x) / $('<tag>').html(x) pattern. mode is kept
	   explicit rather than inferred because several call sites
	   intentionally pass markup (<a>, <br/>) and others intentionally
	   pass plain text that must stay escaped. */
	function elWith(tag, mode, value) {
		var node = document.createElement(tag);
		if (mode === 'html') node.innerHTML = value;
		else node.textContent = value;
		return node;
	}

	/* Applies a style object, replacing jQuery's .css({...}) form.
	   jQuery accepted both camelCase and hyphenated property names;
	   element.style only accepts camelCase via direct assignment and
	   silently ignores 'line-height', so hyphenated keys are routed
	   through setProperty instead. Bare numbers get 'px' for the
	   dimension-ish properties jQuery also auto-suffixed. */
	var UNITLESS = /^(zIndex|z-index|opacity|fontWeight|font-weight|lineHeight|line-height|flex|order|zoom)$/;
	function style(node, props) {
		if (!node) return node;
		Object.keys(props).forEach(function (k) {
			var v = props[k];
			if (typeof v === 'number' && !UNITLESS.test(k)) v = v + 'px';
			if (k.indexOf('-') !== -1) node.style.setProperty(k, v);
			else node.style[k] = v;
		});
		return node;
	}

	return {
		qs: qs, qsa: qsa, isVisible: isVisible, el: el, elWith: elWith, style: style,
		show: show, hide: hide, toggle: toggle,
		fadeIn: fadeIn, fadeOut: fadeOut,
		each: each, trigger: trigger,
		animateScrollTop: animateScrollTop, stopScroll: stopScroll
	};
}());

/* ============================================================
   Hotkeys — vanilla replacement for the jQuery Hotkeys plugin
   (j.hotkeys.min.js), which is no longer loaded.

   IMPORTANT: the names below are the *classic* ones this codebase
   consumes — 13 is 'return' (not 'enter') and 145 is 'scroll' (not
   'scrolllock'). Newer forks of the plugin renamed both, which would
   silently kill the Enter binding and scroll-lock sticky key, since
   cli.js binds 'return' and tests for 'scroll'.
   ============================================================ */
var Hotkeys = (function () {
	var SPECIAL_KEYS = {
		8: 'backspace', 9: 'tab', 13: 'return', 16: 'shift', 17: 'ctrl',
		18: 'alt', 19: 'pause', 20: 'capslock', 27: 'esc', 32: 'space',
		33: 'pageup', 34: 'pagedown', 35: 'end', 36: 'home', 37: 'left',
		38: 'up', 39: 'right', 40: 'down', 45: 'insert', 46: 'del',
		96: '0', 97: '1', 98: '2', 99: '3', 100: '4', 101: '5', 102: '6',
		103: '7', 104: '8', 105: '9', 106: '*', 107: '+', 109: '-',
		110: '.', 111: '/', 112: 'f1', 113: 'f2', 114: 'f3', 115: 'f4',
		116: 'f5', 117: 'f6', 118: 'f7', 119: 'f8', 120: 'f9', 121: 'f10',
		122: 'f11', 123: 'f12', 144: 'numlock', 145: 'scroll',
		186: ';', 187: '=', 188: ',', 189: '-', 190: '.', 191: '/',
		192: '`', 219: '[', 220: '\\', 221: ']', 222: "'"
	};

	// Input types that behave like a text field and should keep their own
	// key handling.
	var TEXT_ACCEPTING_TYPES = ['text', 'password', 'number', 'email', 'url',
		'range', 'date', 'month', 'week', 'time', 'datetime',
		'datetime-local', 'search', 'color', 'tel'];

	/* Replicates the plugin's filtering, which cli.js actively depends on:
	   a handler bound to `document` must NOT fire when the event targets a
	   text input, unless it was bound directly to that input. This is why
	   the mobile path only steals focus into the hidden .clipboard textarea
	   on touch devices — with focus in a textarea, these shortcuts are
	   intentionally suppressed. Dropping this filter would change desktop
	   behavior the moment anything focused an input. */
	function targetIsTextInput(boundTo, e) {
		if (boundTo === e.target) return false;
		// The hidden .clipboard textarea only exists to raise a virtual
		// keyboard; it is the terminal's own input, not a text field. On a
		// touchscreen laptop focus lands there and a physical keyboard's
		// Backspace/arrows/Tab must still reach the terminal.
		if (e.target.classList && e.target.classList.contains('clipboard')) return false;
		if (/textarea|select/i.test(e.target.nodeName)) return true;
		if (TEXT_ACCEPTING_TYPES.indexOf(e.target.type) > -1) return true;
		if (e.target.getAttribute && e.target.getAttribute('contenteditable')) return true;
		return false;
	}

	function nameFor(e) {
		var code = (e.which !== undefined && e.which !== null) ? e.which : e.keyCode;
		return SPECIAL_KEYS[code];
	}

	/* Wraps a handler so it only runs for a named key — the direct
	   replacement for .on('keydown', Hotkeys.key('name', fn)). Returns a plain
	   handler, so the existing .on('keydown', ...) chaining still works. */
	function key(name, handler) {
		return function (e) {
			if (targetIsTextInput(this, e)) return;
			if (nameFor(e) !== name) return;
			return handler.apply(this, arguments);
		};
	}

	return { specialKeys: SPECIAL_KEYS, name: nameFor, key: key };
}());

/* ============================================================
   Konami — vanilla replacement for the jQuery konami plugin
   (j.konami.min.js), which is no longer loaded. Same behavior:
   watch keyup for the sequence, fire the callback, reset.
   ============================================================ */
var Konami = (function () {
	var CODE = [38, 38, 40, 40, 37, 39, 37, 39, 66, 65];

	function listen(fn, target) {
		// Rolling window of the most recent keyups rather than a step
		// counter. A counter desyncs on a false start -- pressing up an
		// extra time before the real sequence, say -- because on a
		// mismatch it can't know which earlier offset the pattern should
		// restart from. Comparing the trailing window has no such state
		// to get wrong.
		var recent = [];
		(target || document).addEventListener('keyup', function (e) {
			var code = (e.which !== undefined && e.which !== null) ? e.which : e.keyCode;
			recent.push(code);
			if (recent.length > CODE.length) recent.shift();
			if (recent.length < CODE.length) return;
			for (var i = 0; i < CODE.length; i++) {
				if (recent[i] !== CODE[i]) return;
			}
			recent.length = 0;
			fn.call(this, e);
		});
	}

	return { listen: listen, code: CODE };
}());

/* Escapes a string for safe insertion into HTML built by string
   concatenation (ls, grep, tab completion). */
function escapeHtml(str) {
	return String(str)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

/* Sets (or clears, with no argument) the joke image painted behind the
   terminal. Only background-image is touched: the old
   `style.background = 'url(...)'` shorthand also reset background-color,
   which wiped the phosphor tube colour back to transparent. */
function setScreenBackdrop(image) {
	var s = document.querySelector('#screen');
	if (!s) return;
	if (!image) {
		s.style.backgroundImage = 'none';
		return;
	}
	s.style.backgroundImage = 'url(' + image + ')';
	s.style.backgroundPosition = 'center';
	s.style.backgroundRepeat = 'no-repeat';
}

/* A file or directory name that can be stored as a plain object key
   without touching Object.prototype (`__proto__`, `constructor`, ...). */
function isSafeEntryName(name) {
	return typeof name === 'string' && name.length > 0 && !(name in Object.prototype);
}
// Directory entries live inside directory containers, separate from metadata.
function isCreatableEntryName(name) {
	return isSafeEntryName(name) && name !== '.' && name !== '..' && !/[\/\x00]/.test(name);
}

function entityEncode(str) {
	str = str.replace(/&/g, '&amp;');
	str = str.replace(/</g, '&lt;');
	str = str.replace(/>/g, '&gt;');
	str = str.replace(/  /g, ' &nbsp;');
	str = str.replace(/\r\n|\r|\n/g, '&nbsp;<br />');
	return str;
}

/**
   The TerminalShell object defines the interface for, and acts as the
   default implementation of, Terminal.output.
*/
/*
 A real tokenizer, plus pipes, redirection, and chaining.

 These are intentionally lightweight — not a full shell grammar — but
 enough to support real usage like `grep "foo bar"`, `ls | grep foo`,
 `cat file | sort | uniq`, `fortune > note.txt`, `cd /tmp && ls`, and
 `mkdir stuff; cd stuff`.

 The core trick for pipes/redirection: rather than rewriting every command
 to return a string instead of calling terminal.print(), a pipeline
 stage's terminal.print() is temporarily swapped out to capture what it
 *would* have printed as plain-text lines instead of rendering them. That
 captured text becomes the "stdin" for the next stage, or the content
 written to a redirect target. This means every existing command is
 pipeable "for free" as a *source* of piped input, without needing to
 know pipes exist.

 For chaining: `;` always runs the next segment; `&&` only runs it if the
 previous one is considered to have succeeded. Most commands here are
 jokes with no real notion of success/failure, so "succeeded" defaults to
 true for everything except an unrecognized command name — a command can
 opt into signaling real failure by explicitly `return false;`ing (see
 `cd`, which does this for "no such directory").

 Limitation: capture is synchronous. A command that prints asynchronously
 (after a network request, a setTimeout, etc.) won't have that later
 output available to a downstream pipe/redirect stage, since the capture
 window has already closed by the time it happens. This covers the
 overwhelming majority of commands (ls, cat, history, echo, fortune, sort,
 and the rest) since they print synchronously, but it's not universal.
*/

// Quote- and escape-aware tokenizer: splits on unquoted spaces and drops
// the quote characters themselves, so `grep "foo bar"` becomes
// ["grep", "foo bar"] instead of ["grep", '"foo', 'bar"']. A backslash
// escapes the next character literally, so `touch foo\ bar.txt` is one
// token ("foo bar.txt") instead of two. Used for every command, piped or
// not — see process() below.
// A single quote only opens a quoted string when a closing one follows,
// so a lone apostrophe ("can't") stays an ordinary character, the way
// people type to this console, instead of swallowing the rest of the line.
function singleQuoteOpens(line, i) {
	return line.indexOf("'", i + 1) !== -1;
}

function tokenizeShellLine(line) {
	var tokens = [];
	var current = '';
	var inQuotes = false;
	var inSingle = false;
	var quoted = false; // a token made only of "" or '' is still a token
	for (var i = 0; i < line.length; i++) {
		var c = line.charAt(i);
		if (inSingle) {
			if (c === "'") { inSingle = false; continue; }
			current += c; // no escapes inside single quotes
			continue;
		}
		if (c === '\\' && i + 1 < line.length) {
			current += line.charAt(i + 1);
			i++;
			continue;
		}
		if (c === '"') {
			inQuotes = !inQuotes;
			quoted = true;
			continue;
		}
		if (!inQuotes && c === "'" && singleQuoteOpens(line, i)) {
			inSingle = true;
			quoted = true;
			continue;
		}
		if (!inQuotes && c === ' ') {
			if (current.length || quoted) { tokens.push(current); current = ''; }
			quoted = false;
			continue;
		}
		current += c;
	}
	if (current.length || quoted) tokens.push(current);
	return tokens;
}

// Quote- and escape-aware split on unquoted '|' characters into pipeline
// stages. An escaped '|' (`\|`) is treated as literal, not a separator.
function splitPipeline(line) {
	var stages = [];
	var current = '';
	var inQuotes = false;
	var inSingle = false;
	for (var i = 0; i < line.length; i++) {
		var c = line.charAt(i);
		if (inSingle) {
			if (c === "'") inSingle = false;
			current += c;
			continue;
		}
		if (c === '\\' && i + 1 < line.length) {
			current += c + line.charAt(i + 1);
			i++;
			continue;
		}
		if (c === '"') inQuotes = !inQuotes;
		if (!inQuotes && c === "'" && singleQuoteOpens(line, i)) { inSingle = true; current += c; continue; }
		if (c === '|' && !inQuotes) {
			stages.push(current);
			current = '';
			continue;
		}
		current += c;
	}
	stages.push(current);
	return stages.map(function (s) { return s.trim(); });
}

// Quote- and escape-aware split of a full input line into a chain of
// { text, connector } segments on top-level ';', '&&' and '||'. `connector` is
// the operator immediately preceding this segment (null for the first).
// Runs *before* pipe-splitting, matching real shell precedence — a
// pipeline binds tighter than chaining, so `a | b && c` is "(a|b) && c",
// not "a | (b && c)".
function splitCommandChain(line) {
	var segments = [];
	var current = '';
	var connector = null;
	var inQuotes = false;
	var inSingle = false;
	for (var i = 0; i < line.length; i++) {
		var c = line.charAt(i);
		if (inSingle) {
			if (c === "'") inSingle = false;
			current += c;
			continue;
		}
		if (c === '\\' && i + 1 < line.length) {
			current += c + line.charAt(i + 1);
			i++;
			continue;
		}
		if (c === '"') { inQuotes = !inQuotes; current += c; continue; }
		if (!inQuotes && c === "'" && singleQuoteOpens(line, i)) { inSingle = true; current += c; continue; }
		if (!inQuotes && c === ';') {
			segments.push({ text: current, connector: connector });
			current = '';
			connector = ';';
			continue;
		}
		if (!inQuotes && c === '&' && line.charAt(i + 1) === '&') {
			segments.push({ text: current, connector: connector });
			current = '';
			connector = '&&';
			i++;
			continue;
		}
		if (!inQuotes && c === '|' && line.charAt(i + 1) === '|') {
			segments.push({ text: current, connector: connector });
			current = '';
			connector = '||';
			i++;
			continue;
		}
		current += c;
	}
	segments.push({ text: current, connector: connector });
	return segments
		.map(function (s) { return { text: s.text.trim(), connector: s.connector }; })
		.filter(function (s) { return s.text.length > 0; });
}

// Detects a redirect clause on a pipeline's final stage: `> file`,
// `>> file`, explicit `1> file` (same as bare `>`), `2> file` / `2>> file`
// (stderr), or `2>&1` (merge stderr into stdout). Quote- and escape-aware,
// so `echo "3 > 2"` is an argument, not a redirect. Words after the target
// stay arguments of the command, as in a real shell (`echo > f hi`).
// Returns { stage: stageTextWithoutRedirect, redirect: {fd, file, append, mergeToFd}|null }.
function extractRedirect(stage) {
	var inQuotes = false;
	var inSingle = false;
	for (var i = 0; i < stage.length; i++) {
		var c = stage.charAt(i);
		if (inSingle) { if (c === "'") inSingle = false; continue; }
		if (c === '\\') { i++; continue; }
		if (c === '"') { inQuotes = !inQuotes; continue; }
		if (!inQuotes && c === "'" && singleQuoteOpens(stage, i)) { inSingle = true; continue; }
		if (inQuotes || c !== '>') continue;

		var start = i;
		var fd = '1';
		var prev = stage.charAt(i - 1);
		if (/\d/.test(prev) && (i === 1 || /\s/.test(stage.charAt(i - 2)))) {
			fd = prev;
			start = i - 1;
		}
		var j = i + 1;
		var append = false;
		if (stage.charAt(j) === '>') { append = true; j++; }

		var rest = stage.slice(j).trim();
		var mergeFd = null;
		var file = null;
		var leftover = [];
		var merge = rest.match(/^&(\d+)(\s+|$)/);
		if (merge) {
			mergeFd = merge[1];
			leftover = tokenizeShellLine(rest.slice(merge[0].length));
		} else {
			var toks = tokenizeShellLine(rest);
			if (!toks.length) return { stage: stage, redirect: null, error: 'syntax error near unexpected token `newline\'' };
			file = toks[0];
			leftover = toks.slice(1);
		}
		var before = stage.slice(0, start).trim();
		var extra = leftover.map(function (t) { return (t === '' || /[\s"']/.test(t)) ? '"' + t.replace(/"/g, '\\"') + '"' : t; }).join(' ');
		return {
			stage: (before + (extra ? ' ' + extra : '')).trim(),
			redirect: { fd: fd, append: append, file: file, mergeToFd: mergeFd }
		};
	}
	return { stage: stage, redirect: null };
}

// Best-effort plain-text rendering of anything terminal.print() accepts —
// a string (including our own HTML strings, e.g. ls's grid output), a
// jQuery-wrapped element, or a zero-arg function returning either.
function renderToPlainText(item) {
	if (typeof item === 'function') {
		try { item = item(); } catch (e) { return ''; }
	}
	if (item == null) return '';
	function plain(node) {
		if (node.nodeType === 3) return node.nodeValue;
		if (node.nodeName === 'BR') return '\n';
		var value = Array.from(node.childNodes || [], plain).join('');
		return /^(DIV|P|LI|TR)$/.test(node.nodeName) ? value + '\n' : value;
	}
	if (item instanceof Node) return plain(item);
	var template = document.createElement('template');
	template.innerHTML = String(item); // inert legacy markup, never attached
	return plain(template.content).replace(/\u00a0/g, ' ');
}

// Runs a pipeline stage with terminal.print()/printError() (and
// setWorking(), to keep the spinner quiet for stages nobody sees)
// intercepted, returning { stdout, stderr } — each an array of
// plain-text lines — instead of rendering them. Tracking the two streams
// separately is what lets a stderr-only redirect (2>/dev/null) leave
// stdout alone, and vice versa. TerminalShell._capturing is set for the
// duration so a command can detect it's running non-interactively
// mid-pipeline (see `less`, which behaves like `cat` in that situation —
// same as real less when its stdout isn't a terminal).
function captureStageOutput(terminal, runStage) {
	var stdout = [];
	var stderr = [];
	var realPrint = terminal.print;
	var realPrintError = terminal.printError;
    var realPrintLines = terminal.printLines;
	var realSetWorking = terminal.setWorking;
	function capture(into, error) {
		return function () {
			var text = Array.from(arguments, function (item) {
				return error && !(item instanceof Node) ? String(item == null ? '' : item) : renderToPlainText(item);
			}).join(' ');
			var lines = text.split('\n');
			if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
			into.push.apply(into, lines);
		};
	}
	terminal.print = capture(stdout, false);
    terminal.printLines = function(lines){lines.forEach(function(line){stdout.push(String(line == null ? "" : line));});};
	var captureErr = capture(stderr, true);
	terminal.printError = function () {
		terminal._errCount = (terminal._errCount || 0) + 1;
		return captureErr.apply(this, arguments);
	};
	terminal.setWorking = function () {};
	var previousCapture = TerminalShell._capturing;
	TerminalShell._capturing = true;
	try {
		runStage();
	} finally {
		terminal.print = realPrint;
        terminal.printLines = realPrintLines;
		terminal.printError = realPrintError;
		terminal.setWorking = realSetWorking;
		TerminalShell._capturing = previousCapture;
	}
	return { stdout: stdout, stderr: stderr };
}

// Renders a captured stream (array of lines) live, through the correct
// terminal method, and writes a captured stream to its redirect target —
// /dev/null discards it entirely, matching real Unix semantics.
function renderCapturedStream(terminal, lines, isError) {
    if(!isError && terminal===Terminal && !TerminalShell._capturing && lines.length>1 && terminal.printLines)return terminal.printLines(lines);
	lines.forEach(function (line) {
		if (isError) terminal.printError(line);
		else terminal.printText(line);
	});
}
function writeRedirectTarget(terminal, redirect, lines) {
	if (redirect.mergeToFd || (!window.VFS && redirect.file === '/dev/null')) {
		return true; // merge handled by the caller; /dev/null just discards
	}
	var text = lines.join('\n');
	if(window.VFS){try{VFS.write(redirect.file,text,redirect.append,terminal);return true;}catch(e){terminal.printError('sh: '+redirect.file+': '+e.message);return false;}}
	// xkcd_cli.js installs a path resolver so `> /tmp/x` lands in /tmp.
	// Without one, the target is a plain name in the current directory.
	var loc = (typeof TerminalShell.resolveWriteTarget === 'function')
		? TerminalShell.resolveWriteTarget(redirect.file)
		: { dir: TerminalShell.pwd, name: redirect.file };
	if (!loc || !loc.dir || !isCreatableEntryName(loc.name)) {
		terminal.printError('sh: ' + redirect.file + ': ' + (loc ? 'Invalid filename (reserved by EnderOS)' : (TerminalShell.resolveError || 'No such file or directory')));
		return false;
	}
	var target = Object.prototype.hasOwnProperty.call(loc.dir, loc.name) ? loc.dir[loc.name] : null;
	if (target && target.type === 'dir') {
		terminal.printError('sh: ' + redirect.file + ': Is a directory');
		return false;
	}
	// Reuse the existing entry (append/overwrite its content in place)
	// unless it's structurally incompatible with plain text -- a
	// directory, a symlink, or an executable. Deliberately NOT an exact
	// match against one type tag: 'text' and 'file' are both used for
	// what's structurally the same "has string content" shape in this
	// codebase, and nano's own Ctrl+S save (below) always writes
	// 'text', never 'file' -- so matching only 'file' here meant
	// redirecting into a file previously opened and saved in nano
	// silently discarded it instead of appending.
	if (target && Object.getOwnPropertyDescriptor(target, 'content') && Object.getOwnPropertyDescriptor(target, 'content').get) {
		terminal.printError('sh: ' + redirect.file + ': Read-only file system');
		return false;
	}
	var reusable = target && target.type !== 'link' && target.type !== 'exec';
	if (!reusable) {
		var oldTarget = target;
		target = { type: 'text', content: '' };
		if (oldTarget) ['owner', 'group', 'mode'].forEach(function (key) { if (oldTarget[key] !== undefined) target[key] = oldTarget[key]; });
		loc.dir[loc.name] = target;
	}
	target.content = (redirect.append && target.content) ? target.content + '\n' + text : text;
	delete target._size;
	target._mtime = new Date();
	return true;
}

var TerminalShell = {
/**
   commands is a object which maps Terminal command names to
   functions. The functions have this signature:

   function(terminal,...)

   where ... are any arguments passed to the handler by the client.
   e.g.:

   @code
   Terminal.runCommand("mycommand arg1 arg2 arg3");
   @endcode

   will trigger TerminalShell.commands.mycommand( Terminal.output,
   arg1, arg2, arg3 ).

   Inside the body of a command handler, the 'this' object refers not
   to 'commands', but to Terminal.output (i.e. the object in which the
   commands object lives).
   
   The arguments are all strings, and the Terminal object's parsing is
   very trivial: it only supports individual tokens and not quoted
   strings and the like.

   Inside the body of a command handler the code can refer to
   terminal.lastCommand to get the full text of the command line (the
   same text passed to runCommand()), which can be processed using
   other methods if the command handler requires richer argument
   support.
*/
	commands: {
        /**
           A default 'help' implementation which lists all objects in
           the commands object. If a member has a property named
           'shortHelp', that string will be used as a the command's
           description.
        */
		help: function help(term) {
                        // reminder: this == TerminalShell
                        var ar = [];
                        var key;
                        for( key in this.commands )
                        {
                            ar.push({name:key,func:this.commands[key]});
                        }
                        ar.sort( function(l,r){
                                     return l.name.localeCompare(r.name);
                                });
                        var tbl, td, tr;
                        tbl = DOM.el('<table border="0">');
                        tr = document.createElement('tr');
                        tr.classList.add('odd');
                        tbl.append(tr);
                        tr.append( DOM.elWith('th', 'text', "Command") );
                        tr.append( DOM.elWith('th', 'text', "Description") );
                        for( key = 0; key < ar.length; ++key )
                        {
                            tr = document.createElement('tr');
                            tr.classList.add( (key%2) ? 'odd' : 'even' );
                            tbl.append(tr);
                            var a = DOM.el('<a href="#">');
                            var obj = ar[key];
                            a.textContent = obj.name;
                            a.addEventListener('click', function click() {
                                term.runCommand( this.textContent );
                            } );
                            td = document.createElement('td');
                            td.append(a);
                            tr.append(td);
                            td = document.createElement('td');
                            tr.append(td);
                            if( 'shortHelp' in obj.func )
                            {
                                // shortHelp may be a string or a node; append
                                // handles both, and strings stay text (not HTML).
                                td.append(obj.func.shortHelp);
                            }
                        }
			term.print(tbl,'<br>');
		}, 
		clear: function(terminal) {
			terminal.clear();
			setScreenBackdrop(null);
		}
	},
        /**
           When process() is called, for each function in filters,
           the function is called as func(terminal,cmd), where
           cmd is the command string passed to process(). The filter
           must return either cmd or some "filtered" variation of
           cmd.

           This could be used to implement client-side command aliases
           support.

           Results are undefined if any member of the array
           is not a function.
        */
	filters: [],
        /** An optional command handler function which is triggered if
            Terminal.runCommand() is passed a command it does not know.

            The function has the same interface as the function
            members of the commands object.
        */
	fallback: null,
	/**
	   When a command is running as a non-final stage of a pipeline (or
	   the final stage of a redirect), this holds the array of plain-text
	   lines produced by the previous stage — or null if there is none.
	   Filter-style commands (grep/wc/head/tail/sort/uniq/less) check this
	   to decide whether they have real piped input to work with.
	*/
	_pipedStdin: null,
	/**
	   True while a pipeline stage's output is being captured rather than
	   rendered live (see captureStageOutput()). A command can check this
	   to behave differently when it isn't the final, visible stage — e.g.
	   `less` pages interactively when live, but just dumps its lines
	   (like `cat`) when its output is actually feeding another command.
	*/
	_capturing: false,
	/**
           Inside the body of a command handler function, this
           property contains the string form of the command, as it was
           originally passed to Terminal.runCommand(). This can be
           used (but should not be modified directly) to perform
           richer parsing than runCommand() supports.
        */
	lastCommand: null,
        /**
           The internal back-end for Terminal.runCommand().
           The terminal object is Terminal from which runCommand()
           was called. cmd is the argument string which was passed
           to runCommand().
        */
	process: function(terminal, cmd) {
		try {
			// A filter may return null to say it handled the whole line
			// itself (used for input that would not survive splitting on
			// ; and |, such as the fork bomb).
			for (var f = 0; f < this.filters.length; f++) {
				cmd = this.filters[f].call(this, terminal, cmd);
				if (cmd === null || cmd === undefined) return;
			}
			this.lastCommand = cmd;

			var chain = splitCommandChain(cmd);
			var ok = true;
			for (var i = 0; i < chain.length; i++) {
				var segment = chain[i];
				if (segment.connector === '&&' && !ok) {
					continue; // short-circuit: the previous segment failed
				}
				if (segment.connector === '||' && ok) {
					continue; // short-circuit: the previous segment succeeded
				}
				ok = this.runSegment(terminal, segment.text) === 0;
			}
		} catch (e) {
			// cmd is user input, so it can't be interpolated into a plain
			// string: print()/printError() hand plain strings to
			// insertAdjacentHTML, which would parse them as markup. A node
			// built with textContent is inserted verbatim instead.
			terminal.printError(DOM.elWith('span', 'text', 'Command "'+cmd+'" threw: '+e));
			terminal.setWorking(false);
			this.lastStatus = 1;
		}
	},
	/** Exit status of the last command, as $? reports it. */
	lastStatus: 0,
	/**
	   Runs one ;/&&/|| segment: variable expansion (via the optional
	   expandSegment hook, so $? is current for each segment), then the
	   command, then works out its exit status. A command's return value
	   decides it: a number is used as-is, false is 1, and a command that
	   returned nothing but printed an error also counts as 1. Unknown
	   commands are 127, as in bash. Returns the status.
	*/
	runSegment: function(terminal, text) {
		var self = this;
		var restore = null;
		if (typeof this.expandSegment === 'function') {
			var expanded = this.expandSegment(terminal, text);
			if (expanded === null || expanded === undefined) {
				// Handled entirely by the hook (e.g. a bare VAR=value).
				this.lastStatus = 0;
				return 0;
			}
			if (typeof expanded === 'object' && expanded.skip) {
				// The hook reported an error itself; nothing to run.
				this.lastStatus = expanded.status || 0;
				return this.lastStatus;
			}
			if (typeof expanded === 'object') {
				text = expanded.text;
				restore = expanded.restore || null;
			} else {
				text = expanded;
			}
		}
		var errBefore = terminal._errCount || 0;
		this._lastResult = undefined;
		this._notFound = false;
		var status;
		try {
			var ok = this.processSingle(terminal, text);
			var r = this._lastResult;
			if (this._notFound) status = 127;
			else if (typeof r === 'number') status = r;
			else if (r === false || ok === false) status = 1;
			else if ((terminal._errCount || 0) > errBefore) status = 1;
			else status = 0;
		} finally {
			if (restore) restore();
		}
		self.lastStatus = status;
		if (typeof this.afterCommand === 'function') {
			try { this.afterCommand(terminal, text, status); } catch (e) {}
		}
		return status;
	},
	/**
	   Runs one command segment (already split out of any ';'/'&&' chain
	   by process()). Detects and dispatches a `|`-pipeline / redirect
	   within that segment, or a single plain command otherwise. Returns
	   true/false so process() can decide whether a following `&&` segment
	   should run. Most commands don't have a real notion of failure, so
	   this defaults to true unless the command name isn't recognized, or
	   the command explicitly returns false.
	*/
	processSingle: function(terminal, cmd) {
		var stages = splitPipeline(cmd);
		var lastStage = extractRedirect(stages[stages.length - 1]);
		var hasRedirect = !!(lastStage.redirect || lastStage.error);
		if (stages.length > 1 || hasRedirect) {
			return this.processPipeline(terminal, stages);
		}

		var cmd_args = tokenizeShellLine(cmd);
		var cmd_name = cmd_args.shift();
		cmd_args.unshift(terminal);
		if (this.commands.hasOwnProperty(cmd_name)) {
			var result = this.commands[cmd_name].apply(this, cmd_args);
			this._lastResult = result;
			return result !== false && !(typeof result === 'number' && result !== 0);
		} else {
			this._notFound = true;
			if (!(this.fallback && this.fallback(terminal,cmd))) {
				terminal.printError('Unrecognized command. Note that most Linux CLI commands tend to be all lowercase. Type "help" for assistance.');
			} else {
				this._notFound = false; // a joke answered it
				this._lastResult = 0;
			}
			return this._lastResult === 0;
		}
	},
	/**
	   Runs a `|`-separated (and optionally redirected) list of pipeline
	   stages. Every intermediate stage has its stdout captured (that's
	   what feeds the next stage's this._pipedStdin) while its stderr
	   still renders live, same as a real shell — the pipe only carries
	   fd 1. The final stage additionally has whichever stream its
	   redirect targets (stdout, stderr, or both via 2>&1) captured
	   instead of rendered; the other stream still renders live. See the
	   pipes-and-redirection helpers above TerminalShell for the mechanics.
	*/
	processPipeline: function(terminal, stages) {
		var self = this;
		stages = stages.slice();

		var lastIndex = stages.length - 1;
		var extracted = extractRedirect(stages[lastIndex]);
		if (extracted.error) {
			terminal.printError('sh: ' + extracted.error);
			return false;
		}
		stages[lastIndex] = extracted.stage;

		if (stages.some(function (s) { return s.length === 0; })) {
			terminal.printError('syntax error near unexpected token `|\'');
			return false;
		}

		var stdin = null;
		var finalResult = true;

		var previousStdin = self._pipedStdin;
		try {
		for (var i = 0; i <= lastIndex; i++) {
			var isFinal = (i === lastIndex);
			var tokens = tokenizeShellLine(stages[i]);
			var stageCmdName = tokens.shift();

			if (!self.commands.hasOwnProperty(stageCmdName)) {
				var notFoundMsg = stageCmdName + ': command not found';
				if (isFinal && extracted.redirect && extracted.redirect.mergeToFd === '1') {
					terminal.printText(notFoundMsg);
				} else if (isFinal && extracted.redirect && extracted.redirect.fd === '2') {
					writeRedirectTarget(terminal, extracted.redirect, [notFoundMsg]);
				} else {
					terminal.printError(notFoundMsg);
				}
				if (!isFinal) { stdin = []; continue; }
				self._notFound = true;
				return false;
			}

			var stageArgs = [terminal].concat(tokens);
			self._pipedStdin = stdin;
			var stageResult;
			var stageErrors = terminal._errCount || 0;

			if (isFinal && !extracted.redirect) {
				// Last stage, nothing to redirect — render both streams live.
				stageResult = self.commands[stageCmdName].apply(self, stageArgs);
			} else {
				var out = captureStageOutput(terminal, function () {
					stageResult = self.commands[stageCmdName].apply(self, stageArgs);
				});

				if (!isFinal) {
					// Intermediate stage: stdout feeds the pipe; stderr
					// isn't part of the pipe, so it still shows up live.
					renderCapturedStream(terminal, out.stderr, true);
					stdin = out.stdout;
				} else if (extracted.redirect.mergeToFd === '1') {
					// 2>&1: stderr folded into stdout, both rendered live
					// (there's no file target — it's a merge, not a save).
					renderCapturedStream(terminal, out.stdout.concat(out.stderr), false);
					stdin = out.stdout;
				} else if (extracted.redirect.fd === '2') {
					// stderr redirected — stdout still shows up live.
					renderCapturedStream(terminal, out.stdout, false);
					if (!writeRedirectTarget(terminal, extracted.redirect, out.stderr)) stageResult = false;
					stdin = out.stdout;
				} else {
					// stdout redirected — stderr still shows up live.
					renderCapturedStream(terminal, out.stderr, true);
					if (!writeRedirectTarget(terminal, extracted.redirect, out.stdout)) stageResult = false;
					stdin = out.stdout;
				}
			}
			if (isFinal) {
				if (stageResult === undefined) stageResult = (terminal._errCount || 0) > stageErrors ? 1 : 0;
				self._lastResult = stageResult;
				finalResult = stageResult !== false && !(typeof stageResult === 'number' && stageResult !== 0);
			}
			self._pipedStdin = null;
		}
		return finalResult;
		} finally { self._pipedStdin = previousStdin; }
	},
	suggestCompletion: function(terminal, segment) {
		// 1. Get the full buffer and split it
		var fullInput = terminal.buffer; 
		var parts = fullInput.split(' ');
		
		// 2. Decide what we are completing: Command or Filename?
		var isCommand = parts.length === 1;
		var lastPart = parts[parts.length - 1]; // The part currently being typed
	
		var suggestions = [];
		
		if (isCommand) {
			// --- COMMAND COMPLETION ---
			DOM.each(this.tabSuggestions(), function(name) {
				if (name.startsWith(lastPart)) {
					suggestions.push(name);
				}
			});
		} else {
			// --- FILENAME COMPLETION ---
			// Get files from current directory (TerminalShell.pwd)
			var files = Object.keys(TerminalShell.pwd);
			
			// Filter out system properties/hidden files
			files = files.filter(function(f) { 
				return !f.startsWith('.'); 
			});
	
			// Find matches
			DOM.each(files, function(index, name) {
				if (name.startsWith(lastPart)) {
					suggestions.push(name);
				}
			});
		}
	
		// 3. Handle Results
		if (suggestions.length > 1) {
			// Multiple matches: print them all
			var echoP = DOM.elWith('p', 'text', terminal.config.prompt + terminal.buffer);
			echoP.classList.add('command');
			terminal.print(echoP);
			terminal.print(DOM.elWith('span', 'text', suggestions.join('  ')));
			return null;
		} else if (suggestions.length === 1) {
			// Single match: return the full completion; tabComplete() inserts it.
			return suggestions[0];
		}
		return null;
	},
    tabSuggestions: function() {
        return this.commands;
    }
};

/**
   The Terminal object implements the basic functionality needed for
   supporting a CLI-like interface for web applications. It works
   together with the TerminalShell interface to provide features
   similar to conventional Unix shells, e.g. a command-line interface.

   As a general rule, members which are not documented should not be
   used by client code. (When i got this code, none of it was
   documented, and i haven't reverse-engineered all of the functions
   enough to document them.)

   The members which are of most interest to client code:

   - Terminal.config configuration options.

   - Terminal.print() prints output to the console.

   - Terminal.runCommand() runs a command via the console interface.

   - Terminal.clear() clears the console (like Ctrl-L in many Unix
   shells).
*/
var Terminal = {
        /** Internal command buffer. */
	buffer: '',
        /** Internal cursor pos. */
	pos: 0,
        /** Command history (strings). */
	history: [],
        /** Current position in the history chain. */
	historyPos: 0,
        /** Ctrl-U/Ctrl-K kill buffer, restored by Ctrl-Y. */
	_killBuffer: '',
        /** Whether a Ctrl-R reverse-i-search is currently in progress. */
	_searchActive: false,
        /** Whether keyboard input is accepted right now. */
	promptActive: true,
        /** Set by lock(): input stays off for good, whatever later code
            (e.g. setWorking(false) when a comic finishes loading) asks. */
	locked: false,
        /** ??? */
	cursorBlinkState: true,
        /** Internal setTimeout() return value holder. */
	_cursorBlinkTimeout: null,
        /**
           Current index in the config.spinnerCharacters array.
         */
	spinnerIndex: 0,
        /** Internal setTimeout() return value holder. */
	_spinnerTimeout: null,

        /** An object which implements the TerminalShell interface. */
	output: TerminalShell,
	/** Configurable options. */
	config: {
               /** ??? */
		scrollStep:			20,
                /** Scroll speed (ms). */
		scrollSpeed:		100,
                /** How many px from the bottom still counts as "at the
                    bottom" for auto-scroll purposes. Above this, new
                    output no longer drags the view down, so scrollback
                    stays put while you read it. */
		scrollStickSlop:	40,
                /** Scrollback: the most lines (children of #display) kept
                    on screen. Older lines are dropped once you are at the
                    bottom, like a real terminal. Every extra line costs
                    layout and style work on each frame, and the CRT
                    text-shadow makes that work expensive. 0 = unlimited. */
		scrollback:		4000,
                /** Background color of the cursor. */
		bg_color:			'#000',
                /** Foreround color of the cursor. */
		fg_color:			'var(--phosphor)',
                /** Cursor blink time (ms). */
		cursor_blink_time:	700,
                /** Cursor style. Either 'block' or any other value (which
                    are all equivalent.
                */
		cursor_style:		'block',
                /** Default prompt string. It can be any type supported as
                    an argument to jQuery.append().
                */
		prompt:				'ehumperdinck@enderconsole:/$ ',
                /**
                   A sequence which is used to generate an animation
                   effect with the console is "busy."
                */
		//spinnerCharacters:	['[   ]','[.  ]','[.. ]','[...]'],
		spinnerCharacters:	['[ | ]','[ / ]','[ - ]','[ \\ ]'],
                /** Interval (in ms) between steps in spinner animations. */
		spinnerSpeed:		250,
                /** When the terminal outputs text, the interval between
                    individual characters is defined by this value (in ms).
                */
		typingSpeed:		50,
                /* Relative URL path, WITH trailing slash, to runtime-loadable components.*/
                componentPath: '',
                /*
                  Setting this to true enables the Terminal.debug()
                  function. If this value is false, Terminal.debug()
                  is a no-op.
                */
                debug:false,
                /**
                   If copyCommandLineOnExec is false then
                   processInputBuffer() will not create a copy of the
                   command line in the display area when it executes a
                   command.

                   Turning this off gives the visual effect of only
                   having a single command line, without repeated copies
                   of the prompt and entered commands in the display
                   area.
                 */
                copyCommandLineOnExec:     true,
                /**
                   The collection of jQuery selectors used
                   for the various UI components needed by
                   the framework.

                   TODO: document each of these. For now, the
                   demo/sample page included with this class'
                   source code must suffice.
                */
                select:{
                    screen:'#screen',
                    display:'#display',
                    prompt:'#prompt',
                    cursor:'#cursor',
                    inLine:'#inputline',
                    bottomLine:'#bottomline',
                    spinner:'#spinner',
                    lCommand:'#lcommand',
                    rCommand:'#rcommand'
                }
	},

        /**
           Internal state regarding the use of "sticky" key modifiers
           for ctrl, alt, and (believe it or not) Scroll-Lock (only
           the second time ever i've seen that key used).
        */
	sticky: {
                /**
                   These values mark whether a given
                   key is currently in sticky mode
                   or not.
                 */
		keys: {
			ctrl: false,
			alt: false,
			scroll: false
		},

                /**
                   Cache of jQuery-wrapped indicator elements, keyed by
                   name. set()/resetAll() run on every keyup, so re-querying
                   the DOM for '#ctrl-indicator' etc. every keystroke is
                   wasted work; look each one up once and reuse it.
                 */
                _indicators: {},
                _indicator: function(key) {
                    if (!this._indicators[key]) {
                        this._indicators[key] = DOM.qs('#' + key + '-indicator');
                    }
                    return this._indicators[key];
                },
		
		set: function(key, state) {
			if (this.keys[key] === state) {
				return; // already in this state — nothing to touch
			}
			this.keys[key] = state;
			DOM.toggle(this._indicator(key), state);
		},
		
		toggle: function(key) {
			this.set(key, !this.keys[key]);
		},
		
		reset: function(key) {
			this.set(key, false);
		},
		
		resetAll: function(key) {
			DOM.each(this.keys, (name, value) => {
				this.reset(name);
			});
                },
                /**
                   A client-configurable map of keys for sticky-mode.

                   Currently only the keymap.ctrl entry is honored by
                   Terminal.

                   Keymaps are keyed on a single lower-case letter and
                   their value is a function with the signature:

                   function(terminal)

                   it gets passed the Terminal object on whos behalf
                   the keymap is acting.

                   e.g. to configure Ctrl-X to run the command "foo":

                   Terminal.sticky.keymap.ctrl.x =
                      function(term) { term.runCommand("foo"); };

                    Note that not all keys are configurable: some
                    browsers unconditionally intercept certain keys
                    (e.g. Ctrl-W typically closes the current tab).
                */
                keymap:{
                    ctrl:{
                    w:function(term) { term.deleteWord(); },
                    h:function(term){ term.deleteCharacter(false);},
                    l:function(term){ term.clear(); },
                    a:function(term){ term.setPos(0); },
                    e:function(term){ term.setPos(term.buffer.length); },
                    d:function(term){ term.runCommand('logout'); },
                    u:function(term){ term.killToStart(); },
                    k:function(term){ term.killToEnd(); },
                    y:function(term){ term.yank(); },
                    r:function(term){ term.enterReverseSearch(); },
                    c:function(term){ term.interrupt(); },
                    z:function(term){ if (TerminalShell.onSuspend) TerminalShell.onSuspend(term); },
                    }/*ctrl*/
                }/*keymap*/
                
	},

        /**
           Philosophically speaking, init() must be called one time by
           clients before they start using Terminal. That said, the
           default distro of these sources do it themselves by
           registering a jQuery(document).ready() handler.

           When initialization is complete, an event 'cli-load' is
           triggered via the jQuery(this.config.select.screen) object.

           If the client needs to customize Terminal.config entries,
           note that some of them (namely the config.select entries)
           must be configured before init() is called. Thus
           client-side configuration should take place via
           global-scope code, and not as part of an onload() handler
           (which may be triggered after init() is called). For
           example, add the following line to your script's global
           code to change the ID used for the "screen" UI element:

           Terminal.config.select.screen = '#myCustomScreen';
        */
	init: function() {
                var term = this;
		function ifActive(func) {
			return function() {
				if (!term.editorActive && !term.locked && term.promptActive && !(arguments[0] && arguments[0].target && arguments[0].target.closest && arguments[0].target.closest("#nano-overlay, input:not(.clipboard), textarea:not(.clipboard), [contenteditable=true]"))) {
					func.apply(this, arguments);
				}
			};
		}
		/* Chainable shim so this long binding chain keeps its shape.
		   addEventListener sets `this` to the element just like jQuery
		   did, and every handler here reads only native event
		   properties (which/keyCode/shiftKey/ctrlKey/preventDefault),
		   so the handler bodies port unchanged. */
		var docEvents = {
			on: function (type, fn) { document.addEventListener(type, fn); return this; }
		};
		docEvents
			.on('keypress', ifActive((e) => {	
                                var character, letter;
				if (e.which >= 32 && e.which <= 126) {   
					character = String.fromCharCode(e.which);
					letter = character.toLowerCase();
				} else {
					return;
				}
				
				if (/opera|opr/i.test(navigator.userAgent) && !(/[\w\s]/.test(character))) {
					return; // sigh.
				}

				// Reverse-i-search swallows all input except Ctrl-R (cycle
				// to the next match) and Ctrl-G (cancel) — everything else
				// narrows the search query.
				if (this._searchActive) {
					if (this.sticky.keys.ctrl && letter === 'r') {
						this._searchMatchIndex--;
						this._reverseSearch();
						this.sticky.resetAll();
					} else if (this.sticky.keys.ctrl && letter === 'g') {
						this._cancelReverseSearch();
						this.sticky.resetAll();
					} else if (character) {
						this._searchQuery += character;
						this._searchMatchIndex = this.history.length - 1;
						this._reverseSearch();
					}
					e.preventDefault();
					return;
				}
				
				if (this.sticky.keys.ctrl) {
                                    if( this.sticky.keymap && this.sticky.keymap.ctrl )  {
                                        if( letter in this.sticky.keymap.ctrl ) {
                                            this.sticky.keymap.ctrl[letter]( this );
                                        }
                                    }
                                    else  {
					if (letter == 'w') {
						this.deleteWord();
					} else if (letter == 'h') {
						term.deleteCharacter(false);
					} else if (letter == 'l') {
						this.clear();
					} else if (letter == 'a') {
						this.setPos(0);
					} else if (letter == 'e') {
						this.setPos(this.buffer.length);
					} else if (letter == 'd') {
						this.runCommand('logout');
					} else if (letter == 'u') {
						this.killToStart();
					} else if (letter == 'k') {
						this.killToEnd();
					} else if (letter == 'y') {
						this.yank();
					} else if (letter == 'r') {
						this.enterReverseSearch();
					}
                                    }
				} else if (this.sticky.keys.alt) {
					if (letter == 'b') {
						this.moveWordLeft();
					} else if (letter == 'f') {
						this.moveWordRight();
					}
				} else {
					if (character) {
						this.addCharacter(character);
						e.preventDefault();
					}
				}
			}))
			.on('keydown', Hotkeys.key('return', ifActive(function(e) {
				if (term._searchActive) {
					term._acceptReverseSearch();
				} else {
					term.processInputBuffer();
				}
			})))
			.on('keydown', Hotkeys.key('esc', ifActive(function(e) {
				if (term._searchActive) {
					term._cancelReverseSearch();
				}
			})))
			.on('keydown', Hotkeys.key('backspace', ifActive(function(e) {
				e.preventDefault();
				if (term._searchActive) {
					term._searchQuery = term._searchQuery.slice(0, -1);
					term._searchMatchIndex = term.history.length - 1;
					term._reverseSearch();
				} else {
					term.deleteCharacter(e.shiftKey);
				}
			})))
			.on('keydown', Hotkeys.key('del', ifActive(function(e) { term.deleteCharacter(true); })))
			.on('keydown', Hotkeys.key('left', ifActive(function(e) { term.moveCursor(-1); })))
			.on('keydown', Hotkeys.key('right', ifActive(function(e) { term.moveCursor(1); })))
			.on('keydown', Hotkeys.key('up', ifActive(function(e) {
				e.preventDefault();
				if (e.shiftKey || term.sticky.keys.scroll) {
					term.scrollLine(-1);
				} else if (e.ctrlKey || term.sticky.keys.ctrl) {
					term.scrollPage(-1);
				} else {
					term.moveHistory(-1);
				}
			})))
			.on('keydown', Hotkeys.key('down', ifActive(function(e) {
				e.preventDefault();
				if (e.shiftKey || term.sticky.keys.scroll) {
					term.scrollLine(1);
				} else if (e.ctrlKey || term.sticky.keys.ctrl) {
					term.scrollPage(1);
				} else {
					term.moveHistory(1);
				}
			})))
			.on('keydown', Hotkeys.key('pageup', ifActive(function(e) { term.scrollPage(-1); })))
			.on('keydown', Hotkeys.key('pagedown', ifActive(function(e) { term.scrollPage(1); })))
			.on('keydown', Hotkeys.key('home', ifActive(function(e) {
				e.preventDefault();
				if (e.ctrlKey || term.sticky.keys.ctrl) {
					term.jumpToTop();
				} else {
					term.setPos(0);
				}
			})))
			.on('keydown', Hotkeys.key('end', ifActive(function(e) {
				e.preventDefault();
				if (e.ctrlKey || term.sticky.keys.ctrl) {
					term.jumpToBottom();
				} else {
					term.setPos(term.buffer.length);
				}
			})))
/*			.on('keydown', Hotkeys.key('tab', function(e) {
				e.preventDefault();
			}))*/
            .on('keydown', Hotkeys.key('tab', ifActive(function(e) {
                e.preventDefault();
                term.tabComplete();
            })))
			// Real Ctrl+letter chords (held together, not the sticky
			// tap-then-letter style) run the same keymap. Ctrl+C is left
			// to the browser while text is selected, so copying works.
			.on('keydown', function(e) {
				if (term.editorActive || !e.ctrlKey || e.altKey || e.metaKey) return;
				var k = (e.key || '').toLowerCase();
				if (k.length !== 1) return;
				term._chordUsed = true; // the Ctrl keyup must not go sticky
				if (!term.promptActive && k !== 'c' && k !== 'z') return;
				if (k === 'c') {
					var sel = window.getSelection && window.getSelection();
					if (sel && String(sel).length) return;
				}
				var map = term.sticky.keymap && term.sticky.keymap.ctrl;
				if (map && Object.prototype.hasOwnProperty.call(map, k)) {
					e.preventDefault();
					if (term.locked) return;
					map[k](term);
				}
			})
			.on('keyup', function(e) {
				if (term.editorActive) return;
				var keyName = Hotkeys.name(e);
				if (keyName === 'ctrl' && term._chordUsed) {
					term._chordUsed = false;
					return;
				}
				if (keyName in {'ctrl':true, 'alt':true, 'scroll':true}) {
					term.sticky.toggle(keyName);
				} else if (!(keyName in {'left':true, 'right':true, 'up':true, 'down':true})) {
					term.sticky.resetAll();
				}
			});

                var jqscr = DOM.qs(this.config.select.screen);

		/* Live resize / rotation handling.

		   The layout itself is CSS, so it reflows on its own. Three
		   things still need JS:

		   1. On mobile, opening the keyboard shrinks the *visual*
		      viewport but not the layout viewport, so a height:100%
		      body keeps its full size and the input line ends up
		      hidden behind the keyboard. Publishing the real visible
		      height as --app-height lets the layout follow it.
		   2. Whether to re-pin to the bottom is decided from the
		      scroll position BEFORE the resize — rotating a device
		      while reading scrollback shouldn't throw the reader back
		      to the newest line.
		   3. resize fires continuously while a window edge is dragged,
		      so the work is coalesced into one rAF per frame. */
		var resizeRAF = null;
		function publishViewportHeight() {
			var vv = window.visualViewport;
			var h = vv ? vv.height : window.innerHeight;
			document.documentElement.style.setProperty('--app-height', h + 'px');
		}
		function onViewportChange() {
			var wasAtBottom = !jqscr ||
				(jqscr.scrollHeight - jqscr.scrollTop - jqscr.clientHeight) <= Terminal.config.scrollStickSlop;
			if (resizeRAF) cancelAnimationFrame(resizeRAF);
			resizeRAF = requestAnimationFrame(function () {
				resizeRAF = null;
				publishViewportHeight();
				if (wasAtBottom && jqscr) jqscr.scrollTop = jqscr.scrollHeight;
			});
		}

		publishViewportHeight();
		window.addEventListener('resize', onViewportChange);
		window.addEventListener('orientationchange', onViewportChange);
		if (window.visualViewport) {
			// Fires for keyboard show/hide and pinch-zoom, which plain
			// 'resize' does not reliably report on mobile browsers.
			window.visualViewport.addEventListener('resize', onViewportChange);
			window.visualViewport.addEventListener('scroll', onViewportChange);
		}

		this.setCursorState(true);
		this.setWorking(false);
		this.setPrompt(this.config.prompt);
		// 1. Add the animation class
		jqscr.classList.add('crt-turn-on');
		
		// 2. Wait 100ms for race condition
		setTimeout(function() {
			DOM.trigger(jqscr, 'cli-load');
		}, 100);
		
		// 3. Listen for the end of the animation to clean up. The
		// vendor-prefixed aliases jQuery listened for are long dead;
		// plain 'animationend' covers every browser that can run this.
		jqscr.addEventListener('animationend', function() {
			jqscr.classList.remove('crt-turn-on');
			// Force CSS to stay clean after animation
			jqscr.style.opacity = '1';
			jqscr.style.transform = 'none';
			jqscr.style.filter = '';
		}, { once: true });
	},
        /**
           Sets the terminal's prompt. p may be any object which can
           be passed as the first argument to jQuery.append().
        */
	setPrompt: function(p)
        {
            this.config.prompt = p;
            // Skip the DOM rebuild if the prompt text hasn't actually
            // changed (see updateInputDisplay(), which calls this on
            // every keystroke).
            if (p === this._lastRenderedPrompt) {
                return;
            }
            DOM.qs(this.config.select.prompt).replaceChildren(p instanceof Node ? p : document.createTextNode(String(p)));
            this._lastRenderedPrompt = p;
        },
	setCursorState: function(state, fromTimeout) {
		if(window.EnderDisplay&&EnderDisplay.reduced())state=true;
        this.cursorBlinkState = state;
                var jqcurs = DOM.qs(this.config.select.cursor);
		if (this.config.cursor_style == 'block') {
			if (state) {
				jqcurs.style.color = this.config.bg_color; jqcurs.style.backgroundColor = this.config.fg_color;
			} else {
				jqcurs.style.color = this.config.fg_color; jqcurs.style.background = 'none';
			}
		} else {
			if (state) {
				jqcurs.style.textDecoration = 'underline';
			} else {
				jqcurs.style.textDecoration = 'none';
			}
		}
		
		// (Re)schedule next blink.
		if (!fromTimeout && this._cursorBlinkTimeout) {
			window.clearTimeout(this._cursorBlinkTimeout);
			this._cursorBlinkTimeout = null;
		}
		this._cursorBlinkTimeout = window.setTimeout(() => {
			this.setCursorState(!this.cursorBlinkState, true);
		}, this.config.cursor_blink_time);
	},
	
	updateInputDisplay: function() {
		var left = '', underCursor = ' ', right = '';

		if (this.pos < 0) {
			this.pos = 0;
		}
		if (this.pos > this.buffer.length) {
			this.pos = this.buffer.length;
		}
		if (this.pos > 0) {
			left = this.buffer.substr(0, this.pos);
		}
		if (this.pos < this.buffer.length) {
			underCursor = this.buffer.substr(this.pos, 1);
		}
		if (this.buffer.length - this.pos > 1) {
			right = this.buffer.substr(this.pos + 1, this.buffer.length - this.pos - 1);
		}

                var jqcurs = DOM.qs(this.config.select.cursor);
		DOM.qs(this.config.select.lCommand).textContent = left;
		jqcurs.textContent = underCursor;
		if (underCursor == ' ') {
			jqcurs.innerHTML = '&nbsp;';
		}
		DOM.qs(this.config.select.rCommand).textContent = right;
		this.setPrompt(this.config.prompt);
		return;
	},
	
	clearInputBuffer: function() {
		this.buffer = '';
		this.pos = 0;
		this.updateInputDisplay();
	},

        /** Clears the contents of the whole terminal GUI, leaving one
            with only a prompt.
        */
	clear: function() {
        if(window.EnderTTY) EnderTTY.flush();
		DOM.qs(this.config.select.display).innerHTML = '';
	},
	
	addCharacter: function(character) {
		var left = this.buffer.substr(0, this.pos);
		var right = this.buffer.substr(this.pos, this.buffer.length - this.pos);
		this.buffer = left + character + right;
		this.pos++;
		this.updateInputDisplay();
		this.setCursorState(true);
	},
	
	deleteCharacter: function(forward) {
		var offset = forward ? 1 : 0;
		if (this.pos >= (1 - offset)) {
			var left = this.buffer.substr(0, this.pos - 1 + offset);
			var right = this.buffer.substr(this.pos + offset, this.buffer.length - this.pos - offset);
			this.buffer = left + right;
			this.pos -= 1 - offset;
			this.updateInputDisplay();
		}
		this.setCursorState(true);
	},
	
	deleteWord: function() {
		if (this.pos > 0) {
			var ncp = this.pos;
			while (ncp > 0 && this.buffer.charAt(ncp - 1) !== ' ') {
				ncp--;
			}
			var left = this.buffer.substr(0, ncp);
			var right = this.buffer.substr(this.pos);
			this.buffer = left + right;
			this.pos = ncp;
			this.updateInputDisplay();
		}
		this.setCursorState(true);
	},

        /** Ctrl-U: kill from the start of the line to the cursor, saving the
            killed text so a later Ctrl-Y can yank it back. */
	killToStart: function() {
		this._killBuffer = this.buffer.substring(0, this.pos);
		this.buffer = this.buffer.substring(this.pos);
		this.pos = 0;
		this.updateInputDisplay();
		this.setCursorState(true);
	},

        /** Ctrl-K: kill from the cursor to the end of the line. */
	killToEnd: function() {
		this._killBuffer = this.buffer.substring(this.pos);
		this.buffer = this.buffer.substring(0, this.pos);
		this.updateInputDisplay();
		this.setCursorState(true);
	},

        /** Ctrl-Y: yank back whatever the last Ctrl-U/Ctrl-K killed. */
	yank: function() {
		if (!this._killBuffer) {
			return;
		}
		var left = this.buffer.substring(0, this.pos);
		var right = this.buffer.substring(this.pos);
		this.buffer = left + this._killBuffer + right;
		this.pos += this._killBuffer.length;
		this.updateInputDisplay();
		this.setCursorState(true);
	},

        /** Alt-B: move the cursor back one word. */
	moveWordLeft: function() {
		var pos = this.pos;
		while (pos > 0 && this.buffer.charAt(pos - 1) === ' ') pos--;
		while (pos > 0 && this.buffer.charAt(pos - 1) !== ' ') pos--;
		this.setPos(pos);
	},

        /** Alt-F: move the cursor forward one word. */
	moveWordRight: function() {
		var pos = this.pos;
		var len = this.buffer.length;
		while (pos < len && this.buffer.charAt(pos) === ' ') pos++;
		while (pos < len && this.buffer.charAt(pos) !== ' ') pos++;
		this.setPos(pos);
	},

        /**
           Adjusts the cursor position by the given relative number of
           characters.
        */
	moveCursor: function(val) {
		this.setPos(this.pos + val);
	},
	
	setPos: function(pos) {
		if ((pos >= 0) && (pos <= this.buffer.length)) {
			this.pos = pos;
			this.updateInputDisplay();
		}
		this.setCursorState(true);
	},
	
	moveHistory: function(val) {
		var newpos = this.historyPos + val;
		if ((newpos >= 0) && (newpos <= this.history.length)) {
			if (newpos == this.history.length) {
				this.clearInputBuffer();
			} else {
				this.buffer = this.history[newpos];
			}
			this.pos = this.buffer.length;
			this.historyPos = newpos;
			this.updateInputDisplay();
			this.jumpToBottom();
		}
		this.setCursorState(true);
	},

        /**
           Ctrl-R: reverse incremental search through history, readline-style.
           The search UI reuses the normal prompt/buffer display — while
           active, the prompt shows "(reverse-i-search)`query': " and the
           buffer shows the current match. Pressing Ctrl-R again cycles to
           the next (older) match for the same query; typing narrows the
           query; Enter runs the match; Escape/Ctrl-G restores the original
           line untouched.
        */
	enterReverseSearch: function() {
		if (this._searchActive) {
			this._searchMatchIndex--;
			this._reverseSearch();
			return;
		}
		this._searchActive = true;
		this._searchQuery = '';
		this._searchMatch = null;
		this._searchMatchIndex = this.history.length - 1;
		this._savedPrompt = this.config.prompt;
		this._savedBuffer = this.buffer;
		this._savedPos = this.pos;
		this._reverseSearch();
	},

	_reverseSearch: function() {
		var found = null;
		if (this._searchQuery) {
			for (var i = this._searchMatchIndex; i >= 0; i--) {
				if (this.history[i] && this.history[i].indexOf(this._searchQuery) > -1) {
					this._searchMatchIndex = i;
					found = this.history[i];
					break;
				}
			}
		}
		this._searchMatch = found;
		var label = (this._searchQuery && !found) ? 'failed reverse-i-search' : 'reverse-i-search';
		this.setPrompt('(' + label + ')`' + this._searchQuery + "': ");
		this.buffer = found || '';
		this.pos = this.buffer.length;
		this.updateInputDisplay();
	},

	_acceptReverseSearch: function() {
		var match = this._searchMatch;
		this._exitReverseSearch();
		if (match) {
			this.buffer = match;
			this.pos = this.buffer.length;
			this.processInputBuffer();
		} else {
			this.updateInputDisplay();
		}
	},

	_cancelReverseSearch: function() {
		var savedBuffer = this._savedBuffer;
		var savedPos = this._savedPos;
		this._exitReverseSearch();
		this.buffer = savedBuffer;
		this.pos = savedPos;
		this.updateInputDisplay();
	},

	_exitReverseSearch: function() {
		this._searchActive = false;
		this.setPrompt(this._savedPrompt);
	},

    tabComplete: function() {
        var left = this.buffer.substr(0, this.pos);
        var right = this.buffer.substr(this.pos, this.buffer.length - this.pos);
        var tabbed = left.split(' ').pop();

        var suggestion = this.output.suggestCompletion(this, tabbed);
        if (!suggestion) {
            return;
        }
        // A completion is either a string (a finished word: add a space)
        // or { text, final } -- final:false for a directory ("dir/") or a
        // longest-common-prefix, where typing simply continues.
        var isFinal = true;
        if (typeof suggestion === 'object') {
            isFinal = suggestion.final !== false;
            suggestion = suggestion.text;
        }
        if (suggestion.indexOf(tabbed) !== 0) {
            return;
        }

        this.buffer = left + suggestion.substr(tabbed.length) + right;
        this.pos+= suggestion.length - tabbed.length;
        if(isFinal && right.length == 0) {
            this.buffer += ' ';
            this.pos++;
        }
        this.updateInputDisplay();
        this.setCursorState(true);
    },
	addHistory: function(cmd) {
		this.historyPos = this.history.push(cmd);
	},

	jumpToBottom: function() {
		// Coalesced to one scroll per animation frame. Reading
		// scrollHeight right after appending forces the browser to lay
		// out the whole screen synchronously; a command printing 2,000
		// lines used to do that 2,000 times. The scroll is animated over
		// config.scrollSpeed ms anyway, so starting it on the next frame
		// is invisible.
		if (this._jumpPending) return;
		this._jumpPending = true;
		var self = this;
		requestAnimationFrame(function () {
			self._jumpPending = false;
			var scr = DOM.qs(self.config.select.screen);
			if (!scr) return;
			// animateScrollTop cancels any animation already in flight
			// rather than stacking another on top.
			DOM.animateScrollTop(scr, scr.scrollHeight, self.config.scrollSpeed);
		});
	},

	/* Output batching for print()/printError(). The "is the view at the
	   bottom?" check reads layout, so it is done once, before the first
	   line of a burst, and the follow-up (trim scrollback, scroll down)
	   runs once on the next frame. */
	_outputBatch: function() {
		if (this._batch) return this._batch;
		var scr = DOM.qs(this.config.select.screen);
		var stick = !scr || (scr.scrollHeight - scr.scrollTop - scr.clientHeight) <= this.config.scrollStickSlop;
		var self = this;
		this._batch = { stick: stick };
		requestAnimationFrame(function () {
			var b = self._batch;
			self._batch = null;
			if (!b) return;
            if(!b.stick){var display=DOM.qs(self.config.select.display);if(display&&self.config.scrollback&&display.children.length>2*self.config.scrollback)self.trimScrollback();return;}
			self.trimScrollback();
			self.jumpToBottom();
		});
		return this._batch;
	},

	/* Drops the oldest lines once #display holds more than
	   config.scrollback children (plus some slack, so it trims in
	   chunks rather than one line per print). Only called while the
	   view is pinned to the bottom, so nobody is reading what goes. */
	trimScrollback: function() {
		var max = this.config.scrollback;
		if (!max) return;
		var display = DOM.qs(this.config.select.display);
		if (!display || !display.firstChild) return;
		var n = display.children.length;
		if (n <= max + Math.max(50, max >> 3)) return;
		var range = document.createRange();
		range.setStartBefore(display.firstChild);
		range.setEndBefore(display.children[n - max]);
		range.deleteContents();
	},

	jumpToTop: function() {
                var scr = DOM.qs(this.config.select.screen);
		DOM.animateScrollTop(scr, 0, this.config.scrollSpeed);
	},
	
	scrollPage: function(num) {
                var scr = DOM.qs(this.config.select.screen);
		DOM.animateScrollTop(scr, scr.scrollTop + num * (scr.clientHeight * .75), this.config.scrollSpeed);
	},

	scrollLine: function(num) {
                var scr = DOM.qs(this.config.select.screen);
		DOM.stopScroll(scr);
		scr.scrollTop = scr.scrollTop + num * this.config.scrollStep;
	},

        /**
           Works similarly to conventional print() routines...

           Each argument is appended to the display area
           (jQuery(this.config.select.display)), with a single
           space between them.

           Arguments may be:

           - a jQuery object is appended as-is.

           - a Function is called and its return value used as content.

           - Anything else is assumed have a graceful toString()
           operation, and it will be treated as HTML.
        */
	printText: function() {
		return this.print.apply(this, Array.from(arguments, function (v) { var value=String(v == null ? "" : v);if(value.includes("\x07")&&window.EnderTTY){EnderTTY.ring();value=value.replace(/\x07/g, "");}return document.createTextNode(value); }));
	},
    printLines: function(lines) {
        var fragment=document.createDocumentFragment();
        lines.forEach(function(line){var p=document.createElement('p');p.textContent=String(line == null?'':line);fragment.appendChild(p);});
        if(this===Terminal && window.EnderTTY) Array.from(fragment.children).forEach(EnderTTY.pace);
        this._outputBatch();DOM.qs(this.config.select.display).appendChild(fragment);
    },
	printHTML: function() { return this.print.apply(this, arguments); },
	print: function() {
            var self = this;
            function prpush(jout, item) {
                if( item instanceof Function ) item = item();
                if( item instanceof Node || item instanceof DocumentFragment ) {
                    jout.append(item);          // nodes inserted verbatim
                    return;
                }
                item = ''+item;
                // Plain strings are PARSED AS HTML, which is deliberate:
                // many commands emit markup like <br> and <a href>. Native
                // .append() would escape them instead, so insertAdjacentHTML
                // is required to preserve the old jQuery .append() behavior.
                // Untrusted input must never reach here as a plain string —
                // the command echo, echo, and the error handler all wrap it
                // in a text node first.
                if( item ) jout.insertAdjacentHTML('beforeend', item);
            }
            function pr(obj) {
                // Only auto-scroll when the view is already at (or near)
                // the bottom. Checked BEFORE appending, so that scrolling
                // up to read earlier output isn't yanked back down the
                // moment anything else prints. Explicit jumpToBottom()
                // calls elsewhere still force the issue. The check and
                // the scroll happen once per frame (_outputBatch), not
                // once per line.
                self._outputBatch();
                if(self===Terminal && window.EnderTTY) EnderTTY.pace(obj);
                DOM.qs(self.config.select.display).append(obj);
            }
            var out = document.createElement('p');
            if(! arguments.length) {
                pr(out);
                return;
            }
            var av = Array.prototype.slice.call(arguments, 0);
            var i = 0;
            for( ; i<av.length; ++i ) {
                prpush( out, av[i] );
                if( i != (av.length-1) ) prpush(out, ' ');
            }
            pr(out);
	},
        /**
           Same as print(), but for stderr rather than stdout (and plain
           strings are text, not HTML): the output
           is tagged with the `error` class (styled dimmer/differently-
           tinted — see style-crt.min.css) and is what `2>`/`2>>`/
           `2>/dev/null` redirect and capture instead of the normal
           stdout stream. Use this for genuine command failures (file not
           found, unrecognized command, etc.) rather than plain print().
        */
	printError: function() {
            var self = this;
            // Counted so the shell can give a command that complained but
            // returned nothing a non-zero exit status ($?, &&, ||).
            this._errCount = (this._errCount || 0) + 1;
            function prpush(jout, item) {
                if( item instanceof Function ) item = item();
                if( item instanceof Node || item instanceof DocumentFragment ) {
                    jout.append(item);          // nodes inserted verbatim
                    return;
                }
                item = ''+item;
                // Unlike print(), error strings are inserted as TEXT. No
                // caller passes markup here, and nearly every error message
                // quotes something the user typed (a path, a user name).
                if( item ) jout.append(document.createTextNode(item));
            }
            function pr(obj) {
                // Only auto-scroll when the view is already at (or near)
                // the bottom. Checked BEFORE appending, so that scrolling
                // up to read earlier output isn't yanked back down the
                // moment anything else prints. Explicit jumpToBottom()
                // calls elsewhere still force the issue. The check and
                // the scroll happen once per frame (_outputBatch), not
                // once per line.
                self._outputBatch();
                if(self===Terminal && window.EnderTTY) EnderTTY.pace(obj);
                DOM.qs(self.config.select.display).append(obj);
            }
            var out = document.createElement('p');
            out.classList.add('error');
            if(! arguments.length) {
                pr(out);
                return;
            }
            var av = Array.prototype.slice.call(arguments, 0);
            var i = 0;
            for( ; i<av.length; ++i ) {
                prpush( out, av[i] );
                if( i != (av.length-1) ) prpush(out, ' ');
            }
            pr(out);
	},
        /** Trims leading whitespace from value. */
        ltrim:function (value) {
             if (value) {
                 var re = /\s*((\S+\s*)*)/;
                 return value.replace(re, '$1');
             }
             return '';
        },
        /** Trims trailing whitespace from value. */
        rtrim:function(value) {
            /* rtrim(), ltrim(), trim() came from http://snippets.dzone.com/posts/show/701 */
	    if (value) {
                var re = /((\s*\S+)*)\s*/;
                return value.replace(re, '$1');
            }
            return '';
        },
        /** Trims leading/trailing whitespace from value. */
	trim:function(value) {
                 return (value)
                 ? this.ltrim(this.rtrim(value))
                 : '';
        },
        /**
           Processes the current contents of the CLI buffer, clearing
           the buffer and dispatching the buffer to a command handler
           based on its first token.
        */
	processInputBuffer: function() {
                if(this.config.copyCommandLineOnExec) {
                    var prompt = (this.config.prompt instanceof Node)
                        ? this.config.prompt.cloneNode(true)
                        : ''+this.config.prompt;
                    // The buffer is whatever the user typed, so it must go in
                    // as a text node: jQuery's .append() parses strings as
                    // HTML, which made `<img src=x onerror=...>` execute when
                    // echoed back here. The prompt above is site-controlled
                    // and may legitimately contain markup, so it stays as-is.
                    var cmdLine = document.createElement('p');
                    cmdLine.classList.add('command');
                    // prompt is site-controlled and may contain markup, so it
                    // is parsed; the buffer is user input and must not be.
                    if (prompt instanceof Node) cmdLine.append(prompt);
                    else cmdLine.insertAdjacentHTML('beforeend', prompt);
                    cmdLine.append(document.createTextNode(this.buffer));
                    this.print(cmdLine);
                }
                var cmd = this.trim(this.buffer);
                this.clearInputBuffer();
		if (cmd.length == 0) {
			return false;
		}
		this.addHistory(cmd);
		if (this.output) {
			return this.output.process(this, cmd);
		} else {
			return false;
		}
	},
	
	/** Ctrl-C: abandon the line being typed (or a busy command), echo it
	    with ^C like a real terminal, and give back a fresh prompt. */
	interrupt: function() {
		if (this.locked) return;
		if (this._searchActive) this._exitReverseSearch();
		var line = DOM.elWith('p', 'text', this.config.prompt + this.buffer + '^C');
		line.classList.add('command');
		DOM.qs(this.config.select.display).append(line);
		this.buffer = '';
		this.pos = 0;
		if (typeof TerminalShell !== 'undefined') {
			TerminalShell.lastStatus = 130;
			if (typeof TerminalShell.onInterrupt === 'function') {
				try { TerminalShell.onInterrupt(this); } catch (e) {}
			}
		}
		if (this._spinnerTimeout || !this.promptActive) this.setWorking(false);
		this.setPromptActive(true);
		this.updateInputDisplay();
		this.jumpToBottom();
	},

	/** Undoes lock(), for the few scripted sequences (kernel panic,
	    power cycle) that take input away and later give it back. */
	unlock: function() {
		this.locked = false;
		DOM.qsa(this.config.select.prompt + ', ' + this.config.select.cursor).forEach(DOM.show);
		this.setPromptActive(true);
	},

	/** Permanently disables input and hides the prompt (logout, and the
	    lockout jokes). Only a page reload undoes it. */
	lock: function() {
		this.locked = true;
		this.promptActive = false;
		DOM.qsa(this.config.select.prompt + ', ' + this.config.select.cursor).forEach(DOM.hide);
	},

	setPromptActive: function(active) {
		if (this.locked) active = false;
		this.promptActive = active;
		DOM.toggle(DOM.qs(this.config.select.inLine), this.promptActive);
	},

        /** When the terminal is 'working', it displays a "waiting..." animation
            defined in this.config.spinnerCharacters. When the terminal is
            not "working", the animation is disabled.
        */
	setWorking: function(working) {
		var spinnerEl = DOM.qs(this.config.select.spinner);
		var screenEl = DOM.qs(this.config.select.screen);
		if (working && !this._spinnerTimeout) {
                    // The old chain was:
                    //   $(display + ' .command:last-child')
                    //     .add($(bottomLine)).last().append($(spinner))
                    // jQuery's .add() sorts the combined set in document
                    // order, so .last() meant "whichever of these two sits
                    // later in the document" — determined explicitly here
                    // rather than assuming it's always the bottom line.
                    var candidates = DOM.qsa(this.config.select.display + ' .command:last-child');
                    var bottomEl = DOM.qs(this.config.select.bottomLine);
                    if (bottomEl) candidates.push(bottomEl);
                    var host = candidates.reduce(function (later, el) {
                        if (!later) return el;
                        // DOCUMENT_POSITION_FOLLOWING: el comes after `later`
                        return (later.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) ? el : later;
                    }, null);
                    if (host && spinnerEl) host.appendChild(spinnerEl);

                    this._spinnerTimeout = window.setInterval(() => {
				if (!DOM.isVisible(spinnerEl)) {
					DOM.fadeIn(spinnerEl);
				}
				this.spinnerIndex = (this.spinnerIndex + 1) % this.config.spinnerCharacters.length;
				if (spinnerEl) spinnerEl.textContent = this.config.spinnerCharacters[this.spinnerIndex];
			}, this.config.spinnerSpeed);
			this.setPromptActive(false);
			DOM.trigger(screenEl, 'cli-busy');
		} else if (!working && this._spinnerTimeout) {
			clearInterval(this._spinnerTimeout);
			this._spinnerTimeout = null;
			DOM.fadeOut(spinnerEl);
			this.setPromptActive(true);
			DOM.trigger(screenEl, 'cli-ready');
		}
	},
        /**
           Runs a command in the form "command [arg1 ... argN]".
           After it is run (if it is run and returns), if onCompletion
           is-a Function then it is called and passed this object.

           If command is an array it is assumed to be a list of
           command strings and they are run in order (stopping if any
           of them throws an exception). If onCompletion is used in
           conjunction with an array, it is only called once after
           all commands complete successfully.


           The forst token of each command string must be a member of
           this.output.commands and must be a function following the
           TerminalShell.commands interface.

           If no such command is found, this.output.fallback (if
           set) is called and passed ( this, commandString ).

           See TerminalShell.commands for more documentation
           on the command interface.
           
           TODO: refactor this to:

           - Do smarter tokenization by default, instead of simply
           split()ing on spaces.
        */
	runCommand: function runCommand(command,onCompletion) {
                if (this.locked) return;
                // Cancel any typing animation still in progress from a
                // previous runCommand() call. Without this, calling
                // runCommand() again before an earlier one finishes typing
                // (rapid clicks on command links, a second programmatic
                // runCommand() firing mid-animation, etc.) leaves two
                // timers both appending to the same shared input buffer at
                // once — which is what produces garbled or duplicated-
                // looking text. (clearTimeout/clearInterval are
                // interchangeable on the same handle, so this still works
                // now that the animation below uses setTimeout instead.)
                if (this._typingInterval) {
                    window.clearTimeout(this._typingInterval);
                    this._typingInterval = null;
                }
		this.promptActive = false;
                var self = this;
                var doAnimate = runCommand.animate && !(window.EnderDisplay&&EnderDisplay.reduced());

                // Per-character delay: a baseline spread (default ~30-90ms,
                // scaled by config.typingSpeed so that knob still matters),
                // plus an extra pause after the character just typed if it
                // was punctuation — a longer beat after sentence-enders
                // than after commas, mimicking natural typing rhythm.
                function typingDelay(justTyped) {
                    var scale = self.config.typingSpeed / 50;
                    var delay = (30 + Math.random() * 60) * scale;
                    if (/[.!?]/.test(justTyped)) {
                        delay += (200 + Math.random() * 200) * scale;
                    } else if (/[,;:]/.test(justTyped)) {
                        delay += (80 + Math.random() * 100) * scale;
                    }
                    return delay;
                }

                function finishItem(result, av) {
                    function finish() {
                        if (av.length && !self.locked) return doList(av);
                        if (!self._spinnerTimeout) self.setPromptActive(!self.locked);
                        if (onCompletion instanceof Function) onCompletion(self);
                    }
                    if (result && typeof result.then === 'function') return result.then(finish, function(e) { self.printError(String(e)); self.setWorking(false); finish(); });
                    return finish();
                }
                function doList(av)
                {
                    var index = 0;
                    var item = av[0];
                    av.shift();
                    if(doAnimate)
                    {
                        self.clearInputBuffer();
                        function typeCharacter() {
                            if (index < item.length) {
                                var ch = item.charAt(index);
                                self.addCharacter(ch);
								typeSound();
                                ++index;
                                self._typingInterval = window.setTimeout(typeCharacter, typingDelay(ch));
                            } else {
                                self._typingInterval = null;
                                finishItem(self.processInputBuffer(), av);
                            }
                        };
                        self._typingInterval = window.setTimeout(typeCharacter, typingDelay(''));
                    }
                    else
                    {
                        var i = 0;
                        self.clearInputBuffer();
                        for( ; i < item.length; ++i )
                        {
                            self.addCharacter(item.charAt(i));
							typeSound();
                            ++index;
                        }
                        finishItem(self.processInputBuffer(), av);
                    }
                }
                if( ! Array.isArray(command) )
                {
                    var x = ''+command;
                    command = [x];
                }
                doList(command);
        },
        /**
           Loads the remote JavaScript script
           this.config.componentPath+'cli.'+name+'.js' via AJAX and
           executes it. The script is ASSUMED to contain code which
           adds new commands to this object.
        */
        loadCommandSet: function(name)
        {
            var src = this.config.componentPath+'cli.'+name+'.js';
            var self = this;
            self.debug("Loading command set ["+src+"]...");
            // Was jQuery.getScript(). A plain <script> injection does the
            // same job; the error branch is new — the old call had no
            // failure handler, so a missing command set failed silently.
            var tag = document.createElement('script');
            tag.src = src;
            tag.onload = function() {
                self.debug("Loaded command set ["+name+"].");
            };
            tag.onerror = function() {
                self.debug("Failed to load command set ["+name+"].");
            };
            document.head.appendChild(tag);
        },
        /** Works like print() but only outputs if this.config.debug
            is true. Each line of output is prefixed by an unspecified
            string (e.g. "DEBUG:") to differentiate the output from
            that of print().
        */
        debug: function()
        {
            if( this.config.debug ) {
                var av = Array.prototype.slice.apply(arguments,[0]);
                av.unshift( 'DEBUG:');
                this.print.apply( this, av );
            }
        }
};

/**
   If Terminal.runCommand.animate is false then Terminal.runCommand()
   will not animate the typing-out of commands passed to it.
*/
Terminal.runCommand.animate = true;
document.addEventListener('DOMContentLoaded', function() {
    DOM.show(DOM.qs('#welcome'));
    document.onkeydown = function(e) {
        typeSound();
        // Separate from typeSound on purpose: this is a hook for modes.js
        // (currently hacker mode's hackertyper-style reveal) to react to
        // genuine keystrokes, not another sound effect.
        if (typeof onModeKeystroke === 'function') onModeKeystroke(e);
        var inTextField = /^(textarea|input)$/i.test(e.target.nodeName) || (e.target.getAttribute && e.target.getAttribute('contenteditable'));
        if (!inTextField && Hotkeys.name(e) == 'backspace') {
            // Outside real inputs, only block the browser's back-navigation.
            return false;
        }
    };
    Terminal.init();
	
	// --- MONITOR CONTROLS ---

    // 1. POWER BUTTON
    var isPowerOn = true, powerTimer = null;
    var powerButton = DOM.qs('.switch');
    powerButton.addEventListener('click', function() {
        var screenEl=DOM.qs('#screen'), ledEl=DOM.qs('.led');
        if(typeof click==='function')click();
        clearTimeout(powerTimer);
        isPowerOn=!isPowerOn;
        ledEl.classList.toggle('off',!isPowerOn);
        screenEl.classList.toggle('turn-off',!isPowerOn);
        screenEl.classList.toggle('crt-turn-on',isPowerOn);
        if(isPowerOn){screenEl.style.display='';screenEl.style.opacity=1;}
        powerTimer=setTimeout(function(){if(!isPowerOn)screenEl.style.opacity=0;else screenEl.classList.remove('crt-turn-on');},500);
        document.dispatchEvent(new CustomEvent('ender-monitor-power',{detail:{on:isPowerOn}}));
    });

    // 2. BRIGHTNESS KNOB (3 States: Normal -> High -> Low)
    var brtState=0, brtClasses=['','brt-high','brt-low'], brtAngles=[0,45,-45];
    var brtKnob=DOM.qs('.knob[title="Brightness"]');
    function applyBrightness(state){brtState=state;brtKnob.style.transform='rotate('+brtAngles[state]+'deg)';var s=DOM.qs('#screen');s.classList.remove('brt-high','brt-low');if(brtClasses[state])s.classList.add(brtClasses[state]);}
    brtKnob.addEventListener('click',function(){applyBrightness((brtState+1)%3);if(typeof click==='function')click();});
    window.EnderMonitor={isOn:function(){return isPowerOn;},power:function(on){if(!!on!==isPowerOn)powerButton.click();},brightness:function(n){applyBrightness(n<=37?2:n>=75?1:0);return [50,100,25][brtState];}};

    // 3. CONTRAST KNOB (3 States: Normal -> High -> Low)
    // We start at state 1 (45deg) because you liked that look in the screenshot
    var conState = 1; 
    var conClasses = ['', 'con-high', 'con-low'];
    var conAngles = [0, 45, -45];

    // Initialize the visual state to match your screenshot
    DOM.qs('.knob[title="Contrast"]').style.transform = 'rotate(' + conAngles[conState] + 'deg)';

    DOM.qs('.knob[title="Contrast"]').addEventListener('click', function() {
        conState = (conState + 1) % conClasses.length;
        
        this.style.transform = 'rotate(' + conAngles[conState] + 'deg)';
        
        var screenEl = DOM.qs('#screen');
        conClasses.filter(Boolean).forEach(function (c) { screenEl.classList.remove(c); });
        if (conClasses[conState]) {
            screenEl.classList.add(conClasses[conState]);
        }
        
        if (typeof click === 'function') click();
    });

    // 4. PHOSPHOR KNOB (3 States: Green -> Amber -> White)
    // Unlike brightness/contrast this one names what it selected, since
    // "P3 amber" is more useful feedback than a knob that silently turned.
    var phosAngles = { green: -45, amber: 0, white: 45 };

    if (window.Phosphor) {
        // Keep the knob in sync however the palette gets changed —
        // by clicking it, or by the `phosphor` command.
        Phosphor.onChange(function (palette) {
            DOM.qs('#phosphor-knob').style.transform = 'rotate(' + phosAngles[palette.id] + 'deg)';
        });
        DOM.qs('#phosphor-knob').style.transform = 'rotate(' + phosAngles[Phosphor.current().id] + 'deg)';
    }

    DOM.qs('#phosphor-knob').addEventListener('click', function() {
        if (!window.Phosphor) return;
        var palette = Phosphor.next();

        if (typeof Terminal !== 'undefined' && Terminal.print) {
            Terminal.print('Phosphor: ' + palette.label + ' \u2014 ' + palette.blurb);
        }

        if (typeof click === 'function') click();
    });

// --- MOBILE KEYBOARD SUPPORT ---
		
		var clipboardEl = DOM.qs('.clipboard');

		// Only steal focus into the hidden textarea on touch devices. Doing
		// this unconditionally breaks desktop: once focus sits inside a
		// textarea, jQuery.hotkeys silently ignores every keydown-bound
		// shortcut (backspace, left/right, home/end, tab...) because it
		// assumes a real text input should handle those keys itself.
		var isTouchDevice = ('ontouchstart' in window) || (navigator.maxTouchPoints > 0);

		if (isTouchDevice) {

		// 1. Force Focus on Tap
		// Focus the hidden textarea so the virtual keyboard opens.
		// Bound to BOTH touchend and click: iOS Safari doesn't reliably
		// fire click on a plain, non-interactive <div> like #screen, and
		// focus() only raises the keyboard when called synchronously
		// inside a real user-gesture handler. touchend is what actually
		// arrives on touch; click covers hybrid/stylus devices.
		function focusClipboard(e) {
            if (Terminal.editorActive) return;
			// Don't steal focus from genuinely clickable UI.
			if (e.target.closest && e.target.closest('.click-link, .click-command, .switch, .knob, a, button, textarea, input')) {
				return;
			}
			var el = clipboardEl;
			if (!el) return;
			// Must be synchronous within the gesture — no setTimeout.
			try { el.focus({ preventScroll: true }); } catch (err) { el.focus(); }
		}

		var screenForFocus = DOM.qs(Terminal.config.select.screen);
		screenForFocus.addEventListener('touchend', focusClipboard);
		screenForFocus.addEventListener('click', focusClipboard);

		// 2. Handle Virtual Keyboard Input
		// Mobile keyboards trigger 'input', not 'keypress'.
		clipboardEl.addEventListener('input', function(e) {
			var val = this.value;
			// Same gate the keyboard handlers use: no typing into the
			// buffer during boot, pagers, games' busy states or lockouts.
			if (Terminal.editorActive || !Terminal.promptActive || Terminal.locked) {
				this.value = '';
				return;
			}
			
			// Detect Backspace (modern browsers)
			// 'deleteContentBackward' is the standard event for backspace on mobile
			if (e.inputType === 'deleteContentBackward') {
				Terminal.deleteCharacter(false);
			} 
			else if (val) {
				// Handle typed characters
				for (var i = 0; i < val.length; i++) {
					var c = val[i];
					
					// Handle Newlines (Enter key)
					if (c === '\n' || c.charCodeAt(0) === 13) {
						Terminal.processInputBuffer();
					} else {
						Terminal.addCharacter(c);
						// Optional: play sound (if audio context allows on mobile)
						if(typeof typeSound === 'function') typeSound();
						if(typeof onModeKeystroke === 'function') onModeKeystroke();
					}
				}
			}
			
			// Clear the trap so it's ready for the next character
			this.value = '';
		});

		// 3. Fallback for "Go/Enter" keys on some Android keyboards
		clipboardEl.addEventListener('keydown', function(e) {
			if (e.keyCode === 13) {
				e.preventDefault();
				// The document-level Enter binding would run the line a
				// second time now that it no longer ignores this textarea.
				e.stopPropagation();
				this.value = '';
				if (Terminal.editorActive || !Terminal.promptActive || Terminal.locked) return;
				if (Terminal._searchActive) Terminal._acceptReverseSearch();
				else Terminal.processInputBuffer();
			}
		});

		} // isTouchDevice

    // Handle Paste Events for the Command Line
    document.addEventListener('paste', function(e) {
        // 1. If we are in Nano (or any real textarea), let the browser handle it naturally.
        if (e.target.matches && e.target.matches('textarea, input')) {
            return;
        }

        // 2. Only paste if the terminal is ready for input
        if (!Terminal.editorActive && Terminal.promptActive && !Terminal.locked) {
            e.preventDefault();
            
            // 3. Get the clipboard text
            var text = (e.originalEvent || e).clipboardData.getData('text/plain');
            
            if (text) {
                // 4. Sanitize: Replace newlines with spaces to keep the command line unbroken
                text = text.replace(/[\r\n]+/g, ' ');

                // 5. Inject characters into the buffer
                // We loop through to ensure the cursor updates correctly
                for (var i = 0; i < text.length; i++) {
                    Terminal.addCharacter(text[i]);
                }
            }
        }
    });
    // ----------------------
});

/* Virtual serial terminal. Output is paced visually, never delays command execution. */
window.EnderTTY=(function(){
    var baud=38400,bellLength=100,next=0,animations=new Set(),audioContext,lastRing=-Infinity;
    function flush(){animations.forEach(function(a){a.cancel();});animations.clear();next=0;}
    function setBaud(n){flush();baud=n;return baud;}
    function setBell(n){bellLength=n;return n;}
    function pace(node){
        if(baud>=9600||!node.animate||window.EnderDisplay&&EnderDisplay.reduced()||Terminal.editorActive)return;
        var count=(node.textContent||'').length;if(!count||node.querySelector('img,canvas,iframe,video'))return;
        var now=performance.now(),delay=Math.max(0,next-now),duration=Math.min(5000,Math.max(25,count*10000/baud));
        if(delay>20000){flush();delay=0;} // fast-forward excessive backlog rather than reorder lines
        next=now+delay+duration;
        var previousWidth=node.style.width,previousMax=node.style.maxWidth;node.style.width='fit-content';node.style.maxWidth='100%';
        var a=node.animate([{clipPath:'inset(0 100% 0 0)'},{clipPath:'inset(0 0% 0 0)'}],{duration:duration,delay:delay,fill:'backwards',easing:'steps('+Math.min(200,count)+', end)'});
        animations.add(a);a.onfinish=a.oncancel=function(){animations.delete(a);node.style.width=previousWidth;node.style.maxWidth=previousMax;};
    }
    function ring(){if(!bellLength||!window.AudioContext||window.EnderAudio&&EnderAudio.state().muted||performance.now()-lastRing<60)return;lastRing=performance.now();try{audioContext=audioContext||new AudioContext();audioContext.resume().catch(function(){});var osc=audioContext.createOscillator(),gain=audioContext.createGain();osc.frequency.value=750;gain.gain.value=.08*(window.EnderAudio?EnderAudio.state().volume/100:1);osc.connect(gain);gain.connect(audioContext.destination);osc.start();osc.stop(audioContext.currentTime+bellLength/1000);osc.onended=function(){osc.disconnect();gain.disconnect();};}catch(e){}}
    return {pace:pace,flush:flush,baud:function(){return baud;},setBaud:setBaud,bellLength:function(){return bellLength;},setBell:setBell,ring:ring};
}());
