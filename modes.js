/*
 * modes.js — display modes + phosphor palette for the Ender console
 *
 * Two independent things live here:
 *
 *   Phosphor.*  the tube colour (green / amber / white monochrome),
 *               driven by the third bezel knob and the `phosphor`
 *               command. Purely a class on <html>; all the actual
 *               colours are CSS variables in style-crt.css.
 *
 *   Modes.*     an homage to the mode selector from xkcd 3227.
 *               Most modes are a CSS class on <body>; the ones that
 *               need real behaviour (bouncing, flying, audio, canvas
 *               work, scroll physics) get an activate/deactivate pair
 *               here. Every mode must clean up fully on deactivate so
 *               switching between them never leaves debris behind.
 */

/* ============================================================
   PHOSPHOR
   ============================================================ */
window.Phosphor = (function () {
	'use strict';

	var PALETTES = [
		{ id: 'green', label: 'P1 green',  blurb: 'The classic. Sore eyes by 3am.' },
		{ id: 'amber', label: 'P3 amber',  blurb: 'Easier on the eyes. Ask any VT220 survivor.' },
		{ id: 'white', label: 'P4 white',  blurb: 'Paper white. Very serious. Very business.' }
	];

	var current = 0;
	var listeners = [];

	function apply(index) {
		current = ((index % PALETTES.length) + PALETTES.length) % PALETTES.length;
		var html = document.documentElement;
		PALETTES.forEach(function (p) { html.classList.remove('phosphor-' + p.id); });
		html.classList.add('phosphor-' + PALETTES[current].id);
		try { localStorage.setItem('ender_phosphor', PALETTES[current].id); } catch (e) {}
		listeners.forEach(function (fn) {
			try { fn(PALETTES[current]); } catch (e) {}
		});
		return PALETTES[current];
	}

	function next() { return apply(current + 1); }

	function set(id) {
		for (var i = 0; i < PALETTES.length; i++) {
			if (PALETTES[i].id === id) return apply(i);
		}
		return null;
	}

	function restore() {
		var saved = null;
		try { saved = localStorage.getItem('ender_phosphor'); } catch (e) {}
		return set(saved || 'green');
	}

	return {
		palettes: PALETTES,
		next: next,
		set: set,
		restore: restore,
		onChange: function (fn) { listeners.push(fn); },
		current: function () { return PALETTES[current]; }
	};
}());


/* ============================================================
   MODES
   ============================================================ */
window.Modes = (function () {
	'use strict';

	// The last comic the terminal displayed — the closest thing this
	// site has to xkcd's single #comic element. Falls back to the
	// whole display if no comic is on screen yet.
	function comics() {
		return Array.prototype.slice.call(document.querySelectorAll('img.comic'));
	}
	function lastComic() {
		var all = comics();
		return all.length ? all[all.length - 1] : null;
	}

	function addBody(cls) { document.body.classList.add(cls); }
	function removeBody(cls) { document.body.classList.remove(cls); }
	function addHtml(cls) { document.documentElement.classList.add(cls); }
	function removeHtml(cls) { document.documentElement.classList.remove(cls); }

	// A plain mode is nothing but a body class.
	function cssMode(name, cls, blurb) {
		return {
			name: name,
			blurb: blurb,
			on: function () { addBody(cls); },
			off: function () { removeBody(cls); }
		};
	}

	/* ------------------------------------------------------------
	   British mode: shared by greyscale and dorian. Sprinkles a few
	   words into terminal output at random -- both what's already on
	   screen when the mode activates, and everything printed for as
	   long as it stays active, via a MutationObserver on #display
	   (the same place terminal.print() appends every line, so this
	   needs no changes to cli.js at all, unlike hacker mode's keydown
	   hook above, which has no DOM event to observe).
	   ------------------------------------------------------------ */
	var BRITISH_WORDS = ['bloody', 'cheerio', 'mate', 'guvnah', 'chap', 'barmy',
		'blimey', 'bollocks', 'bugger all', 'cheeky', 'cheers', 'chuffed',
		'codswallop', 'gormless', 'rubbish', 'wonky'];

	// Mutates one text node in place, recording [node, originalValue] in
	// `changes` so it can be restored exactly later. Skips whitespace/
	// symbol-only nodes and rolls the dice so this is noticeable without
	// touching literally every line.
	function britishify(node, changes) {
		var text = node.nodeValue;
		if (!text || !/[A-Za-z]{3}/.test(text)) return;
		if (Math.random() > 0.35) return;

		var words = text.split(' ');
		if (words.length < 2) return;

		var pick = BRITISH_WORDS[Math.floor(Math.random() * BRITISH_WORDS.length)];
		var insertAt = 1 + Math.floor(Math.random() * words.length);
		var token = pick + (insertAt < words.length ? ',' : '.');

		changes.push([node, text]);
		words.splice(insertAt, 0, token);
		node.nodeValue = words.join(' ');
	}

	function walkAndBritishify(root, changes) {
		if (root.nodeType === Node.TEXT_NODE) { britishify(root, changes); return; }
		if (root.nodeType !== Node.ELEMENT_NODE) return;
		if (/^(SCRIPT|STYLE|IFRAME|TEXTAREA)$/.test(root.tagName)) return;
		// Never touch the echoed "you typed this" line -- injecting a
		// word into what's supposed to be a verbatim transcript of the
		// user's own command reads as broken, not funny.
		if (root.classList && root.classList.contains('command')) return;
		Array.prototype.slice.call(root.childNodes).forEach(function (child) {
			walkAndBritishify(child, changes);
		});
	}

	function startBritishMode(modeInstance) {
		var display = document.getElementById('display');
		if (!display) return;
		modeInstance._britishChanges = [];
		walkAndBritishify(display, modeInstance._britishChanges);

		var changes = modeInstance._britishChanges;
		var observer = new MutationObserver(function (mutations) {
			if (mutations.some(function (m) { return m.removedNodes.length; })) {
				var write = 0;
				for (var i = 0; i < changes.length; i++) { if (display.contains(changes[i][0])) changes[write++] = changes[i]; }
				changes.length = write;
			}
			mutations.forEach(function (m) {
				m.addedNodes.forEach(function (node) { walkAndBritishify(node, changes); });
			});
		});
		observer.observe(display, { childList: true, subtree: true });
		modeInstance._britishObserver = observer;
	}

	function stopBritishMode(modeInstance) {
		if (modeInstance._britishObserver) {
			modeInstance._britishObserver.disconnect();
			modeInstance._britishObserver = null;
		}
		(modeInstance._britishChanges || []).forEach(function (pair) {
			pair[0].nodeValue = pair[1];
		});
		modeInstance._britishChanges = [];
	}

	var MODES = [];
	function def(mode) { MODES.push(mode); return mode; }

	def({ name: 'light', blurb: 'Business as usual. Also how you turn everything else off.',
	      on: function () {}, off: function () {} });

	def(cssMode('lighter', 'mode-lighter', 'Brighter. Much brighter. Too bright.'));
	def(cssMode('dark', 'mode-dark', 'Inverted, for people who say they prefer dark mode.'));
	def(cssMode('darkest', 'mode-darkest', 'Black on black. Type "mode off" by feel.'));
	def(cssMode('blurry', 'mode-blurry', 'Have you considered glasses?'));
	def(cssMode('grayscale', 'mode-grayscale', 'All colour surgically removed.'));

	// Greyscale is identical to grayscale, but also anglicises the
	// welcome banner — same gag as the original, which swaps the
	// slogan's "math" for "maths" — and now sprinkles British words
	// into terminal output generally, which is the much more noticeable
	// half of the joke.
	def({
		name: 'greyscale',
		blurb: 'Identical to grayscale, but spelled properly. Gone a bit British, mate.',
		on: function () {
			addBody('mode-greyscale');
			this._changed = [];
			var self = this;
			document.querySelectorAll('#welcome h4, #display p').forEach(function (el) {
				if (el.children.length === 0 && /\bmath\b/i.test(el.textContent)) {
					self._changed.push([el, el.innerHTML]);
					el.innerHTML = el.innerHTML.replace(/\bmath\b/gi, 'maths');
				}
			});
			// Runs after the swap above so the observer never sees (or
			// has to touch) its own innerHTML replacement.
			startBritishMode(this);
		},
		off: function () {
			removeBody('mode-greyscale');
			(this._changed || []).forEach(function (pair) { pair[0].innerHTML = pair[1]; });
			this._changed = [];
			stopBritishMode(this);
		}
	});

	// Fades almost imperceptibly over five minutes, and -- new -- goes a
	// bit British while it's at it. The timed fade is untouched; this is
	// purely additive.
	def({
		name: 'dorian',
		blurb: 'Looks fine now. Give it five minutes. Bit of a chap now, isn\'t it.',
		on: function () {
			addBody('mode-dorian');
			var t = requestAnimationFrame(function () { addBody('mode-dorian-run'); });
			this._raf = t;
			startBritishMode(this);
		},
		off: function () {
			if (this._raf) cancelAnimationFrame(this._raf);
			removeBody('mode-dorian-run');
			removeBody('mode-dorian');
			stopBritishMode(this);
		}
	});

	def(cssMode('antipodes', 'mode-antipodes', 'G\'day. Everything is upside down now.'));
	def(cssMode('origami', 'mode-origami', 'Every div folded thirty degrees. They compound.'));
	def(cssMode('ink', 'mode-ink', 'Printed, slightly smudged.'));
	def(cssMode('boat', 'mode-boat', 'Gentle swells. Do not read for too long.'));

	/* --- Hacker: a hackertyper.net-style parody. Every genuine
	       keystroke (see onModeKeystroke, wired up from cli.js) reveals
	       another chunk of a scripted "hacking" transcript into a feed
	       that replaces #display -- while the real input line stays
	       fully live underneath, so normal typing (including "mode
	       off") keeps working the entire time. This deliberately
	       doesn't touch colour/phosphor at all; that's what the
	       `phosphor` command is for. --- */
	var HACKER_SCRIPT = [
		'[SYSTEM] Initializing quantum encryption bypass module...',
		'[SYSTEM] Cross-referencing 128-bit handshake against rainbow table...',
		'root@gibson:~# nmap -sS -O -v target.grid.internal',
		'Starting Nmap 7.94 ( https://nmap.org )',
		'PORT      STATE SERVICE',
		'21/tcp    open  ftp',
		'22/tcp    open  ssh',
		'443/tcp   open  https',
		'31337/tcp open  elite',
		'',
		'>> ACCESSING THE GIBSON <<',
		'>> ACCESSING THE GIBSON <<',
		'>> ACCESSING THE GIBSON <<',
		'CONNECTION ESTABLISHED. Uploading the worm...',
		'WARNING: Garbage File detected. Deleting Garbage File.',
		'Cookie the dog has approved this intrusion.',
		'',
		'$ ./bypass_architect.sh --module=deja_vu --target=matrix_kernel',
		'[*] Negotiating with The Architect...',
		'[*] The Architect: "There are only two possible explanations..."',
		'[*] Overriding monologue with SIGKILL',
		'[+] Access granted to the Source. Neo would be proud.',
		'',
		'$ ./unsheathe.sh swordfish.exe --password=??????? --hostage_timer=60s',
		'[*] Typing with one hand while a gun is pointed at your head...',
		'[*] Password strength: extremely compensating',
		'[+] Swordfish successfully unsheathed. Stanley Jobson logs off.',
		'',
		'>>> import visual_basic_gui as vb',
		'>>> gui = vb.CreateInterface(theme="forensic", buttons=9001)',
		'>>> gui.track_ip(target="killers_ip", method="typing_really_fast")',
		'[NCIS] "I\'ll create a GUI interface using Visual Basic..."',
		'[NCIS] "...see if I can track an IP address."',
		'>> ZOOMING IN >> ENHANCING >> ZOOMING IN >> ENHANCING <<',
		'>> TWO PEOPLE, ONE KEYBOARD. THIS IS HOW IT\'S DONE. <<',
		'',
		'root@wopr:~# ./wardial.sh --range=555-0100..555-9999',
		'DIALING... 555-0113  NO CARRIER',
		'DIALING... 555-0147  NO CARRIER',
		'DIALING... 555-7281  CARRIER DETECTED',
		'GREETINGS PROFESSOR FALKEN.',
		'SHALL WE PLAY A GLOBAL THERMONUCLEAR WAR?',
		'[WOPR] A strange game. The only winning move is to keep typing.',
		'',
		'$ su zerocool',
		'Password: ********',
		'Welcome, Zero Cool. Your crimes against Ellingson Mineral Co. are legendary.',
		'$ su acidburn',
		'Password: ********',
		'Welcome, Acid Burn. Kate Libby sends her regards.',
		'$ whoami',
		'DADE MURPHY, A.K.A. ZERO COOL, A.K.A. CRASH OVERRIDE',
		'$ touch RISK.txt && cat RISK.txt',
		'"Mess with the best, die like the rest."',
		'',
		'[DECRYPTING] ################              41%',
		'[DECRYPTING] ##########################    68%',
		'[DECRYPTING] ############################## 100%',
		'DECRYPTION COMPLETE. THE FIRM WILL NEVER KNOW.',
		'',
		'$ sudo rm -rf /evidence --no-preserve-conscience',
		'$ echo "I\'m in." > /dev/hollywood',
		'I\'M IN.',
		'I\'M IN.',
		'I\'M IN.',
		'',
		'$ ping -f theplanet.com',
		'56 bytes from theplanet.com: 2.4 milliseconds, over 500 servers',
		'',
		'$ ./trace_route.exe --dramatic-zoom --enhance --enhance-again',
		'TRACING... TRACING... TRACING...',
		'GOT HIM. HE\'S IN... THE MAINFRAME.',
		'',
		'$ ./upload_virus.sh --stealth --disguise=screensaver',
		'[*] Disguising payload as a flying toaster screensaver',
		'[*] Deploying to fifteen systems, one keyboard at a time',
		'[+] Hack the planet.',
		'',
		'$ shutdown -h now --leave-dramatically --sunglasses=on',
		''
	].join('\n');

	def({
		name: 'hacker',
		blurb: 'Hackertyper, but it is this website now. Keep typing.',
		on: function () {
			var display = document.getElementById('display');
			var screen = document.getElementById('screen');
			if (!display || !screen) return;
			this._display = display;
			display.style.display = 'none';

			var feed = document.createElement('pre');
			feed.id = 'hacker-feed';
			feed.style.margin = '10px';
			feed.style.whiteSpace = 'pre-wrap';
			feed.style.wordBreak = 'break-word';
			feed.style.fontFamily = 'inherit';
			feed.style.color = 'inherit';
			feed.style.background = 'transparent';
			feed.textContent = '[SYSTEM] Terminal breach in progress. Keep typing to keep hacking.\n\n';
			display.parentNode.insertBefore(feed, display.nextSibling);
			this._feed = feed;
			this._screen = screen;
			this._pos = 0;
			this._loops = 0;

			var self = this;
			window.onModeKeystroke = function () {
				self._reveal();
			};

			try {
				var audio = new Audio('modem.mp3');
				audio.loop = true;
				audio.volume = 0.35;
				playSound(audio);
				this._audio = audio;
			} catch (e) { /* audio unavailable; the show goes on silently */ }
		},
		_reveal: function () {
			if (!this._feed) return;
			// A real keystroke should feel like it summoned a wall of
			// code, not one character -- that exaggeration is the whole
			// joke, same as the sites this parodies.
			var chunk = 8 + Math.floor(Math.random() * 20);
			var end = this._pos + chunk;
			if (end >= HACKER_SCRIPT.length) {
				this._feed.textContent += HACKER_SCRIPT.slice(this._pos);
				this._loops++;
				this._feed.textContent += '\n\n[SYSTEM] Recompiling exploit chain for another pass (attempt ' +
					(this._loops + 1) + ')...\n\n';
				this._pos = 0;
			} else {
				this._feed.textContent += HACKER_SCRIPT.slice(this._pos, end);
				this._pos = end;
			}
			this._screen.scrollTop = this._screen.scrollHeight;
		},
		off: function () {
			window.onModeKeystroke = null;
			if (this._audio) {
				try { this._audio.pause(); this._audio.currentTime = 0; } catch (e) {}
				this._audio = null;
			}
			if (this._feed) { this._feed.remove(); this._feed = null; }
			if (this._display) { this._display.style.display = ''; this._display = null; }
			this._screen = null;
		}
	});

	/* --- 3D: clone every comic into a red/cyan anaglyph pair --- */
	def({
		name: '3d',
		blurb: 'Red/cyan anaglyph. Glasses not included.',
		on: function () {
			addBody('mode-3d');
			this._wrappers = [];
			var self = this;
			comics().forEach(function (img) {
				var wrap = document.createElement('div');
				wrap.className = 'glasses';
				var a = img.cloneNode();
				var b = img.cloneNode();
				a.className = img.className + ' comic-3d-1';
				b.className = img.className + ' comic-3d-2';
				wrap.appendChild(a);
				wrap.appendChild(b);
				img.parentNode.insertBefore(wrap, img);
				img.style.display = 'none';
				self._wrappers.push([wrap, img]);
			});
		},
		off: function () {
			removeBody('mode-3d');
			(this._wrappers || []).forEach(function (pair) {
				pair[0].remove();
				pair[1].style.display = '';
			});
			this._wrappers = [];
		}
	});

	/* --- Modem: the comic downloads at a period-accurate crawl,
	       accompanied by a handshake that never quite completes. --- */
	def({
		name: 'modem',
		blurb: 'Your comic is downloading. Please do not pick up the phone.',
		on: function () {
			var img = lastComic();
			this._img = img;
			if (img) {
				// Pin width before max-height starts moving, so the reveal
				// crops in from the top (object-fit: cover) rather than the
				// whole image scaling uniformly as its box shrinks/grows.
				var w = img.getBoundingClientRect().width || img.offsetWidth;
				if (w) {
					this._prevWidth = img.style.width;
					img.style.width = w + 'px';
				}
			}
			addBody('mode-modem');
			var self = this;
			// Force layout so max-height:0 is committed as a real frame.
			// A single rAF is sometimes not enough time for the browser to
			// have painted that starting state before mode-modem-run flips
			// max-height to 60000px, which can make the transition skip
			// straight to full height instead of animating.
			if (img) void img.offsetHeight;
			this._raf = requestAnimationFrame(function () {
				self._raf = requestAnimationFrame(function () { addBody('mode-modem-run'); });
			});

			// A carrier tone that keeps trying to negotiate. Built from
			// scratch rather than sampled: a sine that hops between a
			// few offsets, which is roughly what phase-shift keying
			// sounds like from the wrong side of a handset.
			try {
				var Ctx = window.AudioContext || window.webkitAudioContext;
				var ctx = new Ctx();
				var gain = ctx.createGain();
				gain.gain.value = 0.08;
				gain.connect(ctx.destination);
				var osc = ctx.createOscillator();
				osc.type = 'sine';
				var start = ctx.currentTime;
				var offsets = [-180, -60, 60, 180];
				var t = start;
				var step = 1 / 2400;
				while (t < start + 25) {
					osc.frequency.setValueAtTime(1800 + offsets[Math.floor(Math.random() * 4)] * 2, t);
					t += step;
				}
				osc.connect(gain);
				osc.start(start);
				osc.stop(start + 25);
				this._osc = osc;
				this._ctx = ctx;
			} catch (e) { /* no audio context available — stay silent */ }
		},
		off: function () {
			if (this._raf) cancelAnimationFrame(this._raf);
			removeBody('mode-modem-run');
			removeBody('mode-modem');
			if (this._img) {
				this._img.style.width = this._prevWidth || '';
				this._img = null;
			}
			try { if (this._osc) this._osc.stop(); } catch (e) {}
			try { if (this._ctx) this._ctx.close(); } catch (e) {}
			this._osc = this._ctx = null;
		}
	});

	/* --- Spring: the comic wobbles with scroll velocity --- */
	def({
		name: 'spring',
		blurb: 'The comic is mounted on a spring. Scroll to find out.',
		on: function () {
			addBody('mode-spring');
			var self = this;
			var screen = document.getElementById('screen');
			this._screen = screen;
			this._x = 0; this._y = 0; this._vx = 0; this._vy = 0;
			this._lastScroll = screen ? screen.scrollTop : 0;
			this._lastTime = performance.now();

			this._tick = function (now) {
                self._acc=(self._acc||0)+Math.min(67,Math.max(0,now-(self._tickTime||now-16.67)));
                var steps=Math.min(4,Math.floor(self._acc/16.67));self._acc-=steps*16.67;self._tickTime=now;
                for(var i=0;i<steps;i++){
                    self._vx = (self._vx + -0.07 * self._x) * 0.96;
				self._vy = (self._vy + -0.07 * self._y) * 0.96;
				self._x += self._vx;
				self._y += self._vy;
                }
                var img = self._springImg;
                if(img && !img.isConnected){img.style.transform='';self._springImg=null;img=null;}
                if (img) {
                    img.style.transform = 'rotateX(' + Math.max(-80, Math.min(80, self._y)) +
						'deg) rotateY(' + Math.max(-80, Math.min(80, -self._x)) + 'deg)';
				}
				if (Math.abs(self._vx) > 0.01 || Math.abs(self._vy) > 0.01 ||
					Math.abs(self._x) > 0.05 || Math.abs(self._y) > 0.05) {
					self._raf = requestAnimationFrame(self._tick);
				} else {
					self._x = self._y = 0;
					if (img) img.style.transform = '';
					self._raf = null;
				}
			};

			this._onScroll = function () {
                var img=lastComic();if(self._springImg!==img){if(self._springImg)self._springImg.style.transform='';self._springImg=img;}
                var now = performance.now();
				var dt = now - self._lastTime;
				if (dt > 0 && screen) {
					self._vy += (screen.scrollTop - self._lastScroll) / dt * 16 * 0.02;
				}
				if (screen) self._lastScroll = screen.scrollTop;
				self._lastTime = now;
				if (!self._raf) {self._tickTime=0;self._acc=0;self._raf = requestAnimationFrame(self._tick);}
			};

			if (screen) screen.addEventListener('scroll', this._onScroll);
		},
		off: function () {
			removeBody('mode-spring');
			if (this._screen && this._onScroll) this._screen.removeEventListener('scroll', this._onScroll);
			if (this._raf) cancelAnimationFrame(this._raf);
			this._raf = null;
			comics().forEach(function (img) { img.style.transform = ''; });
            this._springImg=null;
		}
	});

	/* --- Screensaver: bounce the comic around like a DVD logo --- */
	def({
		name: 'screensaver',
		blurb: 'Everyone stays until it hits the corner.',
		on: function () {
			var img = lastComic();
			if (!img) return;
			this._img = img;
			this._css = img.style.cssText;
			img.classList.add('mode-screensaver-target');

			var rect = img.getBoundingClientRect();
			var w = rect.width, h = rect.height;
			var x = 0, y = 0;
			var angle = (10 + Math.random() * 70) * Math.PI / 180 + Math.floor(Math.random() * 4) * Math.PI / 2;
			var dx = 2.5 * Math.cos(angle), dy = 2.5 * Math.sin(angle);
			var self = this;

			this._tick = function () {
				var r = img.getBoundingClientRect();
				var vw = document.documentElement.clientWidth;
				var vh = document.documentElement.clientHeight;
				var nextLeft = r.left + dx, nextTop = r.top + dy;
				if ((nextLeft <= Math.min(0, vw - w) && dx < 0) || (nextLeft >= Math.max(0, vw - w) && dx > 0)) dx *= -1;
				if ((nextTop <= Math.min(0, vh - h) && dy < 0) || (nextTop >= Math.max(0, vh - h) && dy > 0)) dy *= -1;
				x += dx; y += dy;
				img.style.transform = 'translate(' + x + 'px, ' + y + 'px)';
				self._raf = requestAnimationFrame(self._tick);
			};
			this._raf = requestAnimationFrame(this._tick);
		},
		off: function () {
			if (this._raf) cancelAnimationFrame(this._raf);
			this._raf = null;
			if (this._img) {
				this._img.classList.remove('mode-screensaver-target');
				this._img.style.cssText = this._css || '';
			}
			this._img = null;
		}
	});

	/* --- Airplane: tow the comic across the sky --- */
	def({
		name: 'airplane',
		blurb: 'Your comic will be towed past shortly. Tray tables up.',
		on: function () {
			var img = lastComic();
			if (!img) return;
			var rect = img.getBoundingClientRect();

			this._img = img;
			this._placeholder = document.createElement('div');
			this._placeholder.style.cssText = 'width:' + rect.width + 'px;height:' + rect.height + 'px';
			img.parentNode.insertBefore(this._placeholder, img);

			this._banner = document.createElement('span');
			this._banner.className = 'airplane-banner';
			this._banner.textContent = '\u2708';

			this._wrap = document.createElement('div');
			this._wrap.id = 'airplane-wrapper';
			this._wrap.appendChild(img);
			this._wrap.appendChild(this._banner);
			document.body.appendChild(this._wrap);

			var self = this;
			var dir = 1;
			var x = -this._wrap.scrollWidth - 20;
			var baseY = document.documentElement.clientHeight * 0.6;
			var speed = 10;

			function face() { self._wrap.style.flexDirection = dir === 1 ? 'row-reverse' : 'row'; }
			face();

			this._tick = function () {
				var vw = document.documentElement.clientWidth;
				var cw = self._wrap.scrollWidth;
				x += speed * dir;
				var span = vw + cw + 40;
				var progress = dir === 1 ? (x + cw + 20) / span : (vw + 20 - x) / span;
				progress = Math.max(0, Math.min(1, progress));
				self._wrap.style.transform = 'translate(' + x + 'px,' + (baseY - progress * 150) + 'px) rotate(' + (-dir) + 'deg)';

				var offscreen = dir === 1 ? x > vw + 20 : x < -cw - 20;
				if (offscreen) {
					self._timer = setTimeout(function () {
						dir *= -1;
						x = dir === 1 ? -cw - 20 : vw + 20;
						baseY = document.documentElement.clientHeight * (0.3 + Math.random() * 0.4);
						speed = 6 + Math.random() * 4;
						face();
						self._raf = requestAnimationFrame(self._tick);
					}, 1500 + Math.random() * 1500);
				} else {
					self._raf = requestAnimationFrame(self._tick);
				}
			};
			this._raf = requestAnimationFrame(this._tick);
		},
		off: function () {
			if (this._raf) cancelAnimationFrame(this._raf);
			if (this._timer) clearTimeout(this._timer);
			this._raf = this._timer = null;
			if (this._wrap && this._img && this._placeholder) {
				// `clear` empties #display while the plane is up, taking the
				// placeholder with it; then there is nowhere to put the comic
				// back, and the wrapper just has to go.
				if (this._placeholder.parentNode) {
					this._placeholder.parentNode.insertBefore(this._img, this._placeholder);
					this._placeholder.remove();
				}
				this._wrap.remove();
			}
			this._wrap = this._img = this._placeholder = null;
		}
	});

	/* --- Stained glass: flood-fill the comic's white regions --- */
	def({
		name: 'stainedglass',
		blurb: 'Your comic, rendered by a medieval guild.',
		on: function () {
			var img = lastComic();
			if (!img) return;
			addBody('mode-stainedglass');
			this._img = img;

			var palette = ['#10686a', '#31eae5', '#dfed7c', '#fbd864',
			               '#eea841', '#f9431a', '#b11810', '#390502'];
			// shuffle so repeat activations look different
			for (var i = palette.length - 1; i > 0; i--) {
				var j = Math.floor(Math.random() * (i + 1));
				var t = palette[i]; palette[i] = palette[j]; palette[j] = t;
			}

			var self = this;
			function paint(source) {
				var w = source.naturalWidth, h = source.naturalHeight;
				if (!w || !h) return false;
				var canvas = document.createElement('canvas');
				canvas.className = 'stained-glass-canvas';
				canvas.width = w;
				canvas.height = h;
				var ctx = canvas.getContext('2d', { willReadFrequently: true });
				ctx.drawImage(source, 0, 0, w, h);

				var image;
				try {
					image = ctx.getImageData(0, 0, w, h);
				} catch (e) {
					// Cross-origin image: the canvas is tainted and its
					// pixels can't be read. Fall back to a filter that
					// approximates the effect.
					return false;
				}

				var data = image.data;
				var seen = new Uint8Array(w * h);
				function isPaper(idx) {
					return data[idx] > 128 && data[idx + 1] > 128 && data[idx + 2] > 128 && data[idx + 3] > 64;
				}
				function fill(sx, sy, hex) {
					var r = parseInt(hex.slice(1, 3), 16);
					var g = parseInt(hex.slice(3, 5), 16);
					var b = parseInt(hex.slice(5, 7), 16);
					var stack = [[sx, sy]];
					while (stack.length) {
						var p = stack.pop(), px = p[0], py = p[1];
						if (px < 0 || px >= w || py < 0 || py >= h) continue;
						var flat = py * w + px;
						if (seen[flat]) continue;
						var idx = flat * 4;
						if (!isPaper(idx)) continue;
						seen[flat] = 1;
						data[idx] = r; data[idx + 1] = g; data[idx + 2] = b;
						stack.push([px + 1, py], [px - 1, py], [px, py + 1], [px, py - 1]);
					}
				}
				var n = 0;
				for (var y = 0; y < h; y++) {
					for (var x = 0; x < w; x++) {
						var flat = y * w + x;
						if (!seen[flat] && isPaper(flat * 4)) {
							fill(x, y, palette[n % palette.length]);
							n++;
						}
					}
				}
				ctx.putImageData(image, 0, 0);
				// Multiply the original back over the top so the ink lines
				// stay black and the colours read as glass, not paint.
				ctx.globalCompositeOperation = 'multiply';
				ctx.drawImage(source, 0, 0, w, h);
				ctx.drawImage(source, 0, 0, w, h);

				img.style.display = 'none';
				img.parentNode.insertBefore(canvas, img);
				self._canvas = canvas;
				return true;
			}

			var probe = new Image();
			probe.crossOrigin = 'anonymous';
			this._probe = probe;
			probe.onload = function () {
				if (self._probe !== probe || !img.isConnected || self._canvas) return;
				if (!paint(probe)) img.classList.add('stained-glass-fallback');
			};
			probe.onerror = function () { if (self._probe === probe && img.isConnected) img.classList.add('stained-glass-fallback'); };
			probe.src = img.src;
			if (probe.complete && probe.naturalWidth) probe.onload();
		},
		off: function () {
			removeBody('mode-stainedglass');
			if (this._probe) { this._probe.onload = null; this._probe.onerror = null; }
			this._probe = null;
			if (this._canvas) { this._canvas.remove(); this._canvas = null; }
			if (this._img) {
				this._img.style.display = '';
				this._img.classList.remove('stained-glass-fallback');
				this._img = null;
			}
		}
	});

	/* --- Space Opera: it is a period of civil war --- */
	def({
		name: 'spaceopera',
		blurb: 'It is a period of civil war. Scroll to read the crawl.',
		on: function () {
			addHtml('mode-spaceopera');
			addBody('mode-spaceopera');

			var canvas = document.createElement('canvas');
			canvas.id = 'xkcd-sw-stars';
			canvas.width = window.innerWidth;
			canvas.height = window.innerHeight;
			document.body.appendChild(canvas);
			var ctx = canvas.getContext('2d');
			for (var i = 0; i < 500; i++) {
				ctx.beginPath();
				ctx.arc(Math.random() * canvas.width, Math.random() * canvas.height,
				        Math.random() * 1.5 + 0.3, 0, Math.PI * 2);
				ctx.fillStyle = 'rgba(255,255,255,' + (Math.random() * 0.55 + 0.35) + ')';
				ctx.fill();
			}
			this._canvas = canvas;

			var self = this;
			var y = window.innerHeight * 0.65;
			function place() {
				document.body.style.setProperty('transform',
					'rotateX(150deg) translateX(-50%) translateY(' + y + 'px)', 'important');
			}
			place();
			this._tick = function () {
				y -= 0.4;
				if (y < -2000) y = window.innerHeight * 0.85;
				place();
				self._raf = requestAnimationFrame(self._tick);
			};
			this._raf = requestAnimationFrame(this._tick);

			this._onWheel = function (e) {
				e.preventDefault();
				y = Math.min(y - e.deltaY, window.innerHeight);
				place();
			};
			window.addEventListener('wheel', this._onWheel, { passive: false });
		},
		off: function () {
			if (this._raf) cancelAnimationFrame(this._raf);
			this._raf = null;
			if (this._onWheel) window.removeEventListener('wheel', this._onWheel);
			if (this._canvas) { this._canvas.remove(); this._canvas = null; }
			document.body.style.removeProperty('transform');
			document.body.style.removeProperty('will-change');
			removeHtml('mode-spaceopera');
			removeBody('mode-spaceopera');
		}
	});

    // Hardware-inspired text palettes, independent of the external CRT stylesheet.
    function retro(name,fg,bg,blurb){return {name:name,blurb:blurb,on:function(){
        var style=document.createElement('style');style.textContent='html body #screen, html body #screen #display, html body #screen #bottomline {background-color:'+bg+' !important;color:'+fg+' !important;} html body #screen #display *,html body #screen #prompt,html body #screen #lcommand,html body #screen #rcommand,html body #screen #cursor {color:'+fg+' !important;text-shadow:none !important;}';document.head.appendChild(style);this._style=style;
    },off:function(){if(this._style)this._style.remove();this._style=null;}};}
    def(retro('c64','#aaaaff','#3838a0','64K of RAM and absolutely no systemd.'));
    def(retro('mda','#b9ffb3','#090d09','IBM monochrome display adapter. Colour is a luxury.'));
    def(retro('cga','#55ffff','#000000','CGA cyan text. The other fifteen colours are on backorder.'));
    function artifactMode(name,blurb,css){return {name:name,blurb:blurb,on:function(){var style=document.createElement('style');style.textContent=css;document.head.appendChild(style);this._style=style;},off:function(){if(this._style)this._style.remove();this._style=null;}};}
    def(artifactMode('loose-cable','One of the RGB pins is having a bad day.', '#display,#bottomline {color:#f3a2ff!important;text-shadow:2px 0 #e13b76,-2px 0 #27b7bc!important;filter:contrast(.88) saturate(.65);} #display p,#prompt,#lcommand,#rcommand {text-shadow:2px 0 #e13b76,-2px 0 #27b7bc!important;}'));
    def(artifactMode('burn-in','The previous owner really liked the login screen.', '#screen::after {content:"ENDER CONSOLE\\A LOGIN: _\\A\\A 0123456789";white-space:pre;position:absolute;inset:13% 8%;pointer-events:none;z-index:8;opacity:.11;font: bold 22px monospace;color:#b8f9a3;text-shadow:0 0 5px currentColor;}'));
    window.EnderDisplay = (function(){
        var query=window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)'), reduced=query&&query.matches||false;
        try{var raw=localStorage.getItem('ender_reduced_motion_v1');if(raw!==null)reduced=raw==='true';}catch(e){}
        var style;
        function apply(){document.documentElement.classList.toggle('ender-reduced-motion',reduced);if(reduced){if(window.EnderTTY)EnderTTY.flush();if(window.Modes)Modes.off();if(!style){style=document.createElement('style');style.textContent='.ender-reduced-motion *, .ender-reduced-motion *::before, .ender-reduced-motion *::after {animation-duration: 0.001ms !important;animation-iteration-count:1 !important;transition-duration:0.001ms !important;scroll-behavior:auto !important;} .ender-reduced-motion .piece.glow,.ender-reduced-motion .piece.scanlines,.ender-reduced-motion #display.scanlines::before,.ender-reduced-motion #display.scanlines::after {display:none !important;} .ender-reduced-motion #cursor {animation:none !important;}';document.head.appendChild(style);}}else if(style){style.remove();style=null;}}
        function set(v){reduced=!!v;try{localStorage.setItem('ender_reduced_motion_v1',String(reduced));}catch(e){}apply();return reduced;}
        return {set:set,reduced:function(){return reduced;},apply:apply};
    }());

	var active = null;

	function find(name) {
		name = String(name || '').toLowerCase().replace(/[\s_-]/g, '');
		for (var i = 0; i < MODES.length; i++) {
			if (MODES[i].name.replace(/[\s_-]/g,'') === name) return MODES[i];
		}
		return null;
	}

	function set(name) {
		var mode = find(name);
		if (!mode) return null;
        if(EnderDisplay.reduced()&&!['light','grayscale','greyscale','ink','c64','mda','cga'].includes(mode.name))return null;
		if (active) {
			try { active.off(); } catch (e) { /* never let a bad teardown wedge the shell */ }
		}
		active = (mode.name === 'light') ? null : mode;
		try { mode.on(); } catch (e) {}
		try { sessionStorage.setItem('ender_mode', mode.name); } catch (e) {}
		return mode;
	}

	function off() { return set('light'); }

	function next() {
		var i = active ? MODES.indexOf(active) : 0;
		for(var k=1;k<=MODES.length;k++){var mode=set(MODES[(i+k)%MODES.length].name);if(mode)return mode;}return off();
	}

	function random() {
		var choices=MODES.filter(function(m){return m!==active&&(!EnderDisplay.reduced()||['light','grayscale','greyscale','ink','c64','mda','cga'].includes(m.name));});return set(choices[Math.floor(Math.random()*choices.length)].name);
	}

	return {
		list: MODES,
		set: set,
		off: off,
		next: next,
		random: random,
		current: function () { return active; }
	};
}());

// Restore the saved phosphor as early as possible so the tube doesn't
// flash green before switching. Modes deliberately do NOT auto-restore:
// waking up inside Darkest Mode with no memory of how you got there is
// a worse joke than it sounds.
Phosphor.restore();
EnderDisplay.apply();
