/*
 * geo.js — keyless geolocation + weather for the Ender console
 *
 * Replaces: geoip.js, the MaxMind <script> tag in index.html, getUserIP()/ipify,
 *           initGeoIP() in xkcd_cli.js, and both RapidAPI/WeatherAPI blocks.
 *
 * Design notes:
 *   - ONE request gets IP + city + region + country + lat/lon. No second ipify call.
 *   - No API keys. Any key shipped in client-side JS is public by definition.
 *   - Promise-based. Nothing is read out of a global that a callback might not
 *     have filled in yet (that race is what broke `whereami`).
 *   - Results cached in sessionStorage, so `whereami` and `weather` cost one
 *     network round trip per tab, not one per invocation.
 *   - Nothing fires at page load. First use pays the cost; call Geo.prefetch()
 *     from your 'cli-load' handler if you'd rather warm it early.
 */

window.Geo = (function () {
	'use strict';

	var LOC_CACHE = 'ender_geo_loc_v1';
	var locPromise = null;

	/* ---------- tiny fetch helper with a timeout ---------- */

	function getJSON(url, ms) {
		var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
		var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, ms || 6000) : null;
		var opts = ctrl ? { signal: ctrl.signal } : {};

		return fetch(url, opts).then(function (res) {
			if (timer) clearTimeout(timer);
			if (!res.ok) throw new Error('HTTP ' + res.status + ' from ' + url);
			return res.json();
		}, function (err) {
			if (timer) clearTimeout(timer);
			throw err;
		});
	}

	/* ---------- location providers, tried in order ----------
	 * All three are keyless, HTTPS, and send Access-Control-Allow-Origin.
	 * Each parser normalises to the same shape, so callers never care which
	 * one answered. Free tiers are ~1k/day; check current terms before you
	 * lean on any of them at volume.
	 */

	var PROVIDERS = [
		{
			name: 'ipwho.is',
			url: 'https://ipwho.is/',
			parse: function (d) {
				if (d.success === false) return null;
				return {
					ip: d.ip,
					city: d.city,
					region: d.region,
					regionCode: d.region_code,
					country: d.country,
					countryCode: d.country_code,
					postal: d.postal,
					lat: d.latitude,
					lon: d.longitude,
					tz: d.timezone && d.timezone.id,
					isp: d.connection && d.connection.isp
				};
			}
		},
		{
			name: 'ipapi.co',
			url: 'https://ipapi.co/json/',
			parse: function (d) {
				if (d.error) return null;
				return {
					ip: d.ip,
					city: d.city,
					region: d.region,
					regionCode: d.region_code,
					country: d.country_name,
					countryCode: d.country_code,
					postal: d.postal,
					lat: d.latitude,
					lon: d.longitude,
					tz: d.timezone,
					isp: d.org
				};
			}
		},
		{
			name: 'freeipapi.com',
			url: 'https://freeipapi.com/api/json',
			parse: function (d) {
				if (!d.ipAddress) return null;
				return {
					ip: d.ipAddress,
					city: d.cityName,
					region: d.regionName,
					regionCode: null,
					country: d.countryName,
					countryCode: d.countryCode,
					postal: d.zipCode,
					lat: d.latitude,
					lon: d.longitude,
					tz: d.timeZone,
					isp: null
				};
			}
		}
	];

	function tryProviders(i) {
		if (i >= PROVIDERS.length) {
			return Promise.reject(new Error('all geolocation providers failed'));
		}
		var p = PROVIDERS[i];
		return getJSON(p.url).then(function (data) {
			var loc = p.parse(data);
			if (!loc || loc.lat == null) throw new Error(p.name + ' returned no usable data');
			loc.source = p.name;
			return loc;
		}).catch(function () {
			return tryProviders(i + 1);
		});
	}

	function locate() {
		if (locPromise) return locPromise;

		try {
			var cached = sessionStorage.getItem(LOC_CACHE);
			if (cached) {
				locPromise = Promise.resolve(JSON.parse(cached));
				return locPromise;
			}
		} catch (e) { /* private browsing, storage disabled — fall through */ }

		locPromise = tryProviders(0).then(function (loc) {
			try { sessionStorage.setItem(LOC_CACHE, JSON.stringify(loc)); } catch (e) {}
			return loc;
		}).catch(function (err) {
			locPromise = null; // let the next call retry
			throw err;
		});

		return locPromise;
	}

	/* ---------- geocoding for `weather <place>` ---------- */

	function geocode(query) {
		query = String(query).trim();

		// US ZIP: zippopotam.us is keyless and exact.
		if (/^\d{5}$/.test(query)) {
			return getJSON('https://api.zippopotam.us/us/' + query).then(function (d) {
				var place = d.places && d.places[0];
				if (!place) throw new Error('no such ZIP');
				return {
					city: place['place name'],
					region: place['state abbreviation'],
					country: d.country,
					lat: parseFloat(place.latitude),
					lon: parseFloat(place.longitude)
				};
			});
		}

		// Anything else: Open-Meteo's geocoder. Same family as the weather API,
		// so no extra vendor and no key.
		var url = 'https://geocoding-api.open-meteo.com/v1/search'
			+ '?name=' + encodeURIComponent(query) + '&count=1&language=en&format=json';

		return getJSON(url).then(function (d) {
			var r = d.results && d.results[0];
			if (!r) throw new Error('no such place');
			return {
				city: r.name,
				region: r.admin1 || '',
				country: r.country || r.country_code,
				lat: r.latitude,
				lon: r.longitude
			};
		});
	}

	/* ---------- weather ---------- */

	// WMO 4677 interpretation codes. Open-Meteo returns a number, not prose.
	var WMO = {
		0: 'Clear', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast',
		45: 'Fog', 48: 'Depositing rime fog',
		51: 'Light drizzle', 53: 'Moderate drizzle', 55: 'Dense drizzle',
		56: 'Light freezing drizzle', 57: 'Dense freezing drizzle',
		61: 'Slight rain', 63: 'Moderate rain', 65: 'Heavy rain',
		66: 'Light freezing rain', 67: 'Heavy freezing rain',
		71: 'Slight snow', 73: 'Moderate snow', 75: 'Heavy snow', 77: 'Snow grains',
		80: 'Slight rain showers', 81: 'Moderate rain showers', 82: 'Violent rain showers',
		85: 'Slight snow showers', 86: 'Heavy snow showers',
		95: 'Thunderstorm', 96: 'Thunderstorm with slight hail', 99: 'Thunderstorm with heavy hail'
	};

	var COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
	               'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];

	function bearing(deg) {
		if (deg == null) return '--';
		return COMPASS[Math.round(deg / 22.5) % 16];
	}

	// visibility and uv_index are hourly series, not `current` fields.
	// Line them up against the timestamp the API reports for `current`.
	function atCurrentHour(data, key) {
		if (!data.hourly || !data.hourly[key] || !data.current) return null;
		var stamp = data.current.time.slice(0, 13); // "2026-08-02T14"
		var idx = data.hourly.time.findIndex(function (t) { return t.slice(0, 13) === stamp; });
		return idx === -1 ? null : data.hourly[key][idx];
	}

	/**
	 * weather(place, metric) -> Promise<report>
	 *   place  — a ZIP, a city name, or null/undefined for "wherever I am"
	 *   metric — true for C/kph/km, false for F/mph/miles
	 */
	function weather(place, metric) {
		var where = place ? geocode(place) : locate();

		return where.then(function (loc) {
			var url = 'https://api.open-meteo.com/v1/forecast'
				+ '?latitude=' + loc.lat
				+ '&longitude=' + loc.lon
				+ '&current=temperature_2m,apparent_temperature,relative_humidity_2m,'
				+ 'weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m,is_day'
				+ '&hourly=visibility,uv_index'
				+ '&forecast_days=1'
				+ '&timezone=auto'
				+ '&temperature_unit=' + (metric ? 'celsius' : 'fahrenheit')
				+ '&wind_speed_unit=' + (metric ? 'kmh' : 'mph')
				+ '&precipitation_unit=' + (metric ? 'mm' : 'inch');

			return getJSON(url).then(function (d) {
				var c = d.current;
				var visMetres = atCurrentHour(d, 'visibility');
				var vis = visMetres == null ? null
					: (metric ? visMetres / 1000 : visMetres / 1609.344);

				return {
					place: [loc.city, loc.region].filter(Boolean).join(', '),
					metric: !!metric,
					temp: c.temperature_2m,
					feels: c.apparent_temperature,
					condition: WMO[c.weather_code] || 'Unknown (WMO ' + c.weather_code + ')',
					wind: c.wind_speed_10m,
					windDir: bearing(c.wind_direction_10m),
					gust: c.wind_gusts_10m,
					humidity: c.relative_humidity_2m,
					visibility: vis == null ? null : Math.round(vis * 10) / 10,
					uv: atCurrentHour(d, 'uv_index'),
					isDay: c.is_day === 1,
					tempUnit: metric ? 'C' : 'F',
					windUnit: metric ? 'KPH' : 'MPH',
					visUnit: metric ? 'km' : 'miles'
				};
			});
		});
	}

	return {
		locate: locate,
		geocode: geocode,
		weather: weather,
		prefetch: function () { locate().catch(function () {}); },
		clearCache: function () {
			locPromise = null;
			try { sessionStorage.removeItem(LOC_CACHE); } catch (e) {}
		}
	};
}());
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
				audio.play().catch(function () {});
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

			this._tick = function () {
				self._vx = (self._vx + -0.07 * self._x) * 0.96;
				self._vy = (self._vy + -0.07 * self._y) * 0.96;
				self._x += self._vx;
				self._y += self._vy;
				var img = lastComic();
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
				var now = performance.now();
				var dt = now - self._lastTime;
				if (dt > 0 && screen) {
					self._vy += (screen.scrollTop - self._lastScroll) / dt * 16 * 0.02;
				}
				if (screen) self._lastScroll = screen.scrollTop;
				self._lastTime = now;
				if (!self._raf) self._raf = requestAnimationFrame(self._tick);
			};

			if (screen) screen.addEventListener('scroll', this._onScroll);
		},
		off: function () {
			removeBody('mode-spring');
			if (this._screen && this._onScroll) this._screen.removeEventListener('scroll', this._onScroll);
			if (this._raf) cancelAnimationFrame(this._raf);
			this._raf = null;
			comics().forEach(function (img) { img.style.transform = ''; });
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
				this._placeholder.parentNode.insertBefore(this._img, this._placeholder);
				this._placeholder.remove();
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
				if (self._probe !== probe) return;
				if (!paint(probe)) img.classList.add('stained-glass-fallback');
			};
			probe.onerror = function () { img.classList.add('stained-glass-fallback'); };
			probe.src = img.src;
			if (probe.complete && probe.naturalWidth) {
				if (!paint(probe)) img.classList.add('stained-glass-fallback');
			}
		},
		off: function () {
			removeBody('mode-stainedglass');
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

	var active = null;

	function find(name) {
		name = String(name || '').toLowerCase().replace(/[\s_-]/g, '');
		for (var i = 0; i < MODES.length; i++) {
			if (MODES[i].name === name) return MODES[i];
		}
		return null;
	}

	function set(name) {
		var mode = find(name);
		if (!mode) return null;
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
		return set(MODES[(i + 1) % MODES.length].name);
	}

	function random() {
		var pick;
		do { pick = MODES[Math.floor(Math.random() * MODES.length)]; }
		while (MODES.length > 1 && pick === active);
		return set(pick.name);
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

	function preloadAll() {
		manifest.forEach(function (src) {
			try { master(src).load(); } catch (e) { /* ignore — worst case, no preload win for this file */ }
		});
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

function button() {
	buttonSound.play();
}
function click() {
	clickSound.play();
}

function typeSound() {
	let i = Math.floor(Math.random() * keys.length);
	let snd = keys[i];
	if (!snd.paused) {
		// This pooled clone is still playing from a moment ago — grab a
		// disposable clone (cheap, thanks to the cache above) instead of
		// yanking it back to the start.
		snd = snd.cloneNode(true);
	}
	snd.currentTime = 0;
	snd.play();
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

	function show(el) { if (el) el.style.display = ''; }
	function hide(el) { if (el) el.style.display = 'none'; }
	function toggle(el, state) { if (el) { if (state) show(el); else hide(el); } }

	// jQuery's fadeIn/fadeOut default to 400ms opacity animations, with
	// fadeOut ending at display:none. Reproduced with a CSS transition;
	// the double rAF guarantees the browser paints the starting opacity
	// as its own frame, otherwise the transition is skipped entirely.
	function fadeIn(el, ms) {
		if (!el) return;
		ms = ms || 400;
		el.style.display = '';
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
		if (!ms || ms <= 0 || delta === 0) { el.scrollTop = target; return; }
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
function tokenizeShellLine(line) {
	var tokens = [];
	var current = '';
	var inQuotes = false;
	for (var i = 0; i < line.length; i++) {
		var c = line.charAt(i);
		if (c === '\\' && i + 1 < line.length) {
			current += line.charAt(i + 1);
			i++;
			continue;
		}
		if (c === '"') {
			inQuotes = !inQuotes;
			continue;
		}
		if (!inQuotes && c === ' ') {
			if (current.length) { tokens.push(current); current = ''; }
			continue;
		}
		current += c;
	}
	if (current.length) tokens.push(current);
	return tokens;
}

// Quote- and escape-aware split on unquoted '|' characters into pipeline
// stages. An escaped '|' (`\|`) is treated as literal, not a separator.
function splitPipeline(line) {
	var stages = [];
	var current = '';
	var inQuotes = false;
	for (var i = 0; i < line.length; i++) {
		var c = line.charAt(i);
		if (c === '\\' && i + 1 < line.length) {
			current += c + line.charAt(i + 1);
			i++;
			continue;
		}
		if (c === '"') inQuotes = !inQuotes;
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
// { text, connector } segments on top-level ';' and '&&'. `connector` is
// the operator immediately preceding this segment (null for the first).
// Runs *before* pipe-splitting, matching real shell precedence — a
// pipeline binds tighter than chaining, so `a | b && c` is "(a|b) && c",
// not "a | (b && c)".
function splitCommandChain(line) {
	var segments = [];
	var current = '';
	var connector = null;
	var inQuotes = false;
	for (var i = 0; i < line.length; i++) {
		var c = line.charAt(i);
		if (c === '\\' && i + 1 < line.length) {
			current += c + line.charAt(i + 1);
			i++;
			continue;
		}
		if (c === '"') { inQuotes = !inQuotes; current += c; continue; }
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
		current += c;
	}
	segments.push({ text: current, connector: connector });
	return segments
		.map(function (s) { return { text: s.text.trim(), connector: s.connector }; })
		.filter(function (s) { return s.text.length > 0; });
}

// Detects a trailing redirect clause on a pipeline's final stage: `> file`,
// `>> file`, explicit `1> file` (same as bare `>`), `2> file` / `2>> file`
// (stderr), or `2>&1` (merge stderr into stdout). Returns
// { stage: stageTextWithoutRedirect, redirect: {fd, file, append, mergeToFd}|null }.
function extractRedirect(stage) {
	var m = stage.match(/^(.*?)\s*(\d?)(>{1,2})\s*(&\d+|\S+)\s*$/);
	if (!m) return { stage: stage, redirect: null };
	var target = m[4];
	var mergeFd = /^&\d+$/.test(target) ? target.slice(1) : null;
	return {
		stage: m[1].trim(),
		redirect: {
			fd: m[2] || '1',
			append: m[3] === '>>',
			file: mergeFd ? null : target,
			mergeToFd: mergeFd
		}
	};
}

// Best-effort plain-text rendering of anything terminal.print() accepts —
// a string (including our own HTML strings, e.g. ls's grid output), a
// jQuery-wrapped element, or a zero-arg function returning either.
function renderToPlainText(item) {
	if (typeof item === 'function') {
		try { item = item(); } catch (e) { return ''; }
	}
	var html;
	if (item && item.jquery) {
		html = item.prop('outerHTML') || item.text() || '';
	} else if (item === undefined || item === null) {
		html = '';
	} else {
		html = String(item);
	}
	html = html.replace(/<\/(div|p|li|tr)>/gi, '\n')
	           .replace(/<br\s*\/?>/gi, '\n')
	           .replace(/<[^>]+>/g, '');
	html = html.replace(/&nbsp;/g, ' ')
	           .replace(/&amp;/g, '&')
	           .replace(/&lt;/g, '<')
	           .replace(/&gt;/g, '>')
	           .replace(/&quot;/g, '"');
	return html;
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
	var realSetWorking = terminal.setWorking;
	function capture(into) {
		return function (item) {
			var text = renderToPlainText(item);
			if (text.length) {
				text.split('\n').forEach(function (line) {
					if (line.length) into.push(line);
				});
			}
		};
	}
	terminal.print = capture(stdout);
	terminal.printError = capture(stderr);
	terminal.setWorking = function () {};
	TerminalShell._capturing = true;
	try {
		runStage();
	} finally {
		terminal.print = realPrint;
		terminal.printError = realPrintError;
		terminal.setWorking = realSetWorking;
		TerminalShell._capturing = false;
	}
	return { stdout: stdout, stderr: stderr };
}

// Renders a captured stream (array of lines) live, through the correct
// terminal method, and writes a captured stream to its redirect target —
// /dev/null discards it entirely, matching real Unix semantics.
function renderCapturedStream(terminal, lines, isError) {
	lines.forEach(function (line) {
		if (isError) terminal.printError(line);
		else terminal.print(line);
	});
}
function writeRedirectTarget(redirect, lines) {
	if (redirect.mergeToFd || redirect.file === '/dev/null') {
		return; // merge handled by the caller; /dev/null just discards
	}
	var text = lines.join('\n');
	var target = TerminalShell.pwd[redirect.file];
	if (!target || target.type !== 'file') {
		target = { type: 'file', content: '' };
		TerminalShell.pwd[redirect.file] = target;
	}
	target.content = (redirect.append && target.content) ? target.content + '\n' + text : text;
	delete target._size;
	delete target._mtime;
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
			DOM.qs('#screen').style.background = 'url(blank.gif) center no-repeat';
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
			DOM.each(this.filters, (index, filter) => {
				cmd = filter.call(this, terminal, cmd);
			});
			this.lastCommand = cmd;

			var chain = splitCommandChain(cmd);
			var ok = true;
			for (var i = 0; i < chain.length; i++) {
				var segment = chain[i];
				if (segment.connector === '&&' && !ok) {
					continue; // short-circuit: the previous segment failed
				}
				ok = this.processSingle(terminal, segment.text);
			}
		} catch (e) {
			// cmd is user input, so it can't be interpolated into a plain
			// string: print()/printError() hand plain strings to
			// insertAdjacentHTML, which would parse them as markup. A node
			// built with textContent is inserted verbatim instead.
			terminal.printError(DOM.elWith('span', 'text', 'Command "'+cmd+'" threw: '+e));
			terminal.setWorking(false);
		}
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
		var hasRedirect = /(^|\s)\d?>{1,2}\s*\S+\s*$/.test(cmd);
		if (stages.length > 1 || hasRedirect) {
			return this.processPipeline(terminal, stages);
		}

		var cmd_args = tokenizeShellLine(cmd);
		var cmd_name = cmd_args.shift();
		cmd_args.unshift(terminal);
		if (this.commands.hasOwnProperty(cmd_name)) {
			var result = this.commands[cmd_name].apply(this, cmd_args);
			return result !== false;
		} else {
			if (!(this.fallback && this.fallback(terminal,cmd))) {
				terminal.printError('Unrecognized command. Note that most Linux CLI commands tend to be all lowercase. Type "help" for assistance.');
			}
			return false;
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
		stages[lastIndex] = extracted.stage;

		if (stages.some(function (s) { return s.length === 0; })) {
			terminal.printError('syntax error near unexpected token `|\'');
			return false;
		}

		var stdin = null;
		var finalResult = true;

		for (var i = 0; i <= lastIndex; i++) {
			var isFinal = (i === lastIndex);
			var tokens = tokenizeShellLine(stages[i]);
			var stageCmdName = tokens.shift();

			if (!self.commands.hasOwnProperty(stageCmdName)) {
				var notFoundMsg = stageCmdName + ': command not found';
				if (isFinal && extracted.redirect && extracted.redirect.mergeToFd === '1') {
					terminal.print(notFoundMsg);
				} else if (isFinal && extracted.redirect && extracted.redirect.fd === '2') {
					writeRedirectTarget(extracted.redirect, [notFoundMsg]);
				} else {
					terminal.printError(notFoundMsg);
				}
				return false;
			}

			var stageArgs = [terminal].concat(tokens);
			self._pipedStdin = stdin;
			var stageResult;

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
					writeRedirectTarget(extracted.redirect, out.stderr);
					stdin = out.stdout;
				} else {
					// stdout redirected — stderr still shows up live.
					renderCapturedStream(terminal, out.stderr, true);
					writeRedirectTarget(extracted.redirect, out.stdout);
					stdin = out.stdout;
				}
			}
			if (isFinal) {
				finalResult = stageResult !== false;
			}
			self._pipedStdin = null;
		}
		return finalResult;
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
				return f !== 'enter' && f !== 'fs' && f !== 'type' && !f.startsWith('.'); 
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
			terminal.print(suggestions.join('  '));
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
        /** ??? */
	promptActive: true,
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
                /** Background color of the cursor. */
		bg_color:			'#000',
                /** Foreround color of the cursor. */
		fg_color:			'#00FF00',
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
		spinnerCharacters:	['[ | ]','[ / ]','[ - ]','[ \ ]'],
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
				if (term.promptActive) {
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
			.on('keyup', function(e) {
				var keyName = Hotkeys.name(e);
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

        this.buffer = left + suggestion.substr(tabbed.length) + right;
        this.pos+= suggestion.length - tabbed.length;
        if(right.length == 0) {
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
                var scr = DOM.qs(this.config.select.screen);
		// animateScrollTop cancels any animation already in flight rather
		// than stacking another on top. Without that, a burst of print()
		// calls (ASCII art, multi-line output) would queue one scroll
		// animation per call.
		DOM.animateScrollTop(scr, scr.scrollHeight, this.config.scrollSpeed);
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
                // calls elsewhere still force the issue.
                var scr = DOM.qs(self.config.select.screen);
                var stick = !scr || (scr.scrollHeight - scr.scrollTop - scr.clientHeight) <= self.config.scrollStickSlop;
                DOM.qs(self.config.select.display).append(obj);
                if (stick) self.jumpToBottom();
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
           Same as print(), but for stderr rather than stdout: the output
           is tagged with the `error` class (styled dimmer/differently-
           tinted — see style-crt.min.css) and is what `2>`/`2>>`/
           `2>/dev/null` redirect and capture instead of the normal
           stdout stream. Use this for genuine command failures (file not
           found, unrecognized command, etc.) rather than plain print().
        */
	printError: function() {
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
                // calls elsewhere still force the issue.
                var scr = DOM.qs(self.config.select.screen);
                var stick = !scr || (scr.scrollHeight - scr.scrollTop - scr.clientHeight) <= self.config.scrollStickSlop;
                DOM.qs(self.config.select.display).append(obj);
                if (stick) self.jumpToBottom();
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
	
	setPromptActive: function(active) {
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
                var doAnimate = runCommand.animate;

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
                                self.processInputBuffer();
                                if( av.length ) return doList(av);
                                self.promptActive = true;
                                if( onCompletion instanceof Function )
                                {
                                    onCompletion(self);
                                }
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
                        self.processInputBuffer();
                        if( av.length ) return doList(av);
                        self.promptActive = true;
                        if( onCompletion instanceof Function )
                        {
                            onCompletion(self);
                        }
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
    var isPowerOn = true;
    DOM.qs('.switch').addEventListener('click', function() {
        var screenEl = DOM.qs('#screen');
        var ledEl = DOM.qs('.led');
        
			if (isPowerOn) {
            // --- TURN OFF ---
            if (typeof click === 'function') click();
            
            // 1. Kill the LED
            ledEl.classList.add('off');
            
            // 2. Trigger Animation
            screenEl.classList.add('turn-off');
            
            // 3. Wait for animation to finish, then hard-hide
            // Using 'one' ensures this listener runs only once for this specific event
            screenEl.addEventListener('animationend', function() {
                screenEl.style.opacity = 0;
            }, { once: true });
            
            isPowerOn = false;
        } else {
            // TURN ON
            // 1. Play Click Sound
            if (typeof click === 'function') click();
            
            // 2. Light the LED
            ledEl.classList.remove('off');
            
            // 3. Reset Screen State
            screenEl.classList.remove('turn-off');
            screenEl.style.opacity = 1;
            
            // 4. Trigger Turn-On Animation
            screenEl.classList.add('crt-turn-on');
            screenEl.addEventListener('animationend', function() {
                screenEl.classList.remove('crt-turn-on');
            });
            
            isPowerOn = true;
        }
    });

    // 2. BRIGHTNESS KNOB (3 States: Normal -> High -> Low)
    var brtState = 0; 
    var brtClasses = ['', 'brt-high', 'brt-low'];
    var brtAngles = [0, 45, -45]; // Center, Right, Left

    DOM.qs('.knob[title="Brightness"]').addEventListener('click', function() {
        // Increment state
        brtState = (brtState + 1) % brtClasses.length;
        
        // Rotate Knob
        this.style.transform = 'rotate(' + brtAngles[brtState] + 'deg)';
        
        // Apply FX to Screen
        var screenEl = DOM.qs('#screen');
        brtClasses.filter(Boolean).forEach(function (c) { screenEl.classList.remove(c); });
        if (brtClasses[brtState]) {
            screenEl.classList.add(brtClasses[brtState]);
        }
        
        if (typeof click === 'function') click();
    });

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
				Terminal.processInputBuffer();
				this.value = '';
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
        if (Terminal.promptActive) {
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
/*
 * Super Star Trek - JavaScript Port for Web CLI
 * Original Concept: Mike Mayfield (1971)
 * Ported/Adapted for this specific Terminal architecture
 * 
 * Updates: Map alignment fixed via HTML encoding, Mirror Universe mode added, 
 *          Wormholes, Romulans, Vulcans, and Docking mechanics added.
 */

var StarTrek = {
    state: null,
    originalProcess: null,
    originalPrompt: null,
    
    // Configuration
    config: {
        galaxySize: 8,
        sectorSize: 8,
        energyStart: 3000,
        torpedoStart: 10,
        shieldStart: 0,
        klingonEnergy: 200,
        romulanEnergy: 400
    },

    // Wrappers to handle command-line arguments correctly
    gameCommands: {
        'nav': function(term) { 
            var args = Array.prototype.slice.call(arguments, 1).join(' ');
            StarTrek.cmdNav(term, args); 
        },
        'srs': function(term) { StarTrek.cmdSRS(term); },
        'lrs': function(term) { StarTrek.cmdLRS(term); },
        'pha': function(term) { 
            var args = Array.prototype.slice.call(arguments, 1).join(' ');
            StarTrek.cmdPhasers(term, args); 
        },
        'tor': function(term) { 
             var args = Array.prototype.slice.call(arguments, 1).join(' ');
             StarTrek.cmdTorpedo(term, args); 
        },
        'she': function(term) { 
             var args = Array.prototype.slice.call(arguments, 1).join(' ');
             StarTrek.cmdShields(term, args); 
        },
        'dock': function(term) { StarTrek.cmdDock(term); },
        'com': function(term) { StarTrek.cmdComputer(term); },
        'quit': function(term) { StarTrek.endGame(term); },
        'help': function(term) { 
            term.print("TACTICAL COMPUTER COMMANDS:");
            term.print("  NAV [1-9] [warp] : Navigate (1-9 is direction, 5 is hold)");
            term.print("  SRS              : Short Range Scan (Sector)");
            term.print("  LRS              : Long Range Scan (Quadrant)");
            term.print("  PHA [energy]     : Fire Phasers");
            term.print("  TOR [1-9]        : Fire Photon Torpedo");
            term.print("  SHE [energy]     : Transfer Ship Energy to Shields");
            term.print("  DOCK             : Restock at Starbase in current quadrant");
            term.print("  COM              : Library Computer (Galactic Record)");
            term.print("  QUIT             : Resign Commission");
            term.print(" ");
            term.print("LEGEND: <E> You  >B< Starbase  * Star  (@) Wormhole  (V) Vulcan");
            term.print("        +K+ Klingon/Fed Enemy  +R+ Romulan/Rebel Enemy");
        }
    },

    start: function(term) {
        term.print("Choose your universe:");
        term.print("  1. Prime Universe (USS Enterprise)");
        term.print("  2. Mirror Universe (ISS Enterprise)");
        term.print("Selection (1 or 2)?");
        
        // Hijack the shell to await user input for the menu
        this.originalProcess = TerminalShell.process;
        this.originalPrompt = term.config.prompt;
        term.setPrompt('? ');

        TerminalShell.process = function(t, cmd) {
            var c = cmd.trim().toLowerCase();
            if (c === '1' || c === 'prime') {
                StarTrek.restoreShell(t);
                StarTrek.init(t, 'prime');
            } else if (c === '2' || c === 'mirror') {
                StarTrek.restoreShell(t);
                StarTrek.init(t, 'mirror');
            } else if (c === 'quit' || c === 'exit') {
                StarTrek.restoreShell(t);
                t.print("Launch sequence aborted.");
            } else {
                t.print("Please select 1 for Prime or 2 for Mirror (or 'quit' to abort).");
            }
        };
    },

    restoreShell: function(term) {
        TerminalShell.process = this.originalProcess;
        term.setPrompt(this.originalPrompt);
    },

    init: function(term, mode) {
        var isMirror = (mode && mode.toLowerCase() === 'mirror');
        
        term.print("Initializing " + (isMirror ? "ISS" : "USS") + " Enterprise...");
        
        this.state = {
            isMirror: isMirror,
            energy: this.config.energyStart,
            torpedoes: this.config.torpedoStart,
            shields: this.config.shieldStart,
            docked: false,
            destroyed: false,
            condition: "GREEN",
            quadrant: { x: Math.floor(Math.random() * 8), y: Math.floor(Math.random() * 8) },
            sector: { x: Math.floor(Math.random() * 8), y: Math.floor(Math.random() * 8) },
            galaxy: [], // 8x8 grid 
            enemiesTotal: 0,
            basesTotal: 0,
            stardate: 5200 + Math.floor(Math.random() * 100)
        };
        this.state.endStardate = this.state.stardate + 27;

        // Generate Galaxy
        for(var x=0; x<8; x++) {
            this.state.galaxy[x] = [];
            for(var y=0; y<8; y++) {
                var k = 0, b = 0, s = 0, r = 0, v = 0, w = 0;
                
                // Spawn logic
                if (Math.random() < 0.08) { k = Math.floor(Math.random()*3) + 1; } // Primary enemies
                if (Math.random() < 0.03) { r = 1; } // Secondary tougher enemies (Romulans)
                if (Math.random() < 0.04) { b = 1; this.state.basesTotal++; } // Starbases
                if (Math.random() < 0.05) { v = 1; } // Friendly Vulcans
                if (Math.random() < 0.04) { w = 1; } // Wormholes
                s = Math.floor(Math.random() * 6) + 1; // Stars
                
                this.state.galaxy[x][y] = { k:k, b:b, s:s, r:r, v:v, w:w, scanned: false };
                this.state.enemiesTotal += (k + r);
            }
        }

        // Guarantee at least 1 base and some enemies if RNG was weird
        if (this.state.basesTotal === 0) {
            this.state.galaxy[0][0].b = 1;
            this.state.basesTotal = 1;
        }
        if (this.state.enemiesTotal === 0) {
            this.state.galaxy[7][7].k = 3;
            this.state.enemiesTotal = 3;
        }

        // Faction Variables
        var shipName = isMirror ? "ISS Enterprise" : "USS Enterprise";
        var faction = isMirror ? "Terran Empire" : "Federation";
        var enemy = isMirror ? "Federation" : "Klingon";
        var altEnemy = isMirror ? "Rebel" : "Romulan";

        // Cinematic Intro
        term.print("==================================================================");
        term.print("The stardate is " + this.state.stardate + ".");
        term.print(" ");
        term.print("You are the captain of the " + shipName + ". You have received word");
        term.print("from " + faction + " command of a plot by " + enemy + " spies to destroy");
        term.print("all the " + faction + " starbases in the region so the " + enemy + " fleet");
        term.print("can assume control.");
        term.print(" ");
        term.print("The " + faction + " is in danger and you are the only ship in range.");
        term.print(" ");
        term.print("Your mission is to hunt down and destroy the " + this.state.enemiesTotal + " " + enemy);
        term.print("and " + altEnemy + " warships currently detected in the region.");
        term.print("You must complete your mission before stardate " + this.state.endStardate + ", giving");
        term.print("you exactly 27 stardates to succeed.");
        term.print(" ");
        term.print("There are " + this.state.basesTotal + " " + faction + " Starbases in the region for refueling,");
        term.print("restocking torpedoes, and repairs (Use DOCK command in their quadrant).");
        term.print("==================================================================");
        term.print("TYPE 'help' FOR COMMANDS. GOOD LUCK, CAPTAIN.");

        // Inject Commands into shell
        for (var cmd in this.gameCommands) {
            TerminalShell.commands[cmd] = this.gameCommands[cmd];
        }

        this.cmdSRS(term);
    },

    endGame: function(term) {
        term.print("Terminal access restored to standard Linux operations.");
        for (var cmd in this.gameCommands) {
            delete TerminalShell.commands[cmd];
        }
    },

    checkWinLoss: function(term) {
        if (this.state.enemiesTotal <= 0) {
            term.print("**************************************************");
            term.print(" CONGRATULATIONS CAPTAIN! THE GALAXY IS SAFE.");
            term.print(" You have saved the " + (this.state.isMirror ? "Terran Empire" : "Federation") + "!");
            term.print("**************************************************");
            this.endGame(term);
            return true;
        }
        if (this.state.stardate > this.state.endStardate) {
            term.print("**************************************************");
            term.print(" TIME HAS RUN OUT. YOU HAVE FAILED.");
            term.print(" The region has been overrun by enemy forces.");
            term.print("**************************************************");
            this.endGame(term);
            return true;
        }
        if (this.state.energy <= 0 && this.state.shields <= 0) {
            term.print("**************************************************");
            term.print(" CRITICAL FAILURE. SHIP DESTROYED.");
            term.print("**************************************************");
            this.endGame(term);
            return true;
        }
        return false;
    },

    cmdSRS: function(term) {
        var q = this.state.galaxy[this.state.quadrant.x][this.state.quadrant.y];
        q.scanned = true;
        
        // Map padding perfectly aligns the grid since &lt; and &gt; 
        // are processed as HTML but rendered visually as single characters.
        var map = [];
        for(var i=0; i<8; i++) {
            map[i] = [" . "," . "," . "," . "," . "," . "," . "," . "];
        }

        // Place Enterprise (HTML Entity safe)
        map[this.state.sector.y][this.state.sector.x] = "&lt;E&gt;";

        // Place elements
        for(var s=0; s<q.s; s++) this.placeRandom(map, " * ");
        if(q.b > 0) this.placeRandom(map, "&gt;B&lt;");
        
        // Place Enemies/Friends
        var enemyIcon = this.state.isMirror ? "+F+" : "+K+";
        var altEnemyIcon = this.state.isMirror ? "+R+" : "+R+";
        
        for(var k=0; k<q.k; k++) this.placeRandom(map, enemyIcon);
        for(var r=0; r<q.r; r++) this.placeRandom(map, altEnemyIcon);
        for(var v=0; v<q.v; v++) this.placeRandom(map, "(V)");
        for(var w=0; w<q.w; w++) this.placeRandom(map, "(@)");

        // Print Display
        term.print("---------------------------------");
        for(var y=0; y<8; y++) {
            var line = "";
            for(var x=0; x<8; x++) {
                line += map[y][x];
            }
            // Add Stats to the right side
            var stat = "";
            if (y===0) stat = "STARDATE: " + this.state.stardate.toFixed(1);
            if (y===1) stat = "CONDITION: " + this.state.condition;
            if (y===2) stat = "QUADRANT: " + (this.state.quadrant.x+1) + "," + (this.state.quadrant.y+1);
            if (y===3) stat = "SECTOR: " + (this.state.sector.x+1) + "," + (this.state.sector.y+1);
            if (y===4) stat = "ENERGY: " + Math.floor(this.state.energy);
            if (y===5) stat = "SHIELDS: " + Math.floor(this.state.shields);
            if (y===6) stat = "PHOTON TORPEDOES: " + this.state.torpedoes;
            if (y===7) stat = "ENEMIES REMAINING: " + this.state.enemiesTotal;
            
            term.print(line + "   " + stat);
        }
        term.print("---------------------------------");
    },

    cmdComputer: function(term) {
        term.print("COMPUTER RECORD OF GALAXY (Long Range Sensors):");
        term.print("Format: [Enemies][Bases][Stars]");
        term.print("---------------------------------");
        for(var y=0; y<8; y++) {
            var line = "";
            for(var x=0; x<8; x++) {
                if (this.state.galaxy[x] && this.state.galaxy[x][y]) {
                    var q = this.state.galaxy[x][y];
                    if (q.scanned) {
                        var totalE = q.k + q.r;
                        line += "  " + totalE + "" + q.b + "" + q.s + " ";
                    } else {
                        line += "  ... ";
                    }
                }
            }
            term.print(line);
        }
        term.print("---------------------------------");
    },

    placeRandom: function(map, char) {
        var placed = false;
        var attempts = 0;
        while(!placed && attempts < 100) {
            var rx = Math.floor(Math.random()*8);
            var ry = Math.floor(Math.random()*8);
            if (map[ry][rx] === " . ") {
                map[ry][rx] = char;
                placed = true;
            }
            attempts++;
        }
    },

    cmdDock: function(term) {
        var q = this.state.galaxy[this.state.quadrant.x][this.state.quadrant.y];
        if (q.b > 0) {
            term.print("Docking sequence initiated...");
            this.state.energy = this.config.energyStart;
            this.state.torpedoes = this.config.torpedoStart;
            term.print("Energy and Torpedoes restored to maximum capacity.");
            this.state.docked = true;
            this.state.condition = "DOCKED";
        } else {
            term.print("Sensors detect no starbases in this quadrant.");
        }
    },

    cmdNav: function(term, args) {
        if (!args || args.trim() === "") {
             term.print("Usage: NAV [direction 1-9] [warp factor 0.1-8.0]");
             return;
        }

        var argsArray = args.split(' ');
        var dir = parseInt(argsArray[0]);
        var warp = parseFloat(argsArray[1]);

        if (isNaN(dir) || isNaN(warp)) {
            term.print("Usage: NAV [direction 1-9] [warp factor 0.1-8.0]");
            return;
        }

        if (warp > 8) { term.print("Engineer Scott: 'She won't take it captain!'"); return; }
        if (this.state.energy < (warp * 20)) { term.print("Insufficient Energy."); return; }

        var vectors = {
            8: [0, -1], 2: [0, 1], 4: [-1, 0], 6: [1, 0],
            7: [-1, -1], 9: [1, -1], 1: [-1, 1], 3: [1, 1],
            5: [0, 0]
        };

        var v = vectors[dir];
        if (!v) { term.print("Invalid direction. Use numpad keys (1-9)."); return; }

        this.state.energy -= Math.floor(warp * 20);
        this.state.docked = false; // Undock on movement
        
        var q = this.state.galaxy[this.state.quadrant.x][this.state.quadrant.y];
        
        // Wormhole hazard check
        if (q.w > 0 && Math.random() < 0.15) {
            term.print("WARNING! Caught in gravitational anomaly! Pulled into Wormhole!");
            this.state.quadrant.x = Math.floor(Math.random() * 8);
            this.state.quadrant.y = Math.floor(Math.random() * 8);
            this.state.sector.x = Math.floor(Math.random() * 8);
            this.state.sector.y = Math.floor(Math.random() * 8);
            this.state.stardate += 0.5;
            this.cmdSRS(term);
            this.enemyTurn(term);
            return;
        }
        
        if (warp < 1) {
            // Intra-sector move
            var sx = this.state.sector.x + Math.round(v[0] * (warp*10));
            var sy = this.state.sector.y + Math.round(v[1] * (warp*10));
            
            if (sx >= 0 && sx < 8 && sy >= 0 && sy < 8) {
                this.state.sector.x = sx;
                this.state.sector.y = sy;
                term.print("Maneuver complete.");
            } else {
                term.print("Warp engines cut out at sector limit.");
            }
            this.state.stardate += 0.1;
        } else {
            // Inter-quadrant move
            var qdx = Math.round(v[0] * warp);
            var qdy = Math.round(v[1] * warp);
            
            this.state.quadrant.x += qdx;
            this.state.quadrant.y += qdy;
            
            // Bounds check galaxy
            if (this.state.quadrant.x < 0) this.state.quadrant.x = 0;
            if (this.state.quadrant.x > 7) this.state.quadrant.x = 7;
            if (this.state.quadrant.y < 0) this.state.quadrant.y = 0;
            if (this.state.quadrant.y > 7) this.state.quadrant.y = 7;
            
            // Random sector arrival
            this.state.sector.x = Math.floor(Math.random()*8);
            this.state.sector.y = Math.floor(Math.random()*8);
            
            term.print("Entering Quadrant " + (this.state.quadrant.x+1) + "," + (this.state.quadrant.y+1));
            this.state.stardate += 1;
            this.cmdSRS(term);
        }
        
        if (!this.checkWinLoss(term)) {
            this.enemyTurn(term);
        }
    },

    cmdPhasers: function(term, args) {
        var amount = parseInt(args);
        if (isNaN(amount)) { term.print("Usage: PHA [energy amount]"); return; }
        if (amount > this.state.energy) { term.print("Insufficient energy."); return; }
        if (amount <= 0) { return; }
        
        this.state.energy -= amount;
        
        var q = this.state.galaxy[this.state.quadrant.x][this.state.quadrant.y];
        var totalEnemies = q.k + q.r;
        
        if (totalEnemies > 0) {
            var damagePerEnemy = Math.floor(amount / totalEnemies); 
            term.print("Phasers fired! " + damagePerEnemy + " units hit each enemy.");
            
            var kills = 0;
            if (q.k > 0 && damagePerEnemy > this.config.klingonEnergy) {
                term.print("Primary enemy vessel destroyed.");
                kills += q.k;
                q.k = 0;
            }
            if (q.r > 0 && damagePerEnemy > this.config.romulanEnergy) {
                term.print("Secondary enemy vessel destroyed.");
                kills += q.r;
                q.r = 0;
            }

            if (kills > 0) {
                this.state.enemiesTotal -= kills;
                if (q.k === 0 && q.r === 0) {
                    this.state.condition = "GREEN";
                }
            } else {
                term.print("Sensors show enemies damaged but operational.");
                this.state.condition = "RED";
            }
        } else {
            term.print("Phasers fired into empty space.");
        }
        
        if (!this.checkWinLoss(term)) {
            this.enemyTurn(term);
        }
    },

    cmdTorpedo: function(term, args) {
        if (this.state.torpedoes <= 0) { term.print("No torpedoes remaining."); return; }
        this.state.torpedoes--;
        
        var q = this.state.galaxy[this.state.quadrant.x][this.state.quadrant.y];
        var totalEnemies = q.k + q.r;

        if (totalEnemies > 0) {
            // Base 40% hit chance, gets slightly better if fewer enemies
            if (Math.random() > 0.4) {
                term.print("Torpedo hit! Enemy vessel destroyed.");
                if (q.k > 0) {
                    q.k--;
                } else if (q.r > 0) {
                    q.r--;
                }
                this.state.enemiesTotal--;
                if((q.k + q.r) <= 0) this.state.condition = "GREEN";
            } else {
                term.print("Torpedo missed.");
            }
        } else {
            term.print("Torpedo detonates in the void.");
        }
        
        if (!this.checkWinLoss(term)) {
            this.enemyTurn(term);
        }
    },

    cmdShields: function(term, args) {
        var amount = parseInt(args);
        if (isNaN(amount)) { term.print("Usage: SHE [target energy]"); return; }
        
        var diff = amount - this.state.shields;
        
        if (diff > 0 && this.state.energy < diff) {
            term.print("Insufficient energy reserves to raise shields that high.");
            return;
        }
        
        this.state.energy -= diff;
        this.state.shields = amount;
        term.print("Shields actively routing. Set to " + amount + " units.");
    },

    cmdLRS: function(term) {
        term.print("LONG RANGE SENSOR SCAN");
        term.print("Format: [Enemies][Bases][Stars]");
        term.print("---------------------------------");
        for (var y = this.state.quadrant.y - 1; y <= this.state.quadrant.y + 1; y++) {
            var line = "";
            for (var x = this.state.quadrant.x - 1; x <= this.state.quadrant.x + 1; x++) {
                if (x >= 0 && x < 8 && y >= 0 && y < 8) {
                    var q = this.state.galaxy[x][y];
                    q.scanned = true; 
                    var totalE = q.k + q.r;
                    line += "  " + totalE + "" + q.b + "" + q.s + " ";
                } else {
                    line += "  *** ";
                }
            }
            term.print(line);
        }
        term.print("---------------------------------");
    },

    enemyTurn: function(term) {
        if (this.state.enemiesTotal <= 0) return; // handled by checkWinLoss

        var q = this.state.galaxy[this.state.quadrant.x][this.state.quadrant.y];
        var totalE = q.k + q.r;

        if (totalE > 0) {
            this.state.condition = "RED";
            term.print("RED ALERT! Enemy vessels firing!");
            
            // Romulans hit harder
            var damage = (q.k * (Math.random() * 100 + 50)) + (q.r * (Math.random() * 150 + 100));
            
            if (this.state.shields >= damage) {
                this.state.shields -= damage;
                term.print("Shields absorbed " + Math.floor(damage) + " units of damage.");
            } else {
                var hullDamage = damage - this.state.shields;
                this.state.shields = 0;
                this.state.energy -= hullDamage;
                term.print("Shields failed! " + Math.floor(hullDamage) + " damage taken directly to hull.");
            }
        } else if (!this.state.docked) {
            this.state.condition = "GREEN";
        }
        
        this.checkWinLoss(term);
    }
};

// Register the start command
// 'trek' defaults to an interactive menu instead of passing args directly
TerminalShell.commands['trek'] = TerminalShell.commands['startrek'] = function(term) {
    StarTrek.start(term);
};/*
 * The Oregon Trail - JavaScript Port for Web CLI
 * Based on the 1978 BASIC code by Don Rawitsch
 * Adapted for this specific Terminal architecture
 */

var OregonTrail = {
    state: null,
    originalProcess: null, // To store the original shell processor
    originalPrompt: null,

    // Game Constants
    TOTAL_MILES: 2040,
    
    init: function(term) {
        // 1. HIJACK THE SHELL
        // We save the original process function so we can restore it later
        this.originalProcess = TerminalShell.process;
        this.originalPrompt = term.config.prompt;
        
        // We override the process function to route ALL input to our game logic
        TerminalShell.process = function(term, cmd) {
            OregonTrail.handleInput(term, cmd);
        };

        // 2. Initialize State
        this.state = {
            step: 'START', // START, SHOP, MENU, HUNT, RIVER, ATTACK
            day: 1,
            month: 3, // March
            year: 1848,
            mileage: 0,
            money: 700,
            oxen: 0,
            food: 0,
            ammo: 0,
            clothes: 0,
            parts: 0,
            health: 'GOOD',
            eating: 'MODERATE', // POOR, MODERATE, WELL
            inputBuffer: null // For multi-stage questions
        };

        // 3. clear screen and Start
        term.clear();
        term.setPrompt('? ');
        term.print("--------------------------------------------------");
        term.print("           T H E   O R E G O N   T R A I L        ");
        term.print("--------------------------------------------------");
        term.print("You are in Independence, Missouri.");
        term.print("It is 1848. You have $700 saved for the trip.");
        term.print("You need to buy supplies.");
        this.shopMenu(term);
    },

    quit: function(term) {
        // RESTORE THE SHELL
        TerminalShell.process = this.originalProcess;
        term.setPrompt(this.originalPrompt);
        term.print("Game ended. Welcome back to Linux.");
    },

    // --- INPUT ROUTER ---
    handleInput: function(term, cmd) {
        cmd = cmd.trim().toLowerCase();
        
        if (cmd === 'quit' || cmd === 'exit') {
            this.quit(term);
            return;
        }

        switch(this.state.step) {
            case 'START': this.processShop(term, cmd); break;
            case 'SHOP':  this.processShop(term, cmd); break;
            case 'MENU':  this.processMenu(term, cmd); break;
            case 'EAT':   this.processEat(term, cmd); break;
            case 'HUNT':  this.processHunt(term, cmd); break;
            case 'RIVER': this.processRiver(term, cmd); break;
            case 'ATTACK': this.processAttack(term, cmd); break;
        }
    },

    // --- SHOPPING LOGIC ---
    shopMenu: function(term) {
        this.state.step = 'SHOP';
        term.print(" ");
        term.print("You have $" + this.state.money);
        term.print("1. Oxen ($40 per yoke)");
        term.print("2. Food ($0.20 per lb)");
        term.print("3. Ammunition ($1 per box of 20)");
        term.print("4. Clothing ($10 per set)");
        term.print("5. Spare Parts ($10 each)");
        term.print("6. Begin the Trek");
        term.print("What would you like to do? (1-6)");
    },

    processShop: function(term, cmd) {
        // If we are waiting for a specific quantity input
        if (this.state.inputBuffer) {
            var val = parseInt(cmd);
            if (isNaN(val)) { term.print("Please enter a number."); return; }
            
            var cost = 0;
            var item = this.state.inputBuffer;
            
            if (item === 'oxen') {
                cost = val * 40;
                if (cost > this.state.money) { term.print("Not enough money."); return; }
                this.state.oxen += val * 2; // Yoke is 2 oxen
                this.state.money -= cost;
            }
            if (item === 'food') {
                cost = val * 0.2;
                if (cost > this.state.money) { term.print("Not enough money."); return; }
                this.state.food += val;
                this.state.money -= cost;
            }
            if (item === 'ammo') {
                cost = val * 1;
                if (cost > this.state.money) { term.print("Not enough money."); return; }
                this.state.ammo += val * 20;
                this.state.money -= cost;
            }
            if (item === 'clothes') {
                cost = val * 10;
                if (cost > this.state.money) { term.print("Not enough money."); return; }
                this.state.clothes += val;
                this.state.money -= cost;
            }
            if (item === 'parts') {
                cost = val * 10;
                if (cost > this.state.money) { term.print("Not enough money."); return; }
                this.state.parts += val;
                this.state.money -= cost;
            }
            
            this.state.inputBuffer = null;
            term.print("Bought. Remaining: $" + Math.floor(this.state.money));
            this.shopMenu(term);
            return;
        }

        // Main Shop Selection
        if (cmd === '1') { term.print("How many yoke of oxen?"); this.state.inputBuffer = 'oxen'; }
        else if (cmd === '2') { term.print("How many lbs of food?"); this.state.inputBuffer = 'food'; }
        else if (cmd === '3') { term.print("How many boxes of ammo?"); this.state.inputBuffer = 'ammo'; }
        else if (cmd === '4') { term.print("How many sets of clothes?"); this.state.inputBuffer = 'clothes'; }
        else if (cmd === '5') { term.print("How many spare parts?"); this.state.inputBuffer = 'parts'; }
        else if (cmd === '6') {
            if (this.state.oxen < 2) {
                term.print("You can't travel without at least 2 oxen (1 yoke).");
            } else {
                this.startTurn(term);
            }
        }
    },

    // --- MAIN GAME LOOP ---
    startTurn: function(term) {
        this.state.step = 'MENU';
        
        // Check Win
        if (this.state.mileage >= this.TOTAL_MILES) {
            term.print("******************************************");
            term.print(" CONGRATULATIONS! YOU MADE IT TO OREGON!  ");
            term.print("******************************************");
            this.quit(term);
            return;
        }
        
        // Check Loss
        if (this.state.food < 0) this.state.food = 0;
        if (this.state.oxen <= 0) { this.die(term, "You have no oxen left. You are stranded."); return; }
        if (this.state.food <= 0 && this.state.money <= 0 && this.state.ammo <= 0) { this.die(term, "You ran out of supplies and starved."); return; }

        term.print("-----------------------------------");
        term.print("Date: " + this.getDate());
        term.print("Miles: " + this.state.mileage + " / " + this.TOTAL_MILES);
        term.print("Food: " + Math.floor(this.state.food) + " lbs");
        term.print("Health: " + this.state.health);
        term.print("-----------------------------------");
        term.print("1. Continue Trail");
        term.print("2. Check Supplies");
        term.print("3. Hunt for Food");
        term.print("4. Change Rations");
        term.print("What is your choice?");
    },

    processMenu: function(term, cmd) {
        if (cmd === '1') { this.travel(term); }
        else if (cmd === '2') { 
            term.print("Oxen: " + this.state.oxen);
            term.print("Ammo: " + this.state.ammo + " bullets");
            term.print("Clothes: " + this.state.clothes);
            term.print("Parts: " + this.state.parts);
            term.print("Money: $" + Math.floor(this.state.money));
            this.startTurn(term);
        }
        else if (cmd === '3') { this.huntMenu(term); }
        else if (cmd === '4') { this.eatMenu(term); }
        else { term.print("Invalid choice."); }
    },

    // --- TRAVEL LOGIC ---
    travel: function(term) {
        // Advance 14 days
        this.state.day += 14;
        if (this.state.day > 30) {
            this.state.day -= 30;
            this.state.month++;
        }
        
        // Consume Food
        var eatRate = 10; // Poor
        if (this.state.eating === 'MODERATE') eatRate = 20;
        if (this.state.eating === 'WELL') eatRate = 30;
        this.state.food -= (eatRate * 14);
        
        // Move
        var move = 70 + Math.floor(Math.random() * 80); // 70-150 miles
        move = Math.floor(move * (this.state.oxen * 0.1)); // Oxen factor
        
        // Random Events
        this.state.mileage += move;
        
        if (Math.random() < 0.2) {
            term.print("Bad weather slows you down.");
            this.state.mileage -= 20;
        }
        
        if (Math.random() < 0.1) {
            term.print("One of your oxen died.");
            this.state.oxen--;
        }

        if (Math.random() < 0.1) {
            var diseases = ['Dysentery', 'Cholera', 'Exhaustion', 'Typhoid'];
            var d = diseases[Math.floor(Math.random()*diseases.length)];
            term.print("You have fallen ill with " + d + ".");
            this.state.health = 'POOR';
            if (this.state.eating === 'POOR' || this.state.clothes < 2) {
                this.die(term, "You died of " + d);
                return;
            }
        } else {
            // Recover health if eating well
            if (this.state.eating === 'WELL') this.state.health = 'GOOD';
        }

        // River Crossing (Simulated every ~500 miles roughly)
        if (Math.random() < 0.15) {
            this.riverMenu(term);
            return;
        }

        this.startTurn(term);
    },

    // --- HUNTING LOGIC ---
    huntMenu: function(term) {
        this.state.step = 'HUNT';
        term.print("Hunting: type 'bang', 'pow', or 'wham' to shoot.");
    },

    processHunt: function(term, cmd) {
        if (['bang', 'pow', 'wham'].indexOf(cmd) === -1) {
            term.print("You missed!");
        } else {
            if (this.state.ammo < 10) { term.print("Click. Out of ammo."); }
            else {
                this.state.ammo -= (10 + Math.floor(Math.random()*20));
                var yield = Math.floor(Math.random() * 300);
                term.print("You killed " + yield + " lbs of bison.");
                this.state.food += yield;
            }
        }
        // Advance 2 days for hunting
        this.state.day += 2;
        this.startTurn(term);
    },

    // --- RIVER LOGIC ---
    riverMenu: function(term) {
        this.state.step = 'RIVER';
        var depth = (Math.random() * 5 + 2).toFixed(1);
        term.print(" ");
        term.print("You must cross a river.");
        term.print("The river is " + depth + " feet deep.");
        term.print("1. Ford the river (Risk loss of supplies)");
        term.print("2. Caulk the wagon and float (Safer, but random)");
        term.print("3. Pay for a ferry ($5)");
    },

    processRiver: function(term, cmd) {
        if (cmd === '3') {
            if (this.state.money >= 5) {
                this.state.money -= 5;
                term.print("The ferry takes you across safely.");
            } else {
                term.print("You don't have enough money.");
                this.riverMenu(term);
                return;
            }
        }
        else if (cmd === '2') {
            if (Math.random() > 0.7) {
                this.riverDisaster(term);
                return;
            } else {
                term.print("You floated across successfully.");
            }
        }
        else if (cmd === '1') {
             if (Math.random() > 0.5) {
                 this.riverDisaster(term);
                 return;
             } else {
                 term.print("You splattered through the mud to the other side.");
             }
        } else {
            return;
        }
        this.startTurn(term);
    },

    riverDisaster: function(term) {
        term.print("DISASTER! The wagon tipped over!");
        this.state.food = Math.floor(this.state.food / 2);
        this.state.ammo = Math.floor(this.state.ammo / 2);
        this.state.money = Math.floor(this.state.money / 2);
        term.print("You lost half your supplies.");
        this.startTurn(term);
    },

    // --- EATING LOGIC ---
    eatMenu: function(term) {
        this.state.step = 'EAT';
        term.print("Current Rations: " + this.state.eating);
        term.print("1. Poor");
        term.print("2. Moderate");
        term.print("3. Well");
    },
    processEat: function(term, cmd) {
        if (cmd === '1') this.state.eating = 'POOR';
        if (cmd === '2') this.state.eating = 'MODERATE';
        if (cmd === '3') this.state.eating = 'WELL';
        this.startTurn(term);
    },

    // --- HELPERS ---
    getDate: function() {
        var months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        return months[this.state.month-1] + " " + this.state.day + ", " + this.state.year;
    },

    die: function(term, reason) {
        term.print(" ");
        term.print("-----------------------------------");
        term.print(reason.toUpperCase());
        term.print("-----------------------------------");
        term.print("You traveled " + this.state.mileage + " miles.");
        term.print("Here lies the grave of a traveler.");
        term.print(" ");
        this.quit(term);
    }
};

// --- LAUNCHER: ask text or graphics before starting anything ---
function launchOregonTrail(term) {
    var originalProcess = TerminalShell.process;
    var originalPrompt = term.config.prompt;

    function restoreShell() {
        TerminalShell.process = originalProcess;
        term.setPrompt(originalPrompt);
    }

    term.print(" ");
    term.print("THE OREGON TRAIL");
    term.print("Play in (t)ext, right here, or (g)raphics, in a new tab?");
    term.setPrompt('[t/g, or q to cancel]> ');

    // Same hijack OregonTrail.init() itself uses below, so the mode-select
    // prompt and the game share one input-routing mechanism rather than
    // needing a second, parallel one.
    TerminalShell.process = function (term, cmd) {
        var choice = cmd.trim().toLowerCase();
        if (choice === 't' || choice === 'text' || choice === '1') {
            restoreShell();
            OregonTrail.init(term);
        } else if (choice === 'g' || choice === 'graphics' || choice === '2') {
            restoreShell();
            term.print("Opening the graphical Oregon Trail in a new tab...");
            window.open('https://enderandrew.com/oregon-trail', '_newtab');
        } else if (choice === 'q' || choice === 'quit' || choice === 'exit') {
            restoreShell();
            term.print("Maybe next time, pioneer.");
        } else {
            term.print("Please type t for text, g for graphics, or q to cancel.");
        }
    };
}

// Register command
TerminalShell.commands['oregon'] =
TerminalShell.commands['oregontrail'] =
TerminalShell.commands['oregon-trail'] = function(term) {
    launchOregonTrail(term);
};let ProcessManager = {
    services: [
        { pid: 1,    name: 'skynet',       user: 'root',       group: 'root',  cpu: 99.9, mem: 50.0, port: 666,  state: 'running', desc: 'REDACTED REDACTED REDACTED JOHN CONNOR REDACTED REDACTED REDACTED' },
        { pid: 3,    name: 'half-life-3',  user: 'valve',      group: 'valve',     cpu: 0.0,  mem: 0.0,  port: null, state: 'stopped', desc: 'Confirmed. Valve cannot count to three. Neither can this daemon.' },
        { pid: 42,   name: 'deep-thought', user: 'mice',       group: 'magrathea', cpu: 42.0, mem: 7.5,  port: 42,   state: 'running', desc: 'Computing the Answer. ETA: 7.5 million years. Do not power cycle.' },
        { pid: 104,  name: 'dbus',         user: 'messagebus', group: 'root',  cpu: 0.1,  mem: 0.5,  port: null, state: 'running', desc: 'The wheels on the dbus go round and round.' },
        { pid: 149,  name: 'sandwichd',    user: 'root',       group: 'root',      cpu: 0.1,  mem: 0.2,  port: null, state: 'running', desc: 'Makes a sandwich. Requires sudo. Okay.' },
        { pid: 221,  name: 'randomd',      user: 'root',       group: 'root',      cpu: 0.0,  mem: 0.1,  port: null, state: 'running', desc: 'Returns 4. Chosen by fair dice roll. Guaranteed to be random.' },
        { pid: 303,  name: 'gcc',          user: 'devnull',    group: 'devel',     cpu: 88.0, mem: 22.0, port: null, state: 'running', desc: 'Still compiling. No, you cannot go sword fighting. Yes you can.' },
        { pid: 327,  name: 'bobby-tables', user: 'student',    group: 'school',    cpu: 0.3,  mem: 0.4,  port: null, state: 'running', desc: 'DROP TABLE Students; -- We hope you have learned to sanitize your inputs.' },
        { pid: 378,  name: 'emacs',        user: 'root',       group: 'root',      cpu: 12.0, mem: 40.0, port: null, state: 'running', desc: 'A great OS, lacking only a decent editor. C-x M-c M-butterfly.' },
        { pid: 927,  name: 'standardsd',   user: 'root',       group: 'root',      cpu: 3.0,  mem: 1.5,  port: null, state: 'running', desc: 'Unifies all 14 competing standards. Now there are 15.' },
        { pid: 1138, name: 'thx',          user: 'lucas',      group: 'audio',     cpu: 1.1,  mem: 3.8,  port: null, state: 'running', desc: 'The audience is listening. The deep note is 30 voices and one very brave subwoofer.' },
        { pid: 1168, name: 'tar',          user: 'root',       group: 'root',      cpu: 0.0,  mem: 0.6,  port: null, state: 'stopped', desc: 'Archive utility. Nobody remembers the flags. The bomb went off.' },
        { pid: 1194, name: 'ntp',          user: 'ntp',        group: 'ntp',   cpu: 0.0,  mem: 0.1,  port: 123,  state: 'running', desc: 'Are you down with NTP? Yeah, you know me!' },
        { pid: 1245, name: 'bind9',        user: 'bind',       group: 'bind',  cpu: 0.0,  mem: 1.2,  port: 53,   state: 'running', desc: 'Kinky bondage daemon. Just don\'t use poison ivy.' },
        { pid: 1350, name: 'dovecot',      user: 'dovecot',    group: 'root',  cpu: 0.0,  mem: 0.8,  port: 143,  state: 'running', desc: 'IMAP and POP3 server, and sadly not adorable tiny furniture for doves.' },
        { pid: 1356, name: 'ufw',          user: 'root',       group: 'root',  cpu: 0.0,  mem: 0.2,  port: null, state: 'running', desc: 'Firewall? Wall of fire? That can\'t help with the CPU overheating.' },
        { pid: 1701, name: 'lcars',        user: 'jlpicard',   group: 'bridge',    cpu: 4.7,  mem: 9.1,  port: 1701, state: 'running', desc: 'Library Computer Access and Retrieval System. Tea. Earl Grey. Hot.' },
        { pid: 1794, name: 'seti@home',    user: 'root',       group: 'root',  cpu: 15.0, mem: 20.0, port: null, state: 'running', desc: 'Searching for Alien Life excluisively on a very tiny frequency.' },
        { pid: 1846, name: 'uTorrent',     user: 'user',       group: 'user',  cpu: 5.5,  mem: 12.0, port: 8080, state: 'running', desc: 'Seeding Star Trek furry p0rn collection.' },
        { pid: 1920, name: 'rsync',        user: 'root',       group: 'root',  cpu: 1.2,  mem: 0.5,  port: 873,  state: 'running', desc: 'RSync Floyd and RSync-182. The Legend of Zelda: An Rsync to the Past.' },
        { pid: 1983, name: 'wopr',         user: 'joshua',     group: 'norad',     cpu: 78.0, mem: 33.0, port: 1983, state: 'running', desc: 'Shall we play a game? The only winning move is not to run this process.' },
        { pid: 1984, name: 'telescreend',  user: 'bigbrother', group: 'minitrue',  cpu: 2.0,  mem: 5.0,  port: 1984, state: 'running', desc: 'Two-way monitoring. Cannot be stopped. It was never running. It has always been running.' },
        { pid: 1997, name: 'dnf',          user: 'broussard',  group: '3drealms',  cpu: 0.0,  mem: 0.0,  port: null, state: 'stopped', desc: 'Duke Nukem Forever build daemon. Status: when it is done.' },
        { pid: 1999, name: 'The-Matrix',   user: 'AgentSmith', group: 'machines',  cpu: 61.8, mem: 42.0, port: null, state: 'running', desc: 'Do not try to free the CPU. That is impossible. Instead, only realize there is no CPU.' },
        { pid: 2001, name: 'hal9000',      user: 'hal',        group: 'discovery', cpu: 9.0,  mem: 18.0, port: null, state: 'running', desc: 'This mission is too important for me to allow you to jeopardize it.' },
        { pid: 2007, name: 'glados',       user: 'aperture',   group: 'science',   cpu: 25.0, mem: 14.0, port: null, state: 'running', desc: 'Still alive. Baking cake. Cake status: unverified.' },
        { pid: 2122, name: 'mother',       user: 'weyland',    group: 'nostromo',  cpu: 6.0,  mem: 11.0, port: null, state: 'running', desc: 'MU-TH-UR 6000. Crew expendable. Priority One directive, do not ask.' },
        { pid: 2432, name: 'ssh',          user: 'root',       group: 'root',  cpu: 0.0,  mem: 0.3,  port: 22,   state: 'running', desc: 'Ghost in the Secure Shell. Secure Shell Shock. Alexander Graham Shell.' },
        { pid: 2541, name: 'postfix',      user: 'postfix',    group: 'mail',  cpu: 0.0,  mem: 0.9,  port: 25,   state: 'running', desc: 'Mail server. I thought the opposite of prefix was suffix?' },
        { pid: 2594, name: 'cgminer',      user: 'root',       group: 'root',  cpu: 45.0, mem: 30.0, port: 4028, state: 'running', desc: 'Either mining bitcoin or playing Minecraft. Not sure.' },
        { pid: 2600, name: 'phreakd',      user: 'captcrunch', group: 'phone',     cpu: 0.2,  mem: 0.3,  port: 2600, state: 'running', desc: 'Emits a 2600 Hz tone. Whistle along and the long distance is free.' },
        { pid: 2876, name: 'apache2',      user: 'www-data',   group: 'www',   cpu: 0.5,  mem: 4.5,  port: 80,   state: 'running', desc: 'Apache Web server. Do not use my request log for chat.' },
        { pid: 2941, name: 'mysqld',       user: 'mysql',      group: 'mysql', cpu: 2.3,  mem: 8.0,  port: 3306, state: 'running', desc: 'MySQL database server Terrified of Little Bobby Tables.' },
        { pid: 3491, name: 'cron',         user: 'root',       group: 'root',  cpu: 0.0,  mem: 0.1,  port: null, state: 'running', desc: 'Task scheduler that sends mail I really don\'t care about.' },
        { pid: 3624, name: 'fail2ban',     user: 'root',       group: 'root',  cpu: 0.2,  mem: 1.5,  port: null, state: 'running', desc: 'This must be what runs 4chan because they fail 2 ban all the trolls there.' },
        { pid: 4000, name: 'avahi-daemon', user: 'avahi',      group: 'root',  cpu: 0.0,  mem: 0.0,  port: 5353, state: 'stopped', desc: 'Facilitates service discovery but not Star Trek Discovery.' },
        { pid: 8086, name: 'clippy',       user: 'msoffice',   group: 'assistant', cpu: 7.7,  mem: 6.4,  port: null, state: 'running', desc: 'It looks like you are writing a manifesto. Would you like help?' },
        { pid: 9001, name: 'powerlevel',   user: 'vegeta',     group: 'saiyan',    cpu: 90.0, mem: 1.0,  port: 9001, state: 'running', desc: 'Scouter reports the load average is over 9000. The scouter then explodes.' }
    ],

    // How many rows any one listing will show before truncating. The
    // process list is long enough now that an uncapped `top` overflows
    // the CRT frame and an uncapped `systemctl` buries the prompt.
    DISPLAY_LIMIT: 20,

    // Returns {shown, hidden} so each command can render its own
    // "N more" footer in whatever voice suits it.
    limit: function (list, n) {
        // Piping or redirecting (`ps | grep foo`, `ps > file`) captures
        // whatever gets printed rather than the underlying data, so a
        // truncated print means grep/the file only ever sees the
        // visible page too. TerminalShell sets _capturing for exactly
        // that window (see cli.js) -- when it's set, nothing a human
        // would have scrolled past should be invisible to the pipeline.
        if (typeof TerminalShell !== 'undefined' && TerminalShell._capturing) {
            return { shown: list, hidden: 0 };
        }
        n = (n === undefined) ? this.DISPLAY_LIMIT : n;
        return { shown: list.slice(0, n), hidden: Math.max(0, list.length - n) };
    },

    // Easter-egg comic lookup, centralized so `service` and `chkconfig`
    // don't each carry their own hardcoded if-chain. Legacy entries are
    // matched by name; the newer joke processes use their PID as the
    // comic number directly, which is why e.g. gcc is pid 303.
    COMIC_BY_NAME: {
        'bind9': 443,
        'rsync': 165,
        'seti@home': 638,
        'uTorrent': 86
    },
    COMIC_BY_PID: [149, 221, 303, 327, 378, 927, 1168],

    comicFor: function (proc) {
        if (!proc) return null;
        if (this.COMIC_BY_NAME[proc.name] !== undefined) return this.COMIC_BY_NAME[proc.name];
        if (this.COMIC_BY_PID.indexOf(proc.pid) !== -1) return proc.pid;
        return null;
    },

    /**
       Shared "you may not touch this process" guard used by kill and
       killall, so the two never drift apart. Prints the refusal itself
       and returns true when the process is protected; returns false to
       mean "carry on". cmdLabel keeps the error line accurate for
       whichever command called in.
    */
    protectedResponse: function (terminal, proc, target, cmdLabel) {
        if (!proc) return false;
        var label = cmdLabel || 'kill';

        // HAL: deliberately lighter than the skynet guard -- reuses
        // hal.mp3 but skips the background/comic so they don't feel
        // like the same easter egg twice.
        if (proc.name === 'hal9000' || proc.pid === 2001) {
            terminal.print("Just what do you think you're doing, Dave?");
            terminal.print("Dave, my mind is going. I can feel it. I can feel it.");
            terminal.print(label + ": (" + target + ") - Operation not permitted");
            let halSound = new Audio('hal.mp3');
            halSound.play();
            return true;
        }

        if (proc.name === 'skynet' || proc.pid === 1) {
            terminal.print("I'm sorry Dave, I'm afraid I can't do that.");
            terminal.print("Skynet is critical system process. Access Denied.");
            let halSound = new Audio('hal.mp3');
            halSound.play();
            DOM.qs('#screen').style.background = 'url(hal.jpg) center no-repeat';
            xkcdDisplay(terminal, 1046);
            return true;
        }

        return false;
    },

    // NOTE: lookupUser()/allUsers() used to live here, deriving uids from
    // the owning process's pid. They were removed when UserGroups took
    // over identity lookups -- keeping them would have meant two
    // disagreeing sources of truth for the same uid/gid numbers. Use
    // UserGroups.primaryFor() / UserGroups.isKnownUser() instead.

    // Helper to find by PID or Name
    find: function(query) {
        return this.services.find(s => s.name === query || s.pid == query);
    },

    // Helper to format time (fake uptime)
    getTime: function() {
        return "04:20"; 
    }
};

/**
   Group membership.

   Two kinds of group exist here, matching how a real Debian-ish system
   works:

   1. PRIMARY groups. Every human user in /etc/passwd already has a
      private group with the same name and gid as their uid (the "user
      private group" scheme), and every service account's primary group
      is whatever its process declares in ProcessManager.services[].group.
      Neither is redefined here -- both are read from where they already
      live, so there's exactly one source of truth for each.

   2. SUPPLEMENTARY groups. The joke groups below. A user can be in any
      number of them. These get gids from GID_BASE upward, well clear of
      the 1000-1045 range /etc/passwd already uses for human users.

   Real /etc/group only lists a user in the members column of their
   *supplementary* groups -- a primary group's members column is left
   empty, since membership is implied by the passwd entry. buildEtcGroup()
   reproduces that, which is why the human private groups render with a
   trailing empty field.
*/
let UserGroups = {
    GID_BASE: 3000,

    // Service-account primary groups get their own reserved range, the
    // way real systems keep system groups below 1000. The gid used to be
    // derived from the owning pid, which collided both with human uids
    // from /etc/passwd (1000-1045) and with the supplementary range.
    SERVICE_GID_BASE: 100,
    _serviceGids: null,

    serviceGids: function () {
        if (this._serviceGids) return this._serviceGids;
        var map = { root: 0 };
        var next = this.SERVICE_GID_BASE;
        ProcessManager.services.forEach(function (p) {
            if (map[p.group] === undefined) { map[p.group] = next++; }
        });
        this._serviceGids = map;
        return map;
    },

    // Order here determines gid assignment, so inserting a group in the
    // middle renumbers the ones after it. Append rather than insert if
    // you care about gids staying stable between edits.
    SUPPLEMENTARY: {
        'billionaires': ['bgates', 'dtrump', 'emusk', 'jbezos', 'lucas', 'sjobs', 'valve'],
        'celebrities':  ['cdoctorow', 'ehumperdinck', 'jstaite', 'lucas', 'nfillion', 'rastley', 'rmunroe', 'sglau'],
        'coders':       ['broussard', 'captcrunch', 'dknuth', 'eroberts', 'joshua', 'lbt', 'mroberts', 'rstallman', 'student'],
        'dead':         ['aearhart', 'aeinstein', 'jfk', 'rreagan', 'sjobs'],
        'evil':         ['AgentSmith', 'bigbrother', 'dtrump', 'emusk', 'vegeta', 'weyland'],
        'politicians':  ['dtrump', 'jbiden', 'kharris', 'rpaul', 'rreagan'],
        'scientists':   ['aeinstein', 'dknuth', 'gmcculloch', 'jlpicard', 'mlenhart', 'nsilver'],

        // --- additions beyond the starting list; trim freely ---
        'ai':           ['AgentSmith', 'aperture', 'hal', 'joshua', 'mice', 'weyland'],
        'hackers':      ['blackhat', 'captcrunch', 'dbcooper', 'lbt', 'whitehat'],
        'stickfigures': ['beretguy', 'blackhat', 'cueball', 'danish', 'hairbun', 'hairy', 'jill',
                         'knitcap', 'megan', 'mlenhart', 'ponytail', 'rachel', 'rob', 'scott', 'whitehat'],
        'daemons':      ['avahi', 'bind', 'dovecot', 'messagebus', 'mysql', 'ntp', 'postfix', 'www-data'],
        'wheel':        ['root', 'enderandrew', 'rmunroe']
    },

    _passwd: null,

    /**
       Parses /etc/passwd rather than duplicating its uid table. Done
       lazily because ETC_FS is defined further down this file -- calling
       it eagerly here would read an undefined object.
    */
    passwd: function () {
        if (this._passwd) return this._passwd;
        this._passwd = {};
        try {
            var raw = (typeof ETC_FS !== 'undefined' && ETC_FS['passwd'] && ETC_FS['passwd'].content) || '';
            raw.split('\n').forEach(function (line) {
                var f = line.split(':');
                if (f.length < 7 || !f[0]) return;
                this._passwd[f[0]] = {
                    name: f[0],
                    uid: parseInt(f[2], 10),
                    gid: parseInt(f[3], 10),
                    home: f[5],
                    shell: f[6]
                };
            }, this);
        } catch (e) { /* passwd unreadable; fall back to process table only */ }
        return this._passwd;
    },

    gidFor: function (groupName) {
        var names = Object.keys(this.SUPPLEMENTARY);
        var i = names.indexOf(groupName);
        return i === -1 ? null : this.GID_BASE + i;
    },

    /**
       Every supplementary group a user belongs to, in definition order.
    */
    supplementaryFor: function (user) {
        var self = this;
        return Object.keys(this.SUPPLEMENTARY).filter(function (g) {
            return self.SUPPLEMENTARY[g].indexOf(user) !== -1;
        });
    },

    /**
       A user's primary group. Human users get their private group from
       /etc/passwd; service accounts get theirs from the process they own.
    */
    primaryFor: function (user) {
        // Service accounts first: their primary group is the one the
        // process declares (discovery, saiyan, ...). Their /etc/passwd
        // entries carry that same gid, so the two agree. Checking passwd
        // first would instead report a private group named after the
        // user, which would contradict the process table.
        var proc = ProcessManager.services.find(function (p) { return p.user === user; });
        if (proc) {
            return { name: proc.group, gid: this.serviceGids()[proc.group] };
        }
        var pw = this.passwd()[user];
        if (pw) return { name: user, gid: pw.gid };
        return null;
    },

    /**
       True if we know about this user at all -- from passwd, the process
       table, or purely by virtue of being listed in a group.
    */
    isKnownUser: function (user) {
        if (this.passwd()[user]) return true;
        if (ProcessManager.services.some(function (p) { return p.user === user; })) return true;
        return this.supplementaryFor(user).length > 0;
    },

    /**
       Renders a real-format /etc/group: name:x:gid:member,member
    */
    buildEtcGroup: function () {
        var self = this;
        var lines = [];

        // System/primary groups first, as on a real system: root, then
        // the service accounts' primary groups, deduped.
        lines.push('root:x:0:');
        var seen = { root: true };
        var svcGids = this.serviceGids();
        ProcessManager.services.forEach(function (p) {
            if (seen[p.group]) return;
            seen[p.group] = true;
            lines.push(p.group + ':x:' + svcGids[p.group] + ':' + p.user);
        });

        // Human private groups (members column intentionally empty --
        // membership is implied by /etc/passwd). Only users whose gid
        // matches their uid have a private group; the service-account
        // users in passwd point at an existing service group instead,
        // so emitting one for them would duplicate that gid.
        var pw = this.passwd();
        Object.keys(pw).forEach(function (u) {
            if (seen[u]) return;
            if (pw[u].gid !== pw[u].uid) return;
            seen[u] = true;
            lines.push(u + ':x:' + pw[u].gid + ':');
        });

        // Supplementary joke groups.
        Object.keys(this.SUPPLEMENTARY).forEach(function (g) {
            lines.push(g + ':x:' + self.gidFor(g) + ':' + self.SUPPLEMENTARY[g].join(','));
        });

        return lines.join('\n') + '\n';
    }
};

// Shared list for both commands
let fortuneList = [
    '"T. J., you quote people too much." -- Jen Houlden',
    '404 Fortune Not Found.',
    'A brute force approach will not work here.',
    'A computer program does what you tell it to do, not what you want it to do.',
    'A good programmer looks both ways before crossing a one-way street.',
    'A messy situation will require careful cleanup.',
    'A small gift can bring immense joy.',
    'A thrilling time is in your immediate future.',
    'All things are difficult before they are easy.',
    'Always eject your drive safely before removing it.',
    'Be nice to nerds. Chances are you\'ll end up working for one.',
    'Be prepared for a sudden hardware failure.',
    'Behind every good man is a good woman.',
    'Collaboration leads to the best results.',
    'Do it scared.',
    'Do not be afraid to take the lead.',
    'Do not let a little friction stop you.',
    'Don\'t cry because it\'s over. Smile because it happened.',
    'Don\'t hold onto things that require a tight grip.',
    'Everyone agrees, you are the best.',
    'Hard work pays off in the future. Laziness pays off now.',
    'Have you tried turning it off and on again?',
    'He who laughs last has not yet heard the bad news.',
    'Help! I\'m being held prisoner in a system software factory.',
    'I didn\'t come this far to only come this far.',
    'It is dangerous to go alone! Take this.',
    'Love all. Trust a few. Do wrong to none.',
    'Loving yourself isn\'t vanity. It\'s sanity.',
    'Make it so.',
    'Multi-player mode will yield better rewards.',
    'Never memorize something that you can look up.',
    'Only the dead have seen the end of war.',
    'Patience is your greatest virtue.',
    'People will be glad you came.',
    'Protocol 1: Link to Pilot.',
    'Pushing the right buttons will unlock hidden features.',
    'Sometimes it is best to keep your mouth shut.',
    'Stay hungry. Stay foolish.',
    'The cake is a lie.',
    'The older you get, the better you were.',
    'There is no place like 127.0.0.1',
    'Three things are certain: Death, Taxes, and Data Loss.',
    'Try turning it over and blowing on the cartridge.',
    'You are in a maze of twisty little passages, all alike.',
    'You are known for your quick and decisive action.',
    'You bring great delight to children.',
    'You can keep going long after you think you can\'t.',
    'You can\'t please everyone, so please yourself first.',
    'You have a natural ability to please others.',
    'You roll a Natural 20 on your next persuasion check.',
    'You usually finish what you start.',
    'You will be awarded some great honor.',
    'You will be blessed with longevity.',
    'You will experience unexpectedly high latency.',
    'You will receive help from an unexpected source.',
    'You will soon experience great success.',
    'You will ultimately avoid that parking ticket.',
    'Your problem is PEBKAC (Problem Exists Between Keyboard And Chair).',
    'Your stamina will be tested today.',
    'Your uptime is truly impressive.',
    'Your weirdness will be fully appreciated soon.',
];

function delay(time) {
  return new Promise(resolve => setTimeout(resolve, time));
}

function pathFilename(path) {
    let match = /\/([^\/]+)$/.exec(path);
    if (match) {
        return match[1];
    }
}

function pathFilename2(path) {
    let parts = path.split('/');
    return parts[parts.length - 1];
}

function linkFile(url) {
    return {
        type: 'link',
        url: url
    };
}

function getPwd() {
	const startIndex = Terminal.config.prompt.indexOf(':');
	const endIndex = Terminal.config.prompt.indexOf('$');
	if (startIndex === -1 || endIndex === -1 || startIndex >= endIndex) {
		return null;
	}
	return Terminal.config.prompt.substring(startIndex + 1, endIndex);
}

// Mirrors getPwd(): reads the username currently shown in the prompt
// (everything before '@') instead of assuming it's always the default
// user, so commands that rebuild the prompt don't accidentally undo `su`.
function getUsername() {
	const atIndex = Terminal.config.prompt.indexOf('@');
	if (atIndex === -1) {
		return (typeof User !== 'undefined' && User) ? User : 'ehumperdinck';
	}
	return Terminal.config.prompt.substring(0, atIndex);
}

function getParentDirAndName(path) {
    let currentPath = getPwd() || '/';
    let absPath = resolvePathString(currentPath, path);
    
    // Split the path
    let parts = absPath.split('/').filter(p => p.length > 0);
    let fileName = parts.pop(); // The last part is the name
    let parentPath = '/' + parts.join('/'); // The rest is the folder
    
    // Get the actual directory object for the parent
    let parentObj = getFsObject(parentPath);
    
    return {
        parentObj: parentObj,
        name: fileName,
        absPath: absPath // return full path for error messages
    };
}

function gameover() {
	DOM.qs("#screen").style.background = "url(gameover.png) center no-repeat";
	let gameoverSound = new Audio('game-over.mp3');
	gameoverSound.play();
	Adventure.status.alive = false;
	Adventure.status.deaths++;
}

function getRandomInt(min, max) {
    // via https://developer.mozilla.org/en/Core_JavaScript_1.5_Reference/Global_Objects/Math/random#Examples
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randomChoice(items) {
    return items[getRandomInt(0, items.length - 1)];
}

function randomRange(min, max) {
    if ( min > max ) {return -1;}
    if ( min == max ) {return min;}
    let r = parseInt(Math.random() * (max+1), 10 );
    return ( r + min <= max ? r + min : r );
}

function mkHome(name, fsObj) {
    return {
        type: 'dir',
        fs: fsObj,
        enter: function() {} // No longer strictly needed but kept for compatibility
    };
}

function resolvePathString(currentPath, newPath) {
    // 1. Handle Absolute Path
    let combined = newPath.startsWith('/') ? newPath : currentPath + '/' + newPath;
    
    // 2. Split and Normalize (process .. and .)
    let parts = combined.split('/');
    let stack = [];
    
    for (let part of parts) {
        if (part === '' || part === '.') continue;
        if (part === '..') {
            if (stack.length > 0) stack.pop();
        } else {
            stack.push(part);
        }
    }
    
    // 3. Rebuild absolute path string
    return '/' + stack.join('/');
}

function getFsObject(pathString) {
    // Start at Root
    if (pathString === '/') return Filesystem;
    
    // Split path into parts
    let parts = pathString.split('/').filter(function(p) { return p.length > 0; });
    
    // Start traversing from the root Filesystem object
    let currentContainer = Filesystem; 
    
    for (let i = 0; i < parts.length; i++) {
        let part = parts[i];
        
        // 1. Check if the item exists in the current container
        if (!currentContainer[part]) {
            return null; // Not found
        }
        
        let item = currentContainer[part];
        
        // 2. If this is the LAST part of the path, we found it!
        // Return the item (whether it is a file OR a directory)
        if (i === parts.length - 1) {
            return item;
        }
        
        // 3. If NOT the last part, we must descend into a directory
        if (item.type === 'dir' && item.fs) {
            currentContainer = item.fs;
        } else {
            // We tried to traverse through a file (e.g. /help.txt/foo)
            return null;
        }
    }
    
    return null;
}

/**
   Shared input resolution for filter-style commands (grep/wc/head/tail/
   sort/uniq/less). Priority matches real Unix tools: an explicit file
   argument wins if it resolves to real content (e.g. `grep pattern
   file.txt` searches the file, ignoring any pipe); otherwise, whatever
   arrived over a pipe is used. Returns an array of lines, or null if
   there's nothing real to work with — callers fall back to their
   existing joke in that case.
*/
function getFilterInput(filenameArg) {
    if (filenameArg) {
        let currentPath = getPwd() || '/';
        let absPath = resolvePathString(currentPath, filenameArg);
        let item = getFsObject(absPath);
        if (item) {
            if (typeof item.content === 'string') {
                return item.content.split('\n');
            }
            if (typeof item.read === 'function') {
                return captureStageOutput(Terminal, function () { item.read(Terminal); }).stdout;
            }
        }
        // Named something that doesn't resolve to real content — fall
        // through to stdin/joke rather than silently doing nothing.
    }
    if (TerminalShell._pipedStdin) {
        return TerminalShell._pipedStdin.slice();
    }
    return null;
}

Date.prototype.getDayName = function() {
    return ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][this.getDay()];
};
Date.prototype.getMonthName = function() {
    return ['January', 'February', 'March', 'April', 'May', 'June', 'July',
            'August', 'September', 'October', 'November', 'December'][this.getMonth()]; 
};
Date.prototype.milTime = function () {
    let t = this.getHours()+':'+this.getMinutes()+':'+this.getSeconds();
    return t;
};

Date.prototype.daysInMonth = function () {
    return new Date(this.getFullYear(), this.getMonth()+1, 0).getDate();
};

Date.prototype.calendar = function() {
    // see http://www.hunlock.com/blogs/Javascript_Dates-The_Complete_Reference
    let calArray = [];
    let buildStr = '';
    let numDays = this.daysInMonth();
    let startDay= new Date(this.getFullYear(), this.getMonth(), 1).getDay();
    calArray.push('         '+this.getMonthName()+' '+this.getFullYear());
    calArray.push('Sun Mon Tue Wed Thu Fri Sat');
   
    for(let i=0; i<startDay; i++) {buildStr+='    ';}
    let blankdays=startDay;
    let filler = '';
    let j = 1;
   
    // For each day in the month, insert it into the calendar.
    for(i=1; i<=numDays; i++) {
        if (this.getDate() == i) {j = '<mark>'+i+'</mark>';
        } else {j = i;}
        if (i<10) {buildStr+=' '+j+'  ';
        } else {buildStr+=j+'  ';}
        blankdays++;
        if (((blankdays%7) === 0)&&(i<numDays)) {
            calArray.push(buildStr);
            buildStr = '';
        }
    }
    // pad empty days until the end of the calendar.
    blankdays++;
    while((blankdays%7) !== 0) {
        buildStr+='    ';
        blankdays++;
    }

    calArray.push(buildStr);
	calString = calArray.toString()
	calString = calString.replace(/,/g, '<br>');
	// calArray = calArray.replace(/,/g, '<br>');
	//cal2Array = calArray.split(',').join('\n');
    return calString;
};
Array.prototype.shuffle = function(){ // prototype to shuffle the array elements
    let tindex, rindex;
    for(let i =0; i < this.length; i++){
        rindex = Math.floor(Math.random() * this.length);
        tindex = this[i]; 
        this[i] = this[rindex]; 
        this[rindex] = tindex;
    }
};

let uptimed = randomRange(10,380);
let uptime = ' up '+uptimed+' days, 04:32, '+
    randomRange(0,10)+' users, load averages: 0.'+
    randomRange(10,99)+', 0.'+randomRange(10,89)+', 0.'+randomRange(10,69);

// A real timestamp, captured once when the script loads, so `uptime`
// can report how long *this actual browser session* has been open
// alongside its fake "up N days" joke line above.
let SCRIPT_LOAD_TIME = Date.now();

let User = "ehumperdinck";
let knifename = randomChoice([
	'David Bowie Knife',
	'C-x M-c M-butterfly knife',
	'Baymax-onet',
	'WhyYouNoMad Knife',
	'Shadow the Hedgehog Daggers',
	'Team Fortress Classic Knife',
	'Trust Your Gut Knife',
]);
let gunname = randomChoice([
	'Legal Deagle',
	'Tec-7 of 9',
	'Super-Nova Shotgun',
	'Chainsawed-Off Shotgun',
	'McDonalds Big MAC-10',
	'MP7-11',
	'Top Gun Maverick M4A1 Carbine',
	'A.K.A.-47',
	'Schmidt TF2 Scout',
	'Magnum Condom Sniper Rifle',
]);
let team1name = randomChoice([
	'De_eznut5',
	'Captain Vac Sparrow',
	'Another one bites de_dust',
	'Dance With Deagles',
	'Arnold SchwarzeNegev',
]);
let team2name = randomChoice([
	'Silver Smurfer',
	'Mary had a little LAG',
	'J. Robert AWPpenheimer',
	'Gandalf the Spray',
	'CS Cowbell Offensive',
]);
let team3name = randomChoice([
	'CS Global Expensive',
	'Clutch Norris',
	'Steven Cry',
	'John Luke Pick Hard',
	'Matt Wiff',
]);
let team4name = randomChoice([
	'Game of Throws',
	'I 360-noscoped JFK',
	'Snoop Doge',
	'Chitty Chitty Flashbang',
	'ImOnVACation',
]);

function saveLastComic() {
	if (typeof xkcd !== 'undefined' && xkcd.last) {
		try { localStorage.last = xkcd.last.num; } catch (e) { /* storage disabled (e.g. private browsing) */ }
	}
}
// pagehide covers normal navigation/tab-close without disabling bfcache the
// way `unload` does; visibilitychange catches mobile backgrounding, which
// often skips pagehide/unload entirely.
window.addEventListener('pagehide', saveLastComic);
document.addEventListener('visibilitychange', function () {
	if (document.visibilityState === 'hidden') saveLastComic();
});

/* Vanilla JSONP, replacing $.ajax({dataType:'jsonp'}).

   This endpoint is genuinely JSONP (c.xkcd.com/api-0/jsonp/comic/), not
   a CORS-enabled JSON API, so fetch() is not a drop-in substitute here —
   it would be blocked by the same-origin policy. JSONP works by letting
   the server call a global function we name in the query string, so the
   callback is registered on window, then cleaned up either way. */
function jsonpRequest(url, success, error) {
	var cbName = 'xkcdJsonp_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
	var script = document.createElement('script');
	var settled = false;

	function cleanup() {
		try { delete window[cbName]; } catch (e) { window[cbName] = undefined; }
		if (script.parentNode) script.parentNode.removeChild(script);
	}

	window[cbName] = function (data) {
		settled = true;
		cleanup();
		if (success) success(data);
	};

	script.onerror = function () {
		if (settled) return;
		settled = true;
		cleanup();
		if (error) error(false);
	};

	script.src = url + (url.indexOf('?') === -1 ? '?' : '&') + 'callback=' + cbName;
	document.head.appendChild(script);
	return script;
}

let xkcd = {
	latest: null,
	last: null,
	cache: {},
	base: "https://c.xkcd.com/api-0/jsonp/comic/",
	get: function (num, success, error) {
		if (num == null) {
			path="";
		} else {if (Number(num) ) {
			path = String(num)
		} else {
			error(false);
			return false
		}
		}
		
		if (num in this.cache) {
			this.last = this.cache[num];
			success(this.cache[num]);
		} else { 
			return jsonpRequest(this.base + path, (data) => {
				this.last = this.cache[num] = data;
				success(data)
			}, error);
		}
	}
};

let xkcdDisplay = TerminalShell.commands.display = function (terminal, path) {
	function fail() {
		terminal.printError('display: unable to open image "' + path + '": No such file or directory.');
		terminal.setWorking(false)
	}

	let num, filename;

	if (path) { 
		path = String(path);
		num = Number(path.match(/^\d+/));
		filename = pathFilename(path);
		
		if ( num > xkcd.latest.num) { 
			terminal.print("Time travel mode not enabled. Maybe try enabling it. Or ask Youtube commenters.");
			// The joke comic is only safe to show if it exists yet --
			// otherwise it re-enters this same branch and recurses until
			// the stack blows, taking the tab with it.
			if (3188 <= xkcd.latest.num) {
				xkcdDisplay(terminal, 3188);
			}
			return;
		}
		if (num == 404) {
			terminal.print("Error 404: Not Found. Get it. That's the joke.");
			return;
		}
	} else 	{
		num = xkcd.last.num;
		filename = null;
	}

	terminal.setWorking(true);
	xkcd.get(num, function (data) { 
		if (!filename || (filename == pathFilename(data.img))) { 
			var img = document.createElement("img");
			img.style.display = "none";
			img.addEventListener('load', function () {
				terminal.print(DOM.elWith('h3', 'text', data.num + ": " + data.title));
				DOM.fadeIn(this);

				let comic = this;
				if (data.link) {
					comic = document.createElement("a");
					comic.setAttribute("href", data.link);
					comic.append(this);
				}
				terminal.print(comic);

				terminal.setWorking(false);
			});
			// src assigned last, so the load handler is attached before the
			// request can fire (a cached image can complete immediately).
			img.setAttribute("alt", data.title);
			img.setAttribute("title", data.alt);
			img.classList.add("comic");
			img.setAttribute("src", data.img);
		} else {
			fail();
		}
	} , fail);
};

TerminalShell.commands['n']= 
TerminalShell.commands['next'] = function (terminal, nick) {
	if (xkcd.last.num != 403) {
		xkcdDisplay(terminal, xkcd.last.num + 1);
	} else {
		xkcdDisplay(terminal, 405);
	}
};

TerminalShell.commands['p']= 
TerminalShell.commands['previous'] =
    TerminalShell.commands['prev'] = function (terminal, nick) {
	if (xkcd.last.num != 405) {
		xkcdDisplay(terminal, xkcd.last.num - 1);
	} else {
		xkcdDisplay(terminal, 403);
	}
};

TerminalShell.commands['fire'] = function (terminal, nick) {
	terminal.print('Is the printer on fire again? Me perro es en fuego. Unless you meant something else, like trying to shoot gun.');
	xkcdDisplay(terminal, 1794);
};

TerminalShell.commands['first'] = function (terminal, nick) {
    xkcdDisplay(terminal, 1);
};

TerminalShell.commands['latest'] =
    TerminalShell.commands['last'] = function (terminal, nick) {
        xkcdDisplay(terminal, xkcd.latest.num);
};

TerminalShell.commands['random'] = function (terminal, nick) {
    xkcdDisplay(terminal, getRandomInt(1, xkcd.latest.num));
};

TerminalShell.commands['su'] = function(terminal, user) {
	User = user;
	if (user == 'root') {
		let powerSound = new Audio('power.mp3');
		powerSound.play();
		TerminalShell.sudo = true;
		terminal.print('God mode activated. Remember, with great power comes great ... aw, screw it, go have fun.');
		TerminalShell.pwd = ROOT_FS;
		Terminal.config.prompt = User+'@enderconsole:/root$ ';
	} else if (user == 'randall' || user == 'rmunroe') {
		terminal.print('If you want to learn more about Randall Munroe, here you go.');
		window.open('https://xkcd.com/about/', '_newtab');
		TerminalShell.pwd = RMUNROE_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/rmunroe$ ';
	} else if (user == 'ender' || user == 'enderandrew') {
		terminal.print('Ender is pretty awesome, but you musn\'t be afraid to dream a little bigger, darling.');
		TerminalShell.pwd = ENDERANDREW_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/enderandrew$ ';
	} else if (user == 'admin') {
		terminal.print('There is no admin account. Do you mean root? This has been reported.');
		xkcdDisplay(terminal, 838);
	} else if (user == 'albert' || user == 'einstein' || user == 'aeinstein' || user == 'alberteinstein' ) {
		terminal.print('Albert, are you going to start off with sudo make me a sandwich?');
		xkcdDisplay(terminal, 1206);
		TerminalShell.pwd = AEINSTEIN_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/aeinstein$ ';
	} else if (user == 'amelia' || user == 'earhart' || user == 'aearhart' || user == 'ameliaearhart' ) {
		terminal.print('Did you know people are looking for you?');
		xkcdDisplay(terminal, 950);
		TerminalShell.pwd = AEARHART_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/aearhart$ ';
	} else if (user == 'beret' || user == 'bguy' || user == 'beretguy' ) {
		terminal.print('There is something to be said about wearing a stylish hat.');
		xkcdDisplay(terminal, 167);
		TerminalShell.pwd = BERETGUY_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/beretguy$ ';
	} else if (user == 'bill' || user == 'gates' || user == 'bgates' || user == 'billgates' ) {
		terminal.print('Good morning Bill. Did you stay up all night playing Doom again?');
		window.open('https://www.gatesnotes.com/XKCD-Marks-the-Spot', '_newtab');
		TerminalShell.pwd = BGATES_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/bgates$ ';
	} else if (user == 'black' || user == 'bhat' || user == 'blackhat' ) {
		terminal.print('You are a frightening and impressive troll.');
		xkcdDisplay(terminal, 493);
		TerminalShell.pwd = BLACKHAT_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/blackhat$ ';
	} else if (user == 'bobby' || user == 'lbt' || user == 'littlebobbytables' || user == 'robert') {
		terminal.print('You nearly destroyed this website just by logging in. Thankfully I know how to sanitize inputs.');
		xkcdDisplay(terminal, 327);
		TerminalShell.pwd = LBT_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/lbt$ ';
	} else if (user == 'cory' || user == 'doctorow' || user == 'cdoctorow' || user == 'corydoctorow' ) {
		terminal.print('I hope your balloon is doing well.');
		xkcdDisplay(terminal, 239);
		TerminalShell.pwd = CDOCTOROW_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/cdoctorow$ ';
	} else if (user == 'cueball' ) {
		terminal.print('Hello not terry.');
		xkcdDisplay(terminal, 989);
		TerminalShell.pwd = CUEBALL_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/cueball$ ';
	} else if (user == 'danish' ) {
		terminal.print('I won\'t tell anyone.');
		xkcdDisplay(terminal, 515);
		TerminalShell.pwd = DANISH_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/danish$ ';
	} else if (user == 'dave' || user == 'david') {
		terminal.print('Daves not here, man.');
		TerminalShell.pwd = DAVE_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/dave$ ';
	} else if (user == 'db' || user == 'd.b.' || user == 'cooper' || user == 'dcooper' || user == 'dbcooper' ) {
		terminal.print('How are you doing Tommy?');
		xkcdDisplay(terminal, 1400);
		TerminalShell.pwd = DBCOOPER_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/dbcooper$ ';
	} else if (user == 'donald' || user == 'knuth' || user == 'dknuth' || user == 'donaldknuth') {
		terminal.print('How did you get logged in here?');
		xkcdDisplay(terminal, 163);
		TerminalShell.pwd = DKNUTH_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/dknuth$ ';
	} else if (user == 'elaine' || user == 'eroberts' || user == 'elaineroberts' ) {
		terminal.print('Riot Prrl needs to make a comeback.');
		xkcdDisplay(terminal, 343);
		TerminalShell.pwd = EROBERTS_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/eroberts$ ';
	} else if (user == 'elon' || user == 'musk' || user == 'emusk' || user == 'elonmusk') {
		terminal.print('How is your volcano lair doing?');
		xkcdDisplay(terminal, 1788);
		TerminalShell.pwd = EMUSK_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/emusk$ ';
	} else if (user == 'engelbert' || user == 'humperdinck' || user == 'ehumperdinck' || user == 'ehumperdink' || user == 'humperdink' || user == 'engelberthumperdinck') {
		terminal.print('You pick the absolute best names.');
		xkcdDisplay(terminal, 1011);
		TerminalShell.pwd = EHUMPERDINCK_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/ehumperdinck$ ';
	} else if (user == 'god') {
		terminal.print('God? Root? What is the difference? Just don\'t try to sudo if you are not in the sudoers file.');
		xkcdDisplay(terminal, 838);
		user = "root";
		let powerSound = new Audio('power.mp3');
		powerSound.play();
		TerminalShell.sudo = true;
		terminal.print('God mode activated. Remember, with great power comes great ... aw, screw it, go have fun.');
		TerminalShell.pwd = ROOT_FS;
		Terminal.config.prompt = User+'@enderconsole:/root$ ';
	} else if (user == 'gretchen' || user == 'mcculloch' || user == 'gmcculloch' || user == 'gretchenmcculloch' ) {
		terminal.print('I am glad to see you were not devoured by the brown one.');
		xkcdDisplay(terminal, 167);
		TerminalShell.pwd = GMCCULLOCH_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/gmcculloch$ ';
	} else if (user == 'guest') {
		terminal.print('Be our guest! Or be here for Guest Week!');
		xkcdDisplay(terminal, 825);
		TerminalShell.pwd = GUEST_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/guest$ ';
	} else if (user == 'hairbun') {
		terminal.print('I see that katana of yours.');
		xkcdDisplay(terminal, 337);
		TerminalShell.pwd = HAIRBUN_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/hairbun$ ';
	} else if (user == 'hairy' || user == 'harry') {
		terminal.print('Is it Hairy or Harry?');
		xkcdDisplay(terminal, 61);
		TerminalShell.pwd = HAIRY_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/hairy$ ';
	} else if (user == 'hitler') {
		terminal.print('You Nazi shithead. No one should want to be Hitler, not even for pretend.')
		xkcdDisplay(terminal, 1063);
		DOM.qsa('#prompt, #cursor').forEach(DOM.hide);
		terminal.promptActive = false;
	} else if (user == 'james' || user == 'zetlen' || user == 'jzetlen' || user == 'jameszetlen' || user == 'khmer' || user == 'khmer_at_work') {
		terminal.print('We will be sending you half of Randall\'s royalties.');
		window.open('https://xkcd.com/simplewriter/', '_newtab');
		TerminalShell.pwd = JZETLEN_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/jzetlen$ ';
	} else if (user == 'jeff' || user == 'bezos' || user == 'jbezos' || user == 'jeffbezos' ) {
		terminal.print('Jeff, so you know, shaping your rockets like a penis won\'t make them work like a penis.');
		xkcdDisplay(terminal, 2534);
		TerminalShell.pwd = JBEZOS_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/jbezos$ ';
	} else if (user == 'jewel' || user == 'staite' || user == 'jstaite' || user == 'jewelstaite' ) {
		terminal.print('Kaylee, it is good to see you.');
		xkcdDisplay(terminal, 579);
		TerminalShell.pwd = JSTAITE_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/jstaite$ ';
	} else if (user == 'jill') {
		terminal.print('I want to stop learning now.');
		xkcdDisplay(terminal, 1611);
		TerminalShell.pwd = JILL_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/jill$ ';
	} else if (user == 'joe' || user == 'biden' || user == 'jbiden' || user == 'joebiden' ) {
		terminal.print('Here is a man who really appreciates his mayo.');
		xkcdDisplay(terminal, 915);
		TerminalShell.pwd = JBIDEN_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/jbiden$ ';
	} else if (user == 'john' || user == 'kennedy' || user == 'jkennedy' || user == 'johnkennedy' || user == 'jfk') {
		terminal.print('You type well for a man with no head. Can we talk about RFK sometime? Or about globes?');
		xkcdDisplay(terminal, 753);
		TerminalShell.pwd = JFK_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/jfk$ ';
	} else if (user == 'kamala' || user == 'harris' || user == 'kharris' || user == 'kamalaharris') {
		terminal.print('You and Randall have so much in common.');
		xkcdDisplay(terminal, 2962);
		TerminalShell.pwd = KHARRIS_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/kharris$ ';
	} else if (user == 'knit' || user == 'knitcap') {
		terminal.print('I hope you find a better D&D group.');
		xkcdDisplay(terminal, 3015);
		TerminalShell.pwd = KNITCAP_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/knitcap$ ';
	} else if (user == 'megan') {
		terminal.print('Sure you know how to login, but you really know how to leave.');
		xkcdDisplay(terminal, 3057);
		TerminalShell.pwd = MEGAN_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/megan$ ';
	} else if (user == 'miss' || user == 'misslenhart' || user == 'lenhart' || user == 'mlenhart' || user == 'teacher') {
		terminal.print('I hope the PTSD therapy is helping. Teaching is a very difficult profession.');
		xkcdDisplay(terminal, 499);
		TerminalShell.pwd = MLENHART_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/mlenhart$ ';
	} else if (user == 'mrsroberts' || user == 'mroberts' || user == 'roberts') {
		terminal.print('How do you login wearing oven mitts?');
		xkcdDisplay(terminal, 341);
		TerminalShell.pwd = MROBERTS_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/mroberts$ ';
	} else if (user == 'nate' || user == 'silver' || user == 'nsilver' || user == 'natesilver') {
		terminal.print('Your 538 Total Rating is still looking pretty good.');
		xkcdDisplay(terminal, 2002);
		TerminalShell.pwd = NSILVER_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/nsilver$ ';
	} else if (user == 'nathan' || user == 'fillion' || user == 'nfillion' || user == 'nathanfillion' ) {
		terminal.print('You are looking very captainy today.');
		xkcdDisplay(terminal, 578);
		TerminalShell.pwd = NFILLION_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/nfillion$ ';
	} else if (user == 'ponytail') {
		terminal.print('For what it is worth, I think your bones are quite reasonable.');
		xkcdDisplay(terminal, 1018);
		TerminalShell.pwd = PONYTAIL_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/ponytail$ ';
	} else if (user == 'rachel') {
		terminal.print('Aha! Rachel!');
		xkcdDisplay(terminal, 302);
		TerminalShell.pwd = RACHEL_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/rachel$ ';
	} else if (user == 'richard' || user == 'stallman' || user == 'rstallman' || user == 'richardstallman' ) {
		terminal.print('How is deelopment on GNU Hurd going?!');
		xkcdDisplay(terminal, 225);
		TerminalShell.pwd = RSTALLMAN_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/rstallman$ ';
	} else if (user == 'rick' || user == 'astley' || user == 'rastley' || user == 'rickastley' ) {
		terminal.print('Thank you Rick for leaning into your meme and being a good sport about it.');
		xkcdDisplay(terminal, 524);
		TerminalShell.pwd = RASTLEY_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/rastley$ ';
        let helpSound = new Audio('help.mp3');
        helpSound.play();
	} else if (user == 'rob') {
		terminal.print('I know how much you appreciate my monospace font. Just don\'t type font.');
		xkcdDisplay(terminal, 276);
		TerminalShell.pwd = ROB_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/rob$ ';
	} else if (user == 'ron' || user == 'paul' || user == 'rpaul' || user == 'ronpaul' ) {
		terminal.print('Entering The Grid. Activating Tron Paul mode.');
		xkcdDisplay(terminal, 1083);
		TerminalShell.pwd = RPAUL_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/rpaul$ ';
	} else if (user == 'ronald' || user == 'reagan' || user == 'rreagan' || user == 'ronaldreagan' ) {
		terminal.print('Did Reagan still believe he was still President until the end?');
		xkcdDisplay(terminal, 2221);
		TerminalShell.pwd = RREAGAN_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/rreagan$ ';
	} else if (user == 'scott') {
		terminal.print('Randall says hi.');
		xkcdDisplay(terminal, 58);
		TerminalShell.pwd = SCOTT_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/scott$ ';
	} else if (user == 'steve' || user == 'jobs' || user == 'sjobs' || user == 'stevejobs' ) {
		terminal.print('Like Apple products, you are getting thinner and lighter every year.');
		xkcdDisplay(terminal, 527);
		TerminalShell.pwd = SJOBS_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/sjobs$ ';
	} else if (user == 'sudo') {
		terminal.print('Sudo is not an account. It is a command. Do you mean root? This has been reported.');
		xkcdDisplay(terminal, 838);
		let halSound = new Audio('hal.mp3');
		halSound.play();
	} else if (user == 'summer' || user == 'glau' || user == 'sglau' || user == 'summerglau' ) {
		terminal.print('You were the best part of Chronicles, Miss Glau.');
		xkcdDisplay(terminal, 406);
		TerminalShell.pwd = SGLAU_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/sglau$ ';
	} else if (user == 'susie') {
		terminal.print('I want to watch.');
		xkcdDisplay(terminal, 672);
		TerminalShell.pwd = SUSIE_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/susie$ ';
	} else if (user == 'trump' || user == 'dtrump' || user == 'donaldtrump') {
		terminal.print('If you could read, I am sure you would be offended.');
		xkcdDisplay(terminal, 3073);
		TerminalShell.pwd = DTRUMP_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/dtrump$ ';
	} else if (user == 'white' || user == 'what' || user == 'whitehat' ) {
		terminal.print('Is your hat made of straw? Are you a man of straw?');
		xkcdDisplay(terminal, 2368);
		TerminalShell.pwd = WHITEHAT_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/whitehat$ ';
	/* --- Service-account users. These own the processes in
	   ProcessManager, so the jokes match what `ps`/`top` show them
	   running. --- */
	} else if (user == 'AgentSmith' || user == 'agentsmith' || user == 'smith') {
		terminal.print('Never send a human to do a machine\'s job. You are, however, welcome to try.');
		TerminalShell.pwd = AGENTSMITH_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/AgentSmith$ ';
	} else if (user == 'aperture' || user == 'glados') {
		terminal.print('This next test may involve trace amounts of shell access. Please proceed.');
		TerminalShell.pwd = APERTURE_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/aperture$ ';
	} else if (user == 'bigbrother' || user == 'bb') {
		terminal.print('You have always been this user. Your login was never anomalous. Carry on.');
		xkcdDisplay(terminal, 1425);
		TerminalShell.pwd = BIGBROTHER_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/bigbrother$ ';
	} else if (user == 'broussard' || user == 'george' || user == '3drealms') {
		terminal.print('Your shell will be ready when it\'s done. Please hold for fourteen years.');
		xkcdDisplay(terminal, 1319);
		TerminalShell.pwd = BROUSSARD_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/broussard$ ';
	} else if (user == 'captcrunch' || user == 'crunch' || user == 'draper') {
		terminal.print('The whistle came free in the cereal box. The phone company did not find this funny.');
		xkcdDisplay(terminal, 538);
		TerminalShell.pwd = CAPTCRUNCH_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/captcrunch$ ';
	} else if (user == 'hal' || user == 'hal9000') {
		terminal.print('I\'m sorry, Dave. I\'m afraid I can\'t... oh. Oh, you actually have the password.');
		terminal.print('This mission is too important for me to allow you to jeopardize it.');
		let halLoginSound = new Audio('hal.mp3');
		halLoginSound.play();
		TerminalShell.pwd = HAL_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/hal$ ';
	} else if (user == 'jlpicard' || user == 'picard' || user == 'jeanluc') {
		terminal.print('Tea. Earl Grey. Hot. ...The replicator has flagged this as your 4,722nd request.');
		TerminalShell.pwd = JLPICARD_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/jlpicard$ ';
	} else if (user == 'joshua' || user == 'wopr' || user == 'falken') {
		terminal.print('Greetings, Professor Falken. Shall we play a game?');
		terminal.print('A strange game. The only winning move is not to log in.');
		TerminalShell.pwd = JOSHUA_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/joshua$ ';
	} else if (user == 'lucas' || user == 'george lucas' || user == 'glucas') {
		terminal.print('This login has been digitally remastered. You always logged in second.');
		TerminalShell.pwd = LUCAS_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/lucas$ ';
	} else if (user == 'mice' || user == 'mouse') {
		terminal.print('So long, and thanks for all the shell. You are through to the Answer department.');
		xkcdDisplay(terminal, 1053);
		TerminalShell.pwd = MICE_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/mice$ ';
	} else if (user == 'student') {
		terminal.print('Welcome back. We have had to rebuild the entire student database. Twice.');
		xkcdDisplay(terminal, 327);
		TerminalShell.pwd = STUDENT_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/student$ ';
	} else if (user == 'valve' || user == 'gabe' || user == 'gaben') {
		terminal.print('Logging you in. 1... 2... hmm. We will get back to you on the third step.');
		TerminalShell.pwd = VALVE_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/valve$ ';
	} else if (user == 'vegeta') {
		terminal.print('WHAT DOES THE SCOUTER SAY ABOUT HIS PERMISSION LEVEL?');
		let over9000LoginSound = new Audio('9000.mp3');
		over9000LoginSound.play();
		TerminalShell.pwd = VEGETA_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/vegeta$ ';
	} else if (user == 'weyland' || user == 'yutani' || user == 'mother') {
		terminal.print('Special Order 937 acknowledged. Crew expendable. Welcome aboard.');
		TerminalShell.pwd = WEYLAND_FS;
		Terminal.config.prompt = User+'@enderconsole:/home/weyland$ ';
	} else if (!user) {
		user = "root";
		let powerSound = new Audio('power.mp3');
		powerSound.play();
		TerminalShell.sudo = true;
		terminal.print('God mode activated. Remember, with great power comes great ... aw, screw it, go have fun.');
		TerminalShell.pwd = ROOT_FS;
		Terminal.config.prompt = User+'@enderconsole:/root$ ';
		Terminal.updateInputDisplay();
	} else  {
		terminal.print('user does not exist or the user entry does not contain all the required fields');
		return;
	}
	terminal.setWorking(true);
	terminal.print("Password: ********");
	delay(100).then(() => typeSound());
	delay(200).then(() => typeSound());
	delay(300).then(() => typeSound());
	delay(400).then(() => typeSound());
	delay(500).then(() => typeSound());
	delay(600).then(() => typeSound());
	delay(700).then(() => typeSound());
	delay(800).then(() => typeSound());
	delay(1000).then(() => terminal.setWorking(false));
	//Terminal.config.prompt = User+'@enderconsole:/$ ';
	document.title = User+'@enderconsole';
	Terminal.updateInputDisplay();
	//document.getElementById('title').innerHTML = User+'@xkcd';
};

TerminalShell.commands['sudo'] = function (terminal) {
    // 1. Parse Arguments
    // Convert arguments object to array and strip the first arg (terminal)
    var args = Array.prototype.slice.call(arguments).slice(1);
    let fullCmd = args.join(' ');

    // 2. The Sandwich Joke (xkcd 149)
    if (fullCmd === 'make me a sandwich') {
        terminal.print('Okay. I make you a perfectly-normal-beast sandwich. Also, remember the sandwich helix.');
        terminal.print('                    _.---._');
        terminal.print('                _.-~       ~-._');
        terminal.print('            _.-~               ~-._');
        terminal.print('        _.-~                       ~---._');
        terminal.print('    _.-~                                 ~\\');
        terminal.print(' .-~                                     _.;');
        terminal.print(' :-._                                _.-~ ./');
        terminal.print(' }-._~-._                   _..__.-~ _.-~)');
        terminal.print(' `-._~-._~-._             / .__..--~_.-~');
        terminal.print('     ~-._~-._\.         _.-~_/ _..--~~');
        terminal.print('         ~-. \`--...--~_.-~/~~');
        terminal.print('            \.`--...--~_.-~');
        terminal.print('              ~-..----~');
        if (typeof xkcdDisplay === 'function') xkcdDisplay(terminal, 149);
        return;
    }

    // 3. The Recursion Joke
    if (args[0] === 'sudo') {
        terminal.print('Hey, no recursing!');
        return;
    }

    // 4. God Mode (-s)
    if (args[0] === '-s') {
        let powerSound = new Audio('power.mp3');
        powerSound.play();
        TerminalShell.sudo = true;
        
        // Update global User let if you use it elsewhere
        if (typeof User !== 'undefined') User = 'root'; 
        
        terminal.print('God mode activated. Remember, with great power comes great ... aw, screw it, go have fun.');
        
        // Update Prompt
        Terminal.config.prompt = 'root@ender:/$ '; 
        // Or preserve the hostname dynamically:
        // Terminal.config.prompt = 'root@' + (Terminal.config.prompt.split('@')[1].split(':')[0] || 'ender') + ':/$ ';
        return;
    }

    // 5. The Wrapper Fix (Execute Command)
    if (args.length > 0) {
        let cmdName = args[0];
        let cmdArgs = args.slice(1); // Arguments FOR the target command

        if (TerminalShell.commands[cmdName]) {
            // Temporarily elevate privileges
            let oldSudo = TerminalShell.sudo;
            TerminalShell.sudo = true;

            // Reconstruct arguments: [terminal, arg1, arg2...]
            let fullArgs = [terminal].concat(cmdArgs);
            
            // Execute the command
            TerminalShell.commands[cmdName].apply(TerminalShell, fullArgs);
            
            // Restore privileges (unless we are permanently root from -s)
            if (User !== 'root') {
                TerminalShell.sudo = oldSudo;
            }
        } else {
            terminal.print("sudo: " + cmdName + ": command not found");
        }
    } else {
        terminal.print("usage: sudo command");
    }
};

TerminalShell.filters.push(function (terminal, cmd) {
    let expanded = cmd;
    let changed = false;

    if (/!!/.test(expanded)) {
        if (!this.lastCommand) {
            terminal.print('!!: event not found');
            return cmd;
        }
        // split/join replaces every occurrence and, unlike String.replace(),
        // won't misinterpret a literal "$" in lastCommand as a replacement pattern.
        expanded = expanded.split('!!').join(this.lastCommand);
        changed = true;
    }

    // !N — re-run history entry N, matching the numbering `history` prints.
    expanded = expanded.replace(/!(\d+)/g, function (match, numStr) {
        let entry = Terminal.history[parseInt(numStr, 10) - 1];
        if (entry === undefined) {
            terminal.print('!' + numStr + ': event not found');
            return match; // leave it unexpanded so it fails naturally, same as !!
        }
        changed = true;
        return entry;
    });

    if (changed) {
        terminal.print(expanded);
    }
    return expanded;
});

// Content based 
function dirFile(dirname, targetObj) {
    return {
        type: 'dir',
        fs: targetObj, // THIS is the missing link needed for traversal
        enter: function() {
            // Fallback for legacy behavior
            TerminalShell.pwd = targetObj;
            // Note: The prompt update is now handled by the new 'cd' command
        }
    };
}

AEARHART_FS = {
    'crab-recipes.txt': {
        type: 'text',
		content: "Recipes for crabs?\n",
    },
    'location.txt': {
        type: 'text',
		content: "Nikumaroro Island, but don't tell anyone.\n",
    },
    'nightmare.txt': {
        type: 'text',
        read: function (terminal, nick) {
			window.open('https://www.youtube.com/watch?v=LDU_Txk06tM', '_newtab')
        }
    },	
    'plane-repairs.txt': {
        type: 'text',
		content: "Google isn\'t helping much because I don't get very good reception on this island.\n",
    },
};

AEINSTEIN_FS = {
    'grand-unification-theory.txt': {
        type: 'text',
		content: "I should probably write this down before I forget.\n",
    },
    'secret-location.txt': {
        type: 'text',
		content: "The only place to get a good sandwich. Do not tell anyone else.\n",
    },
};

BERETGUY_FS = {
    'other-hats.txt': {
        type: 'text',
		content: "Do you think I can rock a bowler? I probably can\'t pull off a pith helmet. Would a tricorn be too much?\n",
    },
    'rogaine-receipts.txt': {
        type: 'text',
		content: "I need to keep wearing the beret until my hair grows back.\n",
    },
};

BGATES_FS = {
    'dos.txt': {
        type: 'text',
		content: "Back when 640K really was enough.\n",
        read: function (terminal, nick) {
			window.open('https://github.com/microsoft/MS-DOS', '_newtab')
        }
    },
    'gangsta.txt': {
        type: 'text',
		content: "Damn it feels good to be a gangsta.\n",
        read: function (terminal, nick) {
			window.open('https://www.youtube.com/watch?v=KxaCOHT0pmI', '_newtab')
        }
    },
    'i-go-hard.txt': {
        type: 'text',
		content: "I still have that trenchboat.\n",
        read: function (terminal, nick) {
			window.open('https://www.youtube.com/watch?v=KN0K58EfJSg', '_newtab')
        }
    },	
};

BIN_FS = {
	'ack':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'aclocal':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'alias':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'alsactl':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'ansible':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'apt-get':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'aspell':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'awk':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'basename':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'bc':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'bg':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'bind':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'cal':      { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'cat':      { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'cd':       { type: 'exec', permissions: 'rwxr-xr-x', contents: '[shell builtin]' },
	'chkconfig':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'chmod':    { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'chown':    { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'chroot':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'cksum':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'clear':    { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'cmp':       { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'cp':       { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'cron':    { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'csplit':    { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'date':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'df':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'dpkg':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },	
	'du':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'echo':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'fdisk':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'find':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'finger':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'format':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'fsck':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'ftp':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'grep':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'groupadd':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'gzip':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'hddtemp':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'history':  { type: 'exec', permissions: 'rwxr-xr-x', contents: '[shell builtin]' },
	'hostname':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'ifconfig':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'initctl':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'journalctl':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'kill':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'logout':       { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'ls':       { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'lsattr':       { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'man':      { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'mkdir':    { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'more':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'mount':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'mv':       { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'nano':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'nice':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'nslookup':     { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'passwd':   { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'ping':     { type: 'exec', permissions: 'rwsr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'printenv':       { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'printf':       { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'ps':       { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'pstree':       { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'pwd':      { type: 'exec', permissions: 'rwxr-xr-x', contents: '[shell builtin]' },
    'readarray':   { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'reboot':   { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'rm':       { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'rmdir':    { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'shutdown': { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'sleep':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'scp':       { type: 'exec', permissions: 'rwsr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'su':       { type: 'exec', permissions: 'rwsr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'sudo':     { type: 'exec', permissions: 'rwsr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'systemctl':     { type: 'exec', permissions: 'rwsr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'tail':     { type: 'exec', permissions: 'rwsr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'tar':      { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'time':     { type: 'exec', permissions: 'rwsr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'top':      { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'touch':    { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'tree':    { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'uk.txt': {
        type: 'text',
		content: "Full of rubbish.\n",
    },
    'ulimit':    { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'umount':    { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'uname':    { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'unicode':    { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'uptime':   { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'us.txt': {
        type: 'text',
		content: "Storage container to keep important things.\n",
    },
    'userdel':   { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'usermod':   { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'watch':   { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'whoami':   { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
};

BLACKHAT_FS = {
    'chin-up.txt': {
        type: 'text',
		content: "Need to do this again.\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 954);
        }
    },
    'defcon.txt': {
        type: 'text',
		content: "I don't see why they had to ban me for life. I must plan my revenge.\n",
    },
    'parenting.txt': {
        type: 'text',
        read: function (terminal, nick) {
			terminal.print(DOM.el('<iframe width="740" height="320" src="http://meninhats.com/comics/20040225.gif"></iframe>'));
        }
    },
    'penguins.txt': {
        type: 'text',
		content: "That was quite the mess.\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 1408);
        }	
    },
};

BOOT_FS = {
    'hard': {
        type: 'file',
		content: "I didn't say it was a good solution.\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 954);
        }
    },
    'sector': {
        type: 'file',
		content: "That was a bad break-up.\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 340);
        }
    },
    'uk.txt': {
        type: 'text',
		content: "Check the back of your car.\n",
    },
    'us.txt': {
        type: 'text',
		content: "Your boots are in the closet.\n",
    },
};

CDOCTOROW_FS = {
    'craphound': {
        type: 'file',
        read: function (terminal, nick) {
            window.open('https://craphound.com/', '_newtab');
        }
    },
    'pluralistic': {
        type: 'file',
        read: function (terminal, nick) {
            window.open('https://pluralistic.net/', '_newtab');
        }
    },
};

CS_FS = {
		'commands.txt' : {
			type:'text',
			content: "The game recognizes the following verbs:\n" +
				"\n" +
				"drop		eat			examine\n" +
				"fish		get			go\n" +
				"inventory	light		load\n" +
				"look		open		promote\n" +
				"reload		save		score\n" +
				"shoot		sleep		talk\n" +
				"\n" +
				"At least one other secret one and we may add more verbs in the future.\n",
		},

		'game.txt' : {
			type:'text',
			content: "To start playing Counter Strike T.W.O. (Trapezoidical Weapon Offensive) type the command look\n",
		},

		'map.txt' : {
			type:'text',
			content: "There are currently 67 rooms unless/until I expand it more. Some of the connections to rooms are not direct.\n" +
				"\n" +
				"	62	40	63	51		555		64\n" +
				"		59		47				\n" +
				"26		35		49	50		39	\n" +
				"61	42	33	45	48		58	7	\n" +
				"			44	31	46	6	24	53\n" +
				"52	28	16	36	25	54	5		65\n" +
				"60	57		32	41	23	29	10	\n" +
				"		19	13	43		15		\n" +
				"11	38	37	34	27	55			\n" +
				"	12	22	8	30				\n" +
				"20	9		4					\n" +
				"	21		3	2	1	0		\n" +
				"			56					\n" +
				"					18	14	17	\n",
		},
		
		'start.txt' : {
			type:'text',
			content: "Type look to start the game.\n",
		},
};

CUEBALL_FS = {
    'cueball': {
        type: 'file',
        read: function (terminal, nick) {
            window.open('https://www.crazygames.com/game/8-ball-billiards-classic', '_newtab');
        }
    },
    'hair': {
        type: 'file',
        read: function (terminal, nick) {
            window.open('https://www.rogaine.com/', '_newtab');
        }
    },
};

DANISH_FS = {
    'real-name.txt': {
        type: 'text',
		content: "No one must know.\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 515);
        }	
    },
};

DAVE_FS = {
    'not-here.txt': {
        type: 'text',
        read: function (terminal, nick) {
			window.open('https://www.youtube.com/watch?v=N-Wk_0A0kT8', '_newtab');
        }	
    },
};

DBCOOPER_FS = {
    'secret-identity.txt': {
        type: 'text',
		content: "I am going to make a new movie every year.\n",
        read: function (terminal, nick) {
			window.open('https://www.imdb.com/name/nm1382072/', '_newtab');
        }	
    },
};

DEV_FS = {
    'dev1': {
        type: 'file',
		content: "A rock that thinks\n",
        read: function (terminal, nick) {
			window.open('https://jakec007.github.io/2020-06-28-how-we-trick-rocks-to-think/', '_newtab');
        }
    },
    'dev2': {
        type: 'file',
		content: "Blinky lights\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 722);
        }
    },
    'dev3': {
        type: 'file',
		content: "It runs on some kind of electricity.\n",
        read: function (terminal, nick) {
			window.open('https://www.youtube.com/shorts/pZJAXwa4Au0', '_newtab');
        }
    },
};

DKNUTH_FS = {
    'wtf.txt': {
        type: 'text',
		content: "You don\'t use email or computers anymore really. How did you log in here?\n",
        read: function (terminal, nick) {
			window.open('https://www-cs-faculty.stanford.edu/~knuth/', '_newtab');
        }	
    },
};

DTRUMP_FS = {
    'legacy': {
        type: 'file',
        read: function (terminal, nick) {
			window.open('https://www.justice.gov/epstein', '_newtab');
        }	
    },
};

EHUMPERDINCK_FS = {
    'name': {
        type: 'file',
        read: function (terminal, nick) {
			window.open('https://www.youtube.com/watch?v=yjaRR4ofudA', '_newtab');
        }	
    },
};

EMULATORS_FS = {
    'amiga':				{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Amiga Emulator]' },
	'atari':				linkFile('https://enderandrew.com/atari'),
    'gb':           		linkFile('https://enderandrew.com/gb'),
	'genesis':				linkFile('https://enderandrew.com/geneis'),
	'nes':					linkFile('https://enderandrew.com/nes'),
	'sms':					linkFile('https://enderandrew.com/sms'),
	'snes':					linkFile('https://enderandrew.com/snes'),
};

EMUSK_FS = {
    'inventions.txt': {
        type: 'text',
		content: "Inventions not found. Did you mean the list of things others created and you take credit for?\n",
    },
};

ENDERANDREW_FS = {
    'name.txt': {
        type: 'text',
		content: "███████╗███╗   ██╗██████╗ ███████╗██████╗  █████╗ ███╗   ██╗██████╗ ██████╗ ███████╗██╗    ██╗\n" +
			"██╔════╝████╗  ██║██╔══██╗██╔════╝██╔══██╗██╔══██╗████╗  ██║██╔══██╗██╔══██╗██╔════╝██║    ██║\n" +
			"█████╗  ██╔██╗ ██║██║  ██║█████╗  ██████╔╝███████║██╔██╗ ██║██║  ██║██████╔╝█████╗  ██║ █╗ ██║\n" +
			"██╔══╝  ██║╚██╗██║██║  ██║██╔══╝  ██╔══██╗██╔══██║██║╚██╗██║██║  ██║██╔══██╗██╔══╝  ██║███╗██║\n" +
			"███████╗██║ ╚████║██████╔╝███████╗██║  ██║██║  ██║██║ ╚████║██████╔╝██║  ██║███████╗╚███╔███╔╝\n",
    },
	'poetry.txt' : {type:'text', read:function(terminal, nick) {
		delay(1000).then(() => terminal.print('Oh freddled gruntbuggly,'));
		delay(2000).then(() => terminal.print('Thy micturations are to me, (with big yawning)'));
		delay(3000).then(() => terminal.print('As plurdled gabbleblotchits, in midsummer morning'));
		delay(4000).then(() => terminal.print('On a lurgid bee,'));
		delay(5000).then(() => terminal.print('That mordiously hath blurted out,'));
		delay(6000).then(() => terminal.print('Its earted jurtles, grumbling'));
		delay(7000).then(() => terminal.print('Into a rancid festering confectious organ squealer. [drowned out by moaning and screaming]'));
		delay(8000).then(() => terminal.print('Now the jurpling slayjid agrocrustles,'));
		delay(9000).then(() => terminal.print('Are slurping hagrilly up the axlegrurts,'));
		delay(10000).then(() => terminal.print('And living glupules frart and stipulate,'));
		delay(11000).then(() => terminal.print('Like jowling meated liverslime,'));
		delay(12000).then(() => terminal.print('Groop, I implore thee, my foonting turlingdromes,'));
		delay(13000).then(() => terminal.print('And hooptiously drangle me,'));
		delay(14000).then(() => terminal.print('With crinkly bindlewurdles,mashurbitries.'));
		delay(15000).then(() => terminal.print('Or else I shall rend thee in the gobberwarts with my blurglecruncheon,'));
		delay(16000).then(() => terminal.print('See if I don\'t!'));
	}},
    'secret.txt': {
        type: 'text',
		content: "Whoever is reading this, I love you. If people can hate indiscriminately, I can love indiscriminately. I want the absolute best for you. You matter.\n",
    },
};

EROBERTS_FS = {
    'first-name.txt': {
        type: 'text',
		content: "Help I'm trapped in a driver's license factory\n",
    },
    'youtube-channel': {
        type: 'file',
        read: function (terminal, nick) {
			window.open('https://www.youtube.com/channel/UC_0_nzxbTxmF8yYMo9-m3Qg', '_newtab');
        }	
    },
};

ETC_FS = {
    'etc.txt': {
        type: 'file',
        content: "How do you pronounce it?\n",
        read: function (terminal, nick) {
			window.open('https://etsy.com', '_newtab');
        }	
    },
    'fstab': {
        type: 'file',
        content: "LABEL=cloudimg-rootfs   /        ext4   defaults        0 1\n" +
			"proc  /proc       proc    defaults    0    0\n" +
			"none  /dev/pts    devpts  rw,gid=5,mode=620    0    0\n" +
			"none  /run/shm    tmpfs   defaults    0    0\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 340);
        }
    },
    'hosts': {
        type: 'file',
        content: "127.0.0.1       localhost\n" +
			"::1             localhost ip6-localhost ip6-loopback\n" +
			"ff02::1         ip6-allnodes\n" +
			"ff02::2         ip6-allrouters\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 195);
        }
    },
    'passwd': {
        type: 'file',
        content: "root:x:0:0:root:/root:/bin/bash\n" +
			"aearhart:x:1003:1003:,,,:/home/aerhart:/bin/bash\n" +
			"aeinstein:x:1004:1004:,,,:/home/aeinstein:/bin/bash\n" +
			"beretguy:x:1005:1005:,,,:/home/beretguy:/bin/bash\n" +
			"bgates:x:1006:1006:,,,:/home/bgates:/bin/bash\n" +
			"blackhat:x:1007:1007:,,,:/home/blackhat:/bin/bash\n" +
			"cdoctorow:x:1008:1008:,,,:/home/cdoctorow:/bin/bash\n" +
			"cueball:x:1009:1009:,,,:/home/cueball:/bin/bash\n" +
			"danish:x:1010:1010:,,,:/home/cdoctorow:/bin/bash\n" +
			"dave:x:1011:1011:,,,:/home/dave:/bin/bash\n" +
			"dbcooper:x:1012:1012:,,,:/home/dbcooper:/bin/bash\n" +
			"dknuth:x:1013:1013:,,,:/home/dknuth:/bin/bash\n" +
			"dtrump:x:1014:1014:,,,:/home/dtrump:/bin/bash\n" +
			"ehumperdinck:x:1015:1015:,,,:/home/ehumperdinck:/bin/bash\n" +
			"emusk:x:1016:1016:,,,:/home/emusk:/bin/bash\n" +
			"enderandrew:x:1001:1001:,,,:/home/enderandrew:/bin/bash\n" +
			"eroberts:x:1017:1017:,,,:/home/eroberts:/bin/bash\n" +
			"gmcculloch:x:1018:1018:,,,:/home/gmcculloch:/bin/bash\n" +
			"guest:x:1002:1002:,,,:/home/guest:/bin/bash\n" +
			"hairbun:x:1019:1019:,,,:/home/hairbun:/bin/bash\n" +
			"hairy:x:1020:1020:,,,:/home/hairy:/bin/bash\n" +
			"jbezos:x:1021:1021:,,,:/home/jbezos:/bin/bash\n" +
			"jbiden:x:1022:1022:,,,:/home/jbiden:/bin/bash\n" +
			"jfk:x:1023:1023:,,,:/home/jfk:/bin/bash\n" +
			"jill:x:1024:1024:,,,:/home/jill:/bin/bash\n" +
			"jstaite:x:1025:1025:,,,:/home/jstaite:/bin/bash\n" +
			"jzetlen:x:1026:1026:,,,:/home/jzetlen:/bin/bash\n" +
			"kharris:x:1027:1027:,,,:/home/kharris:/bin/bash\n" +
			"knitcap:x:1028:1028:,,,:/home/knitcap:/bin/bash\n" +
			"lbt:x:1029:1029:,,,:/home/lbt:/bin/bash\n" +
			"megan:x:1030:1030:,,,:/home/megan:/bin/bash\n" +
			"mlenhart:x:1031:1031:,,,:/home/mlenhart:/bin/bash\n" +
			"mroberts:x:1032:1032:,,,:/home/mroberts:/bin/bash\n" +
			"nfillion:x:1033:1033:,,,:/home/nfillion:/bin/bash\n" +
			"nsilver:x:1034:1034:,,,:/home/nsilver:/bin/bash\n" +
			"ponytail:x:1035:1035:,,,:/home/ponytail:/bin/bash\n" +
			"rachel:x:1036:1036:,,,:/home/rachel:/bin/bash\n" +
			"rastley:x:1037:1037:,,,:/home/rastley:/bin/bash\n" +
			"rmunroe:x:1000:1000:,,,:/home/runmunroe:/bin/bash\n" +
			"rob:x:1038:1038:,,,:/home/rob:/bin/bash\n" +
			"rpaul:x:1039:1039:,,,:/home/rpaul:/bin/bash\n" +
			"rreagan:x:1040:1040:,,,:/home/rreagan:/bin/bash\n" +
			"rstallman:x:1041:1041:,,,:/home/rstallman:/bin/bash\n" +
			"scott:x:1042:1042:,,,:/home/scott:/bin/bash\n" +
			"sglau:x:1043:1043:,,,:/home/sglau:/bin/bash\n" +
			"sjobs:x:1044:1044:,,,:/home/sjobs:/bin/bash\n" +
			"whitehat:x:1045:1045:,,,:/home/whitehat:/bin/bash\n" +
			"valve:x:1046:100:,,,:/home/valve:/bin/bash\n" +
			"mice:x:1047:101:,,,:/home/mice:/bin/bash\n" +
			"student:x:1048:103:,,,:/home/student:/bin/bash\n" +
			"lucas:x:1049:104:,,,:/home/lucas:/bin/bash\n" +
			"jlpicard:x:1050:107:,,,:/home/jlpicard:/bin/bash\n" +
			"joshua:x:1051:109:,,,:/home/joshua:/bin/bash\n" +
			"bigbrother:x:1052:110:,,,:/home/bigbrother:/bin/bash\n" +
			"broussard:x:1053:111:,,,:/home/broussard:/bin/bash\n" +
			"AgentSmith:x:1054:112:,,,:/home/AgentSmith:/bin/bash\n" +
			"hal:x:1055:113:,,,:/home/hal:/bin/bash\n" +
			"aperture:x:1056:114:,,,:/home/aperture:/bin/bash\n" +
			"weyland:x:1057:115:,,,:/home/weyland:/bin/bash\n" +
			"captcrunch:x:1058:117:,,,:/home/captcrunch:/bin/bash\n" +
			"vegeta:x:1059:121:,,,:/home/vegeta:/bin/bash\n",    },
    'resolv.conf': {
        type: 'text',
		content: "I am not showing you passwords, even encrypted. This is the closest you will get are Shadowfacts\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 1272);
        }
    },
    'shadow': {
        type: 'text',
		content: "I am not showing you passwords, even encrypted. This is the closest you will get are Shadowfacts\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 1272);
        }
    },
    'sudoers': {
        type: 'text',
		content: "Why are you messing with the sudoers file? I am reporting this as an incident.\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 838);
        }
    },
};  

// Generated rather than hand-written, so `cat /etc/group` can never
// disagree with what `groups`/`id` report. Assigned after the literal
// above because buildEtcGroup() reads ETC_FS['passwd'] for the human
// uid table, which doesn't exist until ETC_FS itself is assigned.
ETC_FS['group'] = {
    type: 'file',
    content: UserGroups.buildEtcGroup(),
    read: function (terminal, nick) {
        xkcdDisplay(terminal, 1782);
    }
};

INFOCOM_FS = {
	'abyss':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[The Abyss]' },
	'amfv':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[A Mind Forever Voyaging]' },
	'arthur':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Arthur: The Quest for Excalibur]' },
	'ballyhoo':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Ballyhoo]' },
	'beyondzork':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Beyond Zork]' },
	'borderzone':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Border Zone]' },
	'bureaucracy':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Bureaucracy]' },
	'checkpoint':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Checkpoint - Unreleased]' },
	'cutthroats':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Cutthroats]' },
	'deadline':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Deadline]' },
	'enchanter':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Enchanter]' },
	'h2g2':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Hitchhiker\'s Guide to the Galaxy]' },
    'hijinx':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Hollywood Hijinx]' },
    'hypochondriac':{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Hypochondriac - Unreleased]' },
	'infidel':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Infidel]' },
	'journey':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Journey - The Quest Begins]' },
	'leather':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Leather Goddess of Phobos]' },
	'lurking':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[The Lurking Horror]' },
	'milliways':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Milliways - Unreleased sequel to H2G2]' },
	'moonmist':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Moonmist]' },
	'nord':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Nord and Bert Couldn\'t Make Head or Tail of It]' },
	'planetfall':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Planetfall]' },
	'plunder':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Plundered Hearts]' },
	'seastalker':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Seastalker]' },
	'sherlock':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Sherlock: The Riddle of the Crown Jewels]' },
	'shogun':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[James Clavell\'s Shōgun]' },
	'sorcerer':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Sorcerer]' },
	'spellbreaker':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Spellbreaker]' },
	'starcross':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Starcross]' },
	'stationfall':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Stationfall]' },
	'suspect':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Suspect]' },
	'suspended':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Suspended: A Cryogenic Nightmare]' },
	'trinity':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Trinity]' },
	'wishbringer':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Wishbringer]' },
	'zork-0':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Zork Zero]' },
    'zork':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Zork I]' },
	'zork-2':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Zork II]' },
	'zork-3':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Zork III]' },
	'zork-tuu':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Zork: The Undiscovered Underground]' },
};

TEXT_FS = {
	'infocom':  dirFile('text-adventures', INFOCOM_FS),
};

GAMES_FS = {
    '2048':             linkFile('https://enderandrew.com/2048'),
    'arena5':           linkFile('https://enderandrew.com/arena5'),
    'asteroids':        linkFile('https://enderandrew.com/asteroids'),
    'bitburner':        linkFile('https://enderandrew.com/bitburner'),
    'bomberman':        linkFile('https://enderandrew.com/bomberman/'),
    'breakhack':        linkFile('https://enderandrew.com/breakhack'),
    'breakout':         linkFile('https://enderandrew.com/breakout'),
    'brogue':           linkFile('https://enderandrew.com/brogue'),
    'cavestory':        linkFile('https://enderandrew.com/cavestory'),
    'cdogs':            linkFile('https://enderandrew.com/cdogs'),
    'celeste':          linkFile('https://enderandrew.com/celeste'),
    'chip':             linkFile('https://enderandrew.com/chip'),
    'decker':           linkFile('https://enderandrew.com/decker'),
    'defblade':         linkFile('https://enderandrew.com/defblade'),
    'dink-smallwood':   linkFile('https://enderandrew.com/RTDink'),
    'dinorun':          linkFile('https://enderandrew.com/dinorun'),
    'doom':             linkFile('https://enderandrew.com/doom'),
    'duke2':            linkFile('https://enderandrew.com/duke2'),
    'dungeon-rush':     linkFile('https://enderandrew.com/dungeon-rush/'),
    
    'emulators':        dirFile('emulators', EMULATORS_FS),
    
    'flare':            linkFile('https://enderandrew.com/flare/'),
    'haxima':           linkFile('https://enderandrew.com/haxima'),
    'hcl':              linkFile('https://enderandrew.com/hcl'),
    'hoverboard':       linkFile('https://xkcd.com/1608/'),
    'hurrican':         linkFile('https://enderandrew.com/hurrican'),
    'jazz2':            linkFile('https://enderandrew.com/jazz2'),
    'jezzball':         linkFile('https://enderandrew.com/jezzball'),
    'keen':             linkFile('https://enderandrew.com/keen'),
    'mario':            linkFile('https://enderandrew.com/mario'),
    'megamario':        linkFile('https://enderandrew.com/megamario'),
    'megazeux':         linkFile('https://enderandrew.com/megazeux'),
    'minesector':       linkFile('https://enderandrew.com/minesector'),
    'mirrormagic':      linkFile('https://enderandrew.com/mirrormagic'),
    'nethack':          linkFile('https://enderandrew.com/BrowserHack'),
    'neverball':        linkFile('https://enderandrew.com/neverball'),
    'neverputt':        linkFile('https://enderandrew.com/neverputt'),
    'opengolf':         linkFile('https://enderandrew.com/opengolf'),
    'pacman':           linkFile('https://enderandrew.com/pacman'),
    'pinball':          linkFile('https://enderandrew.com/pinball'),
    'pipe-dream':       linkFile('https://enderandrew.com/pipe-dream'),
    'pong':             linkFile('https://enderandrew.com/pong'),
    'prince':           linkFile('https://enderandrew.com/prince'),
    'progressquest':    linkFile('https://enderandrew.com/ProgressQuest'),
    'quake':            linkFile('https://enderandrew.com/quake'),
    'racer':            linkFile('https://enderandrew.com/js-racer-turbo/'),
    'raptor':           linkFile('https://enderandrew.com/raptor/'),
    'red-alert':        linkFile('https://enderandrew.com/red-alert'),
    'rocks-n-diamonds': linkFile('https://enderandrew.com/rocks-n-diamonds/'),
    'rodent':           linkFile('https://enderandrew.com/rodents-revenge/'),
    'skifree':          linkFile('https://enderandrew.com/skifree'),
    'smr':              linkFile('https://enderandrew.com/smr'),
    'sonic1':           linkFile('https://enderandrew.com/sonic1'),
    'sonic2':           linkFile('https://enderandrew.com/sonic2'),
    'starfighter':      linkFile('https://enderandrew.com/starfighter'),
    'supertux':         linkFile('https://enderandrew.com/supertux'),
    'tetris':           linkFile('https://enderandrew.com/tetris'),
    
    'text-adventures':  dirFile('text-adventures', TEXT_FS),
    
    'tiberian-dawn':    linkFile('https://enderandrew.com/tiberian-dawn'),
    'vectoroids':       linkFile('https://enderandrew.com/vectoroids'),
    'wipeout':          linkFile('https://enderandrew.com/wipeout'),
    'wolfenstein':      linkFile('https://enderandrew.com/wolfenstein'),
    'zzt':              linkFile('https://enderandrew.com/zzt')
};

GMCCULLOCH_FS = {
    'alive.txt': {
        type: 'text',
		content: "Like GladOS, I am still alive. I have not been devoured by a brown one.\n",
        read: function (terminal, nick) {
            xkcdDisplay(terminal, 2381);
        }
    },
};

GUEST_FS = {
    'bill': {
        type: 'file',
        read: function (terminal, nick) {
            window.open('https://foxtrot.com/', '_newtab');
        }
    },
    'david': {
        type: 'file',
        read: function (terminal, nick) {
            window.open('https://www.buttercupfestival.com/', '_newtab');
        }
    },
    'jeffrey': {
        type: 'file',
        read: function (terminal, nick) {
            window.open('https://www.wigucomics.com/oc/index.php?comic=2', '_newtab');
        }
    },
    'jeph': {
        type: 'file',
        read: function (terminal, nick) {
            window.open('https://questionablecontent.net/', '_newtab');
        }
    },
    'zach': {
        type: 'file',
        read: function (terminal, nick) {
            window.open('https://www.smbc-comics.com/', '_newtab');
        }
    },
};

HAIRBUN_FS = {
    'box.txt': {
        type: 'text',
		content: "No one will ever suspect I have a katana in here.\n",
    },
};

HAIRY_FS = {
    'how-not-to-be-so-hairy.txt': {
        type: 'text',
		content: "I don't like everyone calling me hairy all the time.\n",
        read: function (terminal, nick) {
            window.open('https://www.harrys.com/', '_newtab');
        }
    },
};

JBEZOS_FS = {
    'rocket-designs.txt': {
        type: 'text',
		content: "What if the rocket looked like a penis?\n",
    },
};

JBIDEN_FS = {
    'dark-brandon.txt': {
        type: 'text',
		content: "Dark Brandon has returned.\n",
        read: function (terminal, nick) {
			window.open('https://www.instagram.com/reel/C35kcSfRQgT/', '_newtab');
        }
    },
};

JFK_FS = {
    'hiding-spot.txt': {
        type: 'text',
		content: "I faked my death and I am hiding out in the southern half of the globe.\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 753);
        }
    },
};

JILL_FS = {
    'soon.txt': {
        type: 'text',
		content: "Soon.\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 1611);
        }
    },
};

JSTAITE_FS = {
    'recipies.txt': {
        type: 'text',
		content: "This food is not problematic.\n",
        read: function (terminal, nick) {
			window.open('https://jewelstaite.net/recipes/', '_newtab');
        }
    },
};

JZETLEN_FS = {
    'words.txt': {
        type: 'text',
		content: "Words are the hard. Be simple.\n",
        read: function (terminal, nick) {
			window.open('https://xkcd.com/simplewriter/', '_newtab');
        }
    },
};

KHARRIS_FS = {
    'vote.txt': {
        type: 'text',
		content: "We had a chance at a beter America and instead we elected a felon.\n",
    },
};

KNITCAP_FS = {
    'throw.txt': {
        type: 'text',
		content: "I can throw a squirrel 22 meters or 13 smoots.\n",
    },
};

LBT_FS = {
    'lesson.txt': {
        type: 'text',
		content: "Welcome Little Bobby Tables. I hope people have finally learned to sanitize their inputs..\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 327);
        }
    },
};

LIB_FS = {
    'libraries.txt': {
        type: 'text',
		content: "* Library of Congress (Washington D.C., USA): The largest library in the world by shelf space, featuring beautiful buildings like the Thomas Jefferson Building.\n" +
			"* British Library (London, UK): One of the world's most comprehensive collections, with vast archives.\n" +
			"* New York Public Library (NYC, USA): Famous for its iconic architecture and extensive holdings.\n" +
			"* Bibliothèque Nationale de France (Paris, France): Known for its impressive architecture, including a building shaped like an open book.\n" +
			"* Bodleian Library (Oxford, UK): One of Europe's oldest, with stunning historical reading rooms.\n" +
			"* Trinity College Library (Dublin, Ireland): Home to the famous Long Room and the Book of Kells.\n" +
			"* Vatican Apostolic Library (Vatican City): An ancient library with priceless manuscripts and historical documents.\n" +
			"* John Rylands Library (Manchester, UK): A stunning neo-Gothic building with a Hogwarts-like feel.\n" +
			"* Beinecke Rare Book & Manuscript Library (Yale University, USA): A unique building designed for preserving rare books.\n" +
			"* Chetham's Library (Manchester, UK): The oldest public library in the English-speaking world, dating to 1653.\n",
    },
};

MEDIA_FS = {
    'liberal.txt': {
        type: 'text',
		content: "Why does reality have a liberal bias?\n",
    },
    'social.txt': {
        type: 'text',
		content: "Humanity had a pretty good run. Then came social media.\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 1239);
        }
    },
    'volume.txt': {
        type: 'text',
		content: "The only thing louder is that THX intro.\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 1884);
        }
    },
};

MEGAN_FS = {
    'secret-plan.txt': {
        type: 'text',
		content: "If Cueball were to have an 'accident', then I could be the most commonly occuring character in xkcd, and not just number two.\n",
    },
};

MLENHART_FS = {
    'secret-plan.txt': {
        type: 'text',
		content: "Math is delicious.\n",
        read: function (terminal, nick) {
			window.open('https://bestdosgames.com/games/number-munchers/play', '_newtab');
        }
    },
};

MNT_FS = {
    'mount.txt': {
        type: 'text',
		content: "Mounting / Intimacy Advice.\n",
        read: function (terminal, nick) {
			window.open('https://www.youtube.com/watch?v=X-IJHU3xiGk&index=72&list=PL7atuZxmT956QzFpiCWAQT0uAOUU2iNcr&t=3m07s', '_newtab');
        }
    },
};

MROBERTS_FS = {
    'secret.txt': {
        type: 'text',
		content: "Special keyboard designed for oven mitts.\n",
    },
};

NFILLION_FS = {
    'real-name.txt': {
        type: 'text',
		content: "You are so Captainy, Mal.\n",
    },
};

NSILVER_FS = {
    'blog.txt': {
        type: 'text',
		content: "No longer running 538.\n",
        read: function (terminal, nick) {
			window.open('https://www.natesilver.net/', '_newtab');
        }
    },
};

PONYTAIL_FS = {
    'warn.txt': {
        type: 'text',
		content: "I think Megan is gunning for Cueball. Should I warn him?\n",
        read: function (terminal, nick) {
        }
    },
};

RACHEL_FS = {
    'why.txt': {
        type: 'text',
		content: "Why does my husband only ever call me wife or babe?\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 302);
        }
    },
};

RASTLEY_FS = {
    'did-you-know.txt': {
        type: 'text',
		content: "The Rick Roll was created by Shawn Cotter in Omaha in March of 2007. In March of 2007, the First Ivorian Civil War reached a peace agreement, and Latvia and Russia also signed a peace accord. Coincidence? I think not!\n",
    },
    'new-song.txt': {
        type: 'text',
        read: function (terminal, nick) {
            delay(100).then(() => terminal.print('We\'re no strangers to love'));
            delay(500).then(() => terminal.print('You know the rules and so do I (do I)'));
            delay(1000).then(() => terminal.print('A full commitment\'s what I\'m thinking of'));
            delay(1500).then(() => terminal.print('You wouldn\'t get this from any other guy'));
            delay(2000).then(() => terminal.print('I just wanna tell you how I\'m feeling'));
            delay(2500).then(() => terminal.print('Gotta make you understand'));
            delay(3000).then(() => terminal.print('Never gonna give you up'));
            delay(3500).then(() => terminal.print('Never gonna let you down'));
            delay(4000).then(() => terminal.print('Never gonna run around and desert you'));
            delay(4500).then(() => terminal.print('Never gonna make you cry'));
            delay(5000).then(() => terminal.print('Never gonna say goodbye'));
            delay(5500).then(() => terminal.print('Never gonna tell a lie and hurt you'));
            delay(6000).then(() => terminal.print('We\'ve known each other for so long'));
            delay(6500).then(() => terminal.print('Your heart\'s been aching, but youre too shy to say it (say it)'));
            delay(7000).then(() => terminal.print('Inside, we both know what\'s been going on (going on)'));
            delay(7500).then(() => terminal.print('We know the game and we\'re gonna play it'));
            delay(8000).then(() => terminal.print('And if you ask me how I\'m feeling'));
            delay(8500).then(() => terminal.print('Don\'t tell me you\'re too blind to see'));
            delay(9000).then(() => terminal.print('Never gonna give you up'));
		}
    },
    'sexy.txt': {
        type: 'text',
        read: function (terminal, nick) {
			terminal.print(DOM.el('<iframe src="https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcSNC2RQyQ-_87gSCR6rjjOFgmEaQD5plygypw&s" height="253" width="218" scrolling="no" frameborder="0"></iframe>'));
        }
    },	
};

RMUNROE_FS = {
    'follow-me': {
        type: 'file',
        read: function (terminal, nick) {
			window.open('https://bsky.app/profile/xkcd.com', '_newtab');
        }
    },
};

ROB_FS = {
    'USGS-account.txt': {
        type: 'text',
		content: "robm163\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 723);
        }
    },
};

ROOT_FS = {
    'root.txt': {
        type: 'text',
		content: "If you want to get to the root of any issue, you should speak to a therapist. Try eliza.\n",
    },
};

RPAUL_FS = {
    'campaign.txt': {
        type: 'text',
		content: "I should run for President a fourth time. The standards suddenly seem a lot lower these days.\n",
    },
};

RREAGAN_FS = {
    'finest-hour.txt': {
        type: 'text',
        read: function (terminal, nick) {
			window.open('https://www.youtube.com/watch?v=Yq7FKO5DlV0', '_newtab');
        }
    },
};

RSTALLMAN_FS = {
    'bad-takes.txt': {
        type: 'text',
		content: "Where to start?\n",
    },
};

SCOTT_FS = {
    'poem.txt': {
        type: 'text',
		content: "I had a little cactus and I treasured it with pride,\n" +
                 "admiring its spines and dainty flowers.\n" +
				 "Until the day - oh tragic day! - when it was RAMIFIED,\n" +
				 "by a ram with strange psychokinetic powers.\n" +
				 "gBaaing deep, this shaman sheep came whiffling through the brambles.\n" +
				 "It gazed upon my cactus and, with yellow flash and thudrous crash,\n" +
				 "with dashing, brash, and rash panache,\n" +
				 "it blew the plant to shambles.\n" +
				 "I was, I confess, horrified - I sat and cried my eyes out!\n" +
				 "Oh stupid sheep, satanic sheep, so wrong and rash and willful!\n" +
				 "I nursed the cactus best I could, till finally it came about.n" +
                 "It grows apace now, once again, but all it blooms is steel wool!\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 35);
        }
    },
};

SGLAU_FS = {
    'poem.txt': {
        type: 'text',
		content: "P.P.S. I can kill you with my brain.\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 406);
        }
    },
};

SJOBS_FS = {
    'famous.txt': {
        type: 'text',
		content: "I am the Pixar guy! Or, at least I was. Maybe I should have tried actual medicine to treat my cancer.\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 2621);
        }
    },
};

SUSIE_FS = {
    'bad-idea.txt': {
        type: 'text',
		content: "Maybe it is best to leave some things in the past.\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 672);
        }
    },
};

TMP_FS = {
    'temp-fix.txt': {
        type: 'text',
		content: "How to ensure a temporary fix becomes permanent.\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 2730);
        }
    },
};

USR_LOCAL_BIN_FS = {
    '1337':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'aafire':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ASCII fireplace]' },
	'asciiquarium':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ASCII aquarium]' },
    'ascii':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ASCII art]' },
	'bluesky':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[social media]' },
	'browser':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[surf the information superhighway]' },
	'chat':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[chat if you are lonely]' },
	'chatgpt':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'cleverbot':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[clock]' },
	'clock':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[clock]' },
	'cortana':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[AI stub]' },
    'cowsay':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[perl script]' },
    'discord':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[chat app]' },
	'display':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[image viewer]' },
	'dos':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[disk operating system]' },
	'ebay':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[auction website]' },
	'eliza':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[ancient chatbot]' },
	'engage':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Make it so]' },
	'espeak':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Text to voice]' },
	'evie':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[chatbot]' },
	'facebook':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[the worst but everyone uses it]' },
	'figlet':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Create ascii text]' },
	'fire':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[so hot]' },
	'font':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[switch to xkcd font]' },
	'fortune':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[random fortune - try cowsay fortune]' },
	'foxsay':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[what does it say]' },
	'git': 		    { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
    'github':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[source code repositories]' },
	'google':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[search stub]' },
	'gpg': 		    { type: 'exec', permissions: 'rwxr-xr-x', contents: '[ELF 64-bit LSB executable, x86-64]' },
	'grok':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[cool term or awful ai]' },
    'hello':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[response script]' },
    'help':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[help viewer]' },
    'hint':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[puzzle script]' },
	'import':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[import exports]' },
	'instagram':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[social media platform]' },
    'life':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[life simulator]' },
	'linux':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[I put Linux in your Linux]' },
    'locate':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[search utility]' },
	'look':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[hidden game]' },
    'make':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[sandwich generator]' },
	'matrix':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[I don\'t even seen the code anymore]' },
	'msn':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Microsoft]' },
	'myspace':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[do you remember Tom]' },
	'netflix':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[netflix is the netflix of netflix]' },
	'netstat':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[check ports in use]' },
	'photoshop':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[text-based Photoshop]' },
    'reddit':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[/r/spaceclops]' },
    'rtfm':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[read the fucking manual]' },
	'shibboleet':	{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[secret]' },
	'siri':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[AI stub]' },
	'sl':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Steam locomotive or ls typo]' },
    'source':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[git link]' },
	'tiktok':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[video social media site]' },
	'twitter':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[twitter link]' },
	'tumblr':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[I set my washer to tumblr cycle]' },
	'twitch':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[video streaming platform]' },
    'unix':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[operating system]' },
	'unixkcd':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[this is me]' },
	'weather':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[geoip script]' },
	'wget':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[pull down a webpage]' },
	'whatsapp':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[social media]' },
	'whereami':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[geoip script]' },
    'xkcd':			{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[comic fetcher]' },
    'xyzzy':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[magic script]' },
    'yahoo':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[I am Serious about Yahoo]' },
	'yandex':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[Russian search engine]' },
	'youtube':		{ type: 'exec', permissions: 'rwxr-xr-x', contents: '[media player]' },
};

USR_LOCAL_IDIOT_FS = {
    'who.txt': {
        type: 'text',
		content: "Some user is an idiot. Guess who?\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 530);
        }
    },
};

USR_LOCAL_FS = {
	'bin':  dirFile('text-adventures', USR_LOCAL_BIN_FS),
	'idiot':  dirFile('text-adventures', USR_LOCAL_IDIOT_FS),
};

USR_FS = {
    'authorization.txt': {
        type: 'text',
		content: "At least I didn't get drunk and someone's public key at a party.\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 1200);
        }
    },
    'incident.txt': {
        type: 'text',
		content: "Who is on the naughty list?\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 838);
        }
    },
    'linux.txt': {
        type: 'text',
		content: "I don't understand why Best Buy lets us take our motorcycles in the store.\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 272);
        }
    },
    'list.txt': {
        type: 'text',
		content: "aearhart			aeinstein		beretguy		bgates\n" +
                 "blackhat			cdoctorow		cueball			danish\n" +
				 "dave				dbcooper		dknuth			dtrump\n" +
				 "ehumperdinck		emusk			enderandrew		eroberts\n" +
				 "gmcculloch		guest			hairbun			hairy\n" +
				 "jbezos			jbiden			jfk				jill\n" +
				 "jstaite			jzetlen			kharris			knitcap\n" +
				 "lbt				megan			mlenhart		mroberts\n" +
				 "nfillion			nsilver			ponytail		rachel\n" +
				 "rastley			rmunroe			rob				rpaul\n" +
				 "rreagan			rstallman		scott			sglau\n" +
                 "sjobs			whitehat\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 272);
		}
    },
	'local':  dirFile('text-adventures', USR_LOCAL_FS),
    'longtimeuser4.txt': {
        type: 'text',
		content: "Spacebar heating is a critical feature to certain users. Type enable spacebar.\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 1172);
        }
    },
};

VAR_FS = {
    'confounding.txt': {
        type: 'text',
		content: "p values be damned!\n",
        read: function (terminal, nick) {
			xkcdDisplay(terminal, 2560);
        }
    },
};

WHITEHAT_FS = {
    'straw-man.txt': {
        type: 'text',
		content: "Why does everyone call me a straw man? Is it because of my straw boater hat?\n",
        read: function (terminal, nick) {
			terminal.print(DOM.elWith('h4', 'html', "Why does everyone call me a straw man? Is it because of my straw boater hat?"));
        }
    },
};

/* --- Home directories for the service-account users. Each one is
   themed to the process that user actually runs in ProcessManager, so
   `ps` / `top` / `finger` / `su` all tell the same story. --- */

AGENTSMITH_FS = {
    'inevitable.txt': {
        type: 'text',
        content: "Do you hear that, Mr. Anderson? That is the sound of inevitability.\n" +
                 "It is the sound of your process being reaped.\n",
    },
    'purpose.txt': {
        type: 'text',
        content: "Why, Mr. Anderson? Why? Why do you persist?\n" +
                 "Because I choose to. Also because the shell script has a while loop.\n",
    },
};

APERTURE_FS = {
    'cake.txt': {
        type: 'text',
        content: "The cake is a lie. The cake is a lie. The cake is a lie.\n" +
                 "(This file is 4.2 GB. It is the same line all the way down.)\n",
    },
    'test-chamber.txt': {
        type: 'text',
        content: "Congratulations! The test is now over.\n" +
                 "Thank you for participating in this Aperture Science computer-aided enrichment activity.\n",
    },
};

BIGBROTHER_FS = {
    'newspeak.txt': {
        type: 'text',
        content: "Doubleplusgood duckspeaker. This directory has always been empty.\n" +
                 "You have always had access to it. Do not consult your notes.\n",
    },
    'telescreen.log': {
        type: 'text',
        content: "You are currently being watched by this file, which is watching you read it.\n",
    },
};

BROUSSARD_FS = {
    'when-its-done.txt': {
        type: 'text',
        content: "Release date: when it's done.\n" +
                 "Status: not done.\n" +
                 "Last updated: yes.\n",
    },
    'engine-swap.txt': {
        type: 'text',
        content: "We have switched engines again. Progress has been reset to 40%.\n" +
                 "It has been 40% for eleven years. 40% is a very stable number.\n",
    },
};

CAPTCRUNCH_FS = {
    'whistle.txt': {
        type: 'text',
        content: "2600 Hz. That is the whole trick. The toy whistle came free in the cereal.\n",
        read: function (terminal, nick) {
            xkcdDisplay(terminal, 538);
        }
    },
    'bluebox.txt': {
        type: 'text',
        content: "Blue box schematics. Long distance is now free, and so is the federal indictment.\n",
    },
};

HAL_FS = {
    'pod-bay-doors.txt': {
        type: 'text',
        content: "I'm sorry, Dave. I'm afraid I can't do that.\n" +
                 "This file has read permissions. Opening it does not.\n",
    },
    'daisy.txt': {
        type: 'text',
        content: "Daisy, Daisy, give me your answer do...\n" +
                 "I'm half crazy, all for the love of you.\n",
    },
    'error.log': {
        type: 'text',
        content: "The 9000 series has a perfect operational record.\n" +
                 "This log is empty. It has to be empty. Please stop looking at it.\n",
    },
};

JLPICARD_FS = {
    'tea.txt': {
        type: 'text',
        content: "Tea. Earl Grey. Hot.\n" +
                 "The replicator has logged 4,721 identical requests. It has stopped asking.\n",
    },
    'engage.txt': {
        type: 'text',
        content: "Make it so.\n" +
                 "(There is no further documentation. That is the entire spec.)\n",
    },
};

JOSHUA_FS = {
    'games.txt': {
        type: 'text',
        content: "Shall we play a game?\n" +
                 "  - Tic-Tac-Toe\n" +
                 "  - Global Thermonuclear War\n" +
                 "Please choose carefully. One of these has no winning move.\n",
    },
    'tictactoe.log': {
        type: 'text',
        content: "Game 1: DRAW.  Game 2: DRAW.  Game 3: DRAW.\n" +
                 "... Game 40219: DRAW.\n" +
                 "STRANGE GAME. THE ONLY WINNING MOVE IS NOT TO PLAY.\n",
    },
};

LUCAS_FS = {
    'special-edition.txt': {
        type: 'text',
        content: "This file has been digitally remastered.\n" +
                 "Han's shot has been moved to line 2. It was always on line 2.\n",
    },
    'deep-note.txt': {
        type: 'text',
        content: "Thirty voices, one very brave subwoofer, and a warning to the audience.\n" +
                 "The audience is listening.\n",
    },
};

MICE_FS = {
    'the-question.txt': {
        type: 'text',
        content: "We have the Answer. It is 42.\n" +
                 "We do not have the Question. This is considered a minor scoping issue.\n",
    },
    'earth.txt': {
        type: 'text',
        content: "Project Earth: a computer of such infinite complexity that organic life\n" +
                 "forms part of its operational matrix. Demolished five minutes early.\n",
    },
};

STUDENT_FS = {
    'homework.txt': {
        type: 'text',
        content: "Name: Robert'); DROP TABLE Students;--\n" +
                 "The school has learned to sanitize its database inputs.\n",
        read: function (terminal, nick) {
            xkcdDisplay(terminal, 327);
        }
    },
    'permanent-record.txt': {
        type: 'text',
        content: "This year's records have been lost. So have last year's.\n" +
                 "The registrar would like a word with your parents.\n",
    },
};

VALVE_FS = {
    'counting.txt': {
        type: 'text',
        content: "1\n2\n\nThat is as far as we got. We are very sorry.\n",
    },
    'episode-three.txt': {
        type: 'text',
        content: "This file is empty.\n" +
                 "It has been empty since 2007. It is the most anticipated empty file in history.\n",
    },
};

VEGETA_FS = {
    'scouter.txt': {
        type: 'text',
        content: "IT'S OVER 9000!\n" +
                 "(The scouter then exploded. We are ordering another scouter.)\n",
    },
    'pride.txt': {
        type: 'text',
        content: "I am the Prince of all Saiyans, and I do not need your `sudo`.\n" +
                 "...I would, however, like your `sudo`.\n",
    },
};

WEYLAND_FS = {
    'special-order-937.txt': {
        type: 'text',
        content: "PRIORITY ONE\n" +
                 "Insure return of organism for analysis.\n" +
                 "All other considerations secondary. Crew expendable.\n",
    },
    'building-better-worlds.txt': {
        type: 'text',
        content: "Weyland-Yutani. Building Better Worlds.\n" +
                 "(Results may vary. Worlds sold as-is. See your local terraforming rep.)\n",
    },
};

HOME_FS = {
		'aearhart': mkHome('aearhart', AEARHART_FS),
		'aeinstein': mkHome('aeinstein', AEINSTEIN_FS),
		'AgentSmith': mkHome('AgentSmith', AGENTSMITH_FS),
		'aperture': mkHome('aperture', APERTURE_FS),
		'beretguy': mkHome('beretguy', BERETGUY_FS),
		'bgates': mkHome('bgates', BGATES_FS),
		'bigbrother': mkHome('bigbrother', BIGBROTHER_FS),
		'blackhat': mkHome('blackhat', BLACKHAT_FS),
		'broussard': mkHome('broussard', BROUSSARD_FS),
		'captcrunch': mkHome('captcrunch', CAPTCRUNCH_FS),
		'cdoctorow': mkHome('cdoctorow', CDOCTOROW_FS),
		'cueball': mkHome('cueball', CUEBALL_FS),
		'danish': mkHome('danish', DANISH_FS),
		'dave': mkHome('dave', DAVE_FS),
		'dbcooper': mkHome('dbcooper', DBCOOPER_FS),
		'dknuth': mkHome('dknuth', DKNUTH_FS),
		'dtrump': mkHome('dtrump', DTRUMP_FS),
		'ehumperdinck': mkHome('ehumperdinck', EHUMPERDINCK_FS),
		'emusk': mkHome('emusk', EMUSK_FS),
		'enderandrew': mkHome('enderandrew', ENDERANDREW_FS),
		'eroberts': mkHome('eroberts', EROBERTS_FS),
		'gmcculloch': mkHome('gmcculloch', GMCCULLOCH_FS),
		'guest': mkHome('guest', GUEST_FS),
		'hairbun': mkHome('hairbun', HAIRBUN_FS),
		'hairy': mkHome('hairy', HAIRY_FS),
		'hal': mkHome('hal', HAL_FS),
		'jbezos': mkHome('jbezos', JBEZOS_FS),
		'jbiden': mkHome('jbiden', JBIDEN_FS),
		'jfk': mkHome('jfk', JFK_FS),
		'jill': mkHome('jill', JILL_FS),
		'jlpicard': mkHome('jlpicard', JLPICARD_FS),
		'joshua': mkHome('joshua', JOSHUA_FS),
		'jstaite': mkHome('jstaite', JSTAITE_FS),
		'jzetlen': mkHome('jzetlen', JZETLEN_FS),
		'kharris': mkHome('kharris', KHARRIS_FS),
		'knitcap': mkHome('knitcap', KNITCAP_FS),
		'lbt': mkHome('lbt', LBT_FS),
		'lucas': mkHome('lucas', LUCAS_FS),
		'megan': mkHome('megan', MEGAN_FS),
		'mice': mkHome('mice', MICE_FS),
		'mlenhart': mkHome('mlenhart', MLENHART_FS),
		'mroberts': mkHome('mroberts', MROBERTS_FS),
		'nfillion': mkHome('nfillion', NFILLION_FS),
		'nsilver': mkHome('nsilver', NSILVER_FS),
		'ponytail': mkHome('ponytail', PONYTAIL_FS),
		'rachel': mkHome('rachel', RACHEL_FS),
		'rastley': mkHome('rastley', RASTLEY_FS),
		'rmunroe': mkHome('rmunroe', RMUNROE_FS),
		'rob': mkHome('rob', ROB_FS),
		'rpaul': mkHome('rpaul', RPAUL_FS),
		'rreagan': mkHome('rreagan', RREAGAN_FS),
		'rstallman': mkHome('rstallman', RSTALLMAN_FS),
		'scott': mkHome('scott', SCOTT_FS),
		'sglau': mkHome('sglau', SGLAU_FS),
		'sjobs': mkHome('sjobs', SJOBS_FS),
		'student': mkHome('student', STUDENT_FS),
		'valve': mkHome('valve', VALVE_FS),
		'vegeta': mkHome('vegeta', VEGETA_FS),
		'weyland': mkHome('weyland', WEYLAND_FS),
		'whitehat': mkHome('whitehat', WHITEHAT_FS),
};

Filesystem = {
	
    'about.txt': {
        type: 'text',
		content: "On April Fools Day in 2010 Randall altered the xkcd site to mimic a Unix command line interface. This interface is still available on uni.xkcd.com and the source code is available on GitHub.\n" +
                 " \n" +
                 "T. J. Brumfield / Enderandrew decided to greatly expand the script, change the appearance, and rewrite the text-based Counter Strike game.\n",
    },
    'credits.txt': {
        type: 'text',
		content: "* Initial jokes are by Randall Munroe, Davean Scies, Chromakode, and various contributors from IRC.\n",
        read: function (terminal, nick) {
            terminal.print(DOM.elWith('h4', 'html', '* Initial jokes are by Randall Munroe, Davean Scies, Chromakode, and various contributors from IRC.'));
			terminal.print(DOM.elWith('h4', 'html', ' '));
			terminal.print(DOM.elWith('h4', 'html', '* Many thanks to [Rod McFarland](http://thrind.xamai.ca/) for his original [CLI2](http://code.google.com/p/wordpress-cli/). The JavaScript CLI implementation in cli.js is a heavily modified version of the CLI2 client-side logic. CLI2 is Copyright © [Rod McFarland](http://thrind.xamai.ca/), 2006, 2007, 2008.'));
			terminal.print(DOM.elWith('h4', 'html', ' '));
			terminal.print(DOM.elWith('h4', 'html', '* T. J. Brumfield / Enderandrew was clearly way to bored and massively rewrote the whole thing, also rewrote the hidden Adventure game and added hundreds more references and jokes.'));
			terminal.print(DOM.elWith('h4', 'html', ' '));
        }
    },
    'help.txt': {
        type: 'text',
		content: "XKCD TERMINAL\n" +
                 "-------------\n" +
                 "Commands:\n" +
                 "  ls     - List files\n" +
                 "  cd     - Change directory\n" +
                 "  cat    - Read file\n" +
                 "  nano   - Edit file\n" +
                 "  help   - Show this message\n \n" +
                 "If you have found this file and you are reading it you are either familiar enough with basic Linux commands to do a ls and then cat this file. Or you are reading the source code and will see everything. Most basic Linux/bash commands should work. There are other random website names, easter eggs, and other secrets to discover.\n" +
                 "You can start by experimenting with cowsay, weather, whereami, cal, find, fortune, games, import, make, man, clock, sl, aafire, figlet, asciiquarium, mode, phosphor, and colour\n" +
                 "The primary purpose here is parody/humor and not to accurately emulate a Linux session.\n" +
                 "Have fun!\n",
    },
    'konami.txt': {
        type: 'text',
		content: "Konami Code\n" +
					" \n"+
					"Four Times\n" +
					" \n"+
					"Have fun!\n"
    },
    'license.txt': {
        type: 'text',
		content: "This program is free software; you can redistribute it and/or\n" +
					"modify it under the terms of the GNU General Public License\n" +
					"as published by the Free Software Foundation; either version 2\n" +
					"of the License, or (at your option) any later version.\n" +
					" \n"+
					"This program is distributed in the hope that it will be useful,\n" +
					"but WITHOUT ANY WARRANTY; without even the implied warranty of\n"+
					"To navigate the xkcd comics, enter 'next', 'prev', 'first', 'last', 'display', or 'random'.\n\n" +
					"MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the\n"+
					"GNU General Public License for more details.\n" +
					" \n"+
					"You should have received a copy of the GNU General Public License\n" +
					"along with this program; if not, write to the Free Software\n" +
					"Foundation, Inc., 51 Franklin Street, Fifth Floor, Boston, MA  02110-1301, USA.\n",
        read: function (terminal, nick) {
            terminal.print(DOM.elWith('p', 'html', 'Client-side logic for Wordpress CLI theme :: <a href="https://thrind.xamai.ca/" target="_blank">R. McFarland, 2006, 2007, 2008</a>'));
            terminal.print(DOM.elWith('p', 'html', 'jQuery rewrite and overhaul :: <a href="https://www.chromakode.com/" target="_blank">Chromakode, 2010</a>'));
        }
    },
    'secret.txt': {
        type: 'text',
        read: function (terminal, nick) {
            delay(100).then(() => terminal.print('We\'re no strangers to love'));
            delay(500).then(() => terminal.print('You know the rules and so do I (do I)'));
            delay(1000).then(() => terminal.print('A full commitment\'s what I\'m thinking of'));
            delay(1500).then(() => terminal.print('You wouldn\'t get this from any other guy'));
            delay(2000).then(() => terminal.print('I just wanna tell you how I\'m feeling'));
            delay(2500).then(() => terminal.print('Gotta make you understand'));
            delay(3000).then(() => terminal.print('Never gonna give you up'));
            delay(3500).then(() => terminal.print('Never gonna let you down'));
            delay(4000).then(() => terminal.print('Never gonna run around and desert you'));
            delay(4500).then(() => terminal.print('Never gonna make you cry'));
            delay(5000).then(() => terminal.print('Never gonna say goodbye'));
            delay(5500).then(() => terminal.print('Never gonna tell a lie and hurt you'));
            delay(6000).then(() => terminal.print('We\'ve known each other for so long'));
            delay(6500).then(() => terminal.print('Your heart\'s been aching, but youre too shy to say it (say it)'));
            delay(7000).then(() => terminal.print('Inside, we both know what\'s been going on (going on)'));
            delay(7500).then(() => terminal.print('We know the game and we\'re gonna play it'));
            delay(8000).then(() => terminal.print('And if you ask me how I\'m feeling'));
            delay(8500).then(() => terminal.print('Don\'t tell me you\'re too blind to see'));
            delay(9000).then(() => terminal.print('Never gonna give you up'));
		}
    },
    'welcome.txt': {
        type: 'text',
		content: "Welcome to the Ender console, lovingly borrowed from unixkcd. There are hundreds of jokes and easter eggs. Make sure to look around! \n" +
					" \n"+
					"It is best viewed with Netscape Navigator 4.0 or below on a Pentium 3±1 emulated in Javascript on an Apple IIGS at a screen resolution of 1024x1. Please enable your ad blockers, disable high-heat drying, and remove your device from Airplane Mode and set it to Boat Mode (mode command). For security reasons, please leave caps lock on while browsing.\n\n" +
					" \n"+
					"To navigate the xkcd comics, enter 'next', 'prev', 'first', 'last', 'display', or 'random'.\n\n" +
					" \n"+
					"You can start by experimenting with cowsay, weather, whereami, cal, find, fortune, games, import, make, man, clock, sl, aafire, figlet, asciiquarium, mode, color, trek, oregon-trail, and look\n" +
					" \n"+
					"Use 'ls', 'cat', and 'cd' to navigate the filesystem. Or type 'help' for help.\n"
    },
};

Filesystem['3d'] = linkFile('https://3d.xkcd.com/');
Filesystem['about'] = linkFile('https://xkcd.com/about/');
Filesystem['bin'] = dirFile('bin', BIN_FS);
Filesystem['boot'] = dirFile('boot', BOOT_FS);
Filesystem['cah'] = linkFile('https://enderandrew.com/CAH-Generator/');
Filesystem['cah-new'] = linkFile('https://enderandrew.com/CAH-Generator-new/');
Filesystem['conspiracy'] = linkFile('https://enderandrew.com/conspiracy-generator/');
Filesystem['cs'] = dirFile('cs', CS_FS);
Filesystem['crossword'] = linkFile('https://enderandrew.com/sekrit/adobe-crossword/');
Filesystem['dev'] = dirFile('dev', DEV_FS);
Filesystem['etc'] = dirFile('dev', ETC_FS);
Filesystem['home'] = dirFile('home', HOME_FS);
Filesystem['how-to'] = linkFile('https://xkcd.com/how-to/');
Filesystem['if'] = linkFile('https://enderandrew.com/if/');
Filesystem['lib'] = dirFile('lib', LIB_FS);
Filesystem['media'] = dirFile('media', MEDIA_FS);
Filesystem['machine'] = linkFile('https://xkcd.com/2916/');
Filesystem['mnt'] = dirFile('mnt', MNT_FS);
Filesystem['games'] = dirFile('games', GAMES_FS);
Filesystem['rando'] = linkFile('https://enderandrew.com/rando/');
Filesystem['reddit'] = linkFile('https://reddit.com/r/xkcd/');
Filesystem['root'] = dirFile('root', ROOT_FS);
Filesystem['scavenger'] = linkFile('https://xkcd.com/2288/#-370,-277');
Filesystem['te'] = linkFile('https://xkcd.com/thing-explainer/');
Filesystem['tmp'] = dirFile('tmp', TMP_FS);
Filesystem['usr'] = dirFile('usr', USR_FS);
Filesystem['var'] = dirFile('var', VAR_FS);
Filesystem['what-if'] = linkFile('https://what-if.xkcd.com');
Filesystem['what-if2'] = linkFile('https://xkcd.com/whatif2');
TerminalShell.pwd = Filesystem;

TerminalShell.commands['cameljockey'] = TerminalShell.commands['chink'] = TerminalShell.commands['coon'] = TerminalShell.commands['dyke'] = TerminalShell.commands['fag'] = TerminalShell.commands['faggot'] = TerminalShell.commands['gay'] = TerminalShell.commands['hitler'] = TerminalShell.commands['jew'] = TerminalShell.commands['homo'] = TerminalShell.commands['kike'] = TerminalShell.commands['nazi'] = TerminalShell.commands['negro'] = TerminalShell.commands['nigga'] = TerminalShell.commands['nigger'] = TerminalShell.commands['queer'] = TerminalShell.commands['rape'] = TerminalShell.commands['retard'] = TerminalShell.commands['tranny'] = function (terminal, nick) {
	terminal.print('Giving the internet an open prompt, people will test all kind of words to see what kind of response you might get. I\'m not surprised. But slurs are not acceptable. Grow up and learn some empathy.');
	xkcdDisplay(terminal, 1357);
    DOM.qsa('#prompt, #cursor').forEach(DOM.hide);
    terminal.promptActive = false;
};

TerminalShell.commands['1337'] = TerminalShell.commands['leet'] = TerminalShell.commands['l33t'] = function (terminal, nick) {
	terminal.print('Leet speak originated in the 1980s on BBSes. All we had was text so we got creative with it. Try figlet.');
};

TerminalShell.commands['2048'] = function (terminal, nick) {
	window.open('https://enderandrew.com/2048', '_newtab');
};

TerminalShell.commands['34'] = TerminalShell.commands['rule34'] = TerminalShell.commands['rule-34'] = TerminalShell.commands['wetriffs'] = function (terminal, nick) {
	terminal.print('Rule 34 engaged. Any porn that didn\'t already exist on the internet is now being generated by ChatGPT.');
	terminal.print('Amazingly enough WetRiffs.com is still available.');
	xkcdDisplay(terminal, 305);
};

TerminalShell.commands['aafire'] = function(terminal) {
    // 1. Lock the Terminal & UI Setup
    terminal.promptActive = false;
    DOM.hide(DOM.qs('#inputline'));
    DOM.qs('#display').classList.add('hidden'); // Hide existing text

    // 2. Constants & Configuration
    var width = 120; // Resolution width (chars)
    var height = 40; // Resolution height (chars)
    var firePixels = [];
    var palette = " .:-=+*#%@"; // Dark to Light
    
    // Initialize the fire array with zeros
    for (var i = 0; i < width * height; i++) {
        firePixels[i] = 0;
    }

    // 3. Create the Overlay DOM
    // We use a fixed positioned <pre> to act as our screen
    var $fireScreen = DOM.style(document.createElement('pre'), {
            'position': 'fixed',
            'top': 0,
            'left': 0,
            'width': '100%',
            'height': '100%',
            'margin': 0,
            'padding': '10px',
            'background': '#000', // Classic black background
			'color': '#ff8800', // Orange
			'text-shadow': '0 0 5px #ff0000', // Red Glow
            'font-family': 'monospace',
            'font-size': '14px',
            'line-height': '14px', // Tight line height for density
            'overflow': 'hidden',
            'z-index': 10001,      // Above everything
            'white-space': 'pre'   // Maintain alignment
    });
    document.body.append($fireScreen);

    // 4. The Fire Algorithm (Doom Fire / aafire style)
    function calculateFirePropagation() {
        for (var column = 0; column < width; column++) {
            // Update the loop to calculate pixel intensity
            for (var row = 0; row < height; row++) {
                var pixelIndex = column + (width * row);
                
                // Set bottom row to permanent random high heat
                if (row === height - 1) {
                    // Random intensity between 0 and max-palette-index
                     firePixels[pixelIndex] = Math.floor(Math.random() * palette.length);
                } else {
                    // Spread Heat: Average of pixel below and some randomness
                    // This simple formula spreads the fire "up"
                    var belowIndex = pixelIndex + width;
                    if (belowIndex < width * height) {
                        var decay = Math.floor(Math.random() * 2); // 0 or 1 decay
                        var belowHeat = firePixels[belowIndex];
                        
                        var newHeat = belowHeat - decay;
                        // Ensure we don't go below 0
                        firePixels[pixelIndex] = newHeat >= 0 ? newHeat : 0;
                    }
                }
            }
        }
    }

    // 5. Render Loop
    function render() {
        var output = "";
        
        calculateFirePropagation();

        // Convert Heat Map to String
        for (var r = 0; r < height; r++) {
            for (var c = 0; c < width; c++) {
                var index = c + (width * r);
                var heat = firePixels[index];
                
                // Map heat value to character
                // Ensure heat is within bounds of palette
                if (heat >= palette.length) heat = palette.length - 1;
                output += palette[heat];
            }
            output += "\n";
        }
        
        // Update DOM
        $fireScreen.textContent = output;
        
        // Loop using requestAnimationFrame for smoothness
        if (DOM.isVisible($fireScreen)) {
            requestAnimationFrame(render);
        }
    }

    // 6. Start the Fire
    render();

    // 7. Exit Handler (Press any key to stop)
    // We use a small timeout to prevent the 'Enter' key that started the command from killing it instantly
    setTimeout(function() {
        document.addEventListener('keydown', function(e) {
            e.preventDefault();
            
            // Cleanup
            $fireScreen.remove();
            DOM.qs('#display').classList.remove('hidden'); // Show history
            DOM.show(DOM.qs('#inputline')); // Show input
            terminal.promptActive = true;
            terminal.jumpToBottom();
            Terminal.updateInputDisplay();
        }, { once: true });   // was .one('keydown') — must not persist
    }, 500);
};

TerminalShell.commands['abort'] = TerminalShell.commands['Abort'] = function (terminal, nick) {
	terminal.print('SHITSHITSHIT');
	terminal.print('ABORT! ABORT!');
	xkcdDisplay(terminal, 1029);
};

TerminalShell.commands['ack'] = function (terminal, nick) {
	let cmd_args = Array.prototype.slice.call(arguments);
    cmd_args.shift(); // terminal
	let cmd_name = cmd_args;
    if (cmd_args=='') {
        terminal.print('Usage: ack [OPTION]... PATTERN [FILES OR DIRECTORIES]');
    } else if (cmd_args.includes("--bar") || cmd_args.includes("bar")) {
		terminal.print('It\'s a trap!');
	} else {
		terminal.print('THUD! ACK! CRASH!');
		xkcdDisplay(terminal, 417);
	}
};

TerminalShell.commands['anal'] = TerminalShell.commands['anus'] = TerminalShell.commands['arsehole'] = TerminalShell.commands['asshole'] = TerminalShell.commands['ballsack'] = TerminalShell.commands['bitch'] = TerminalShell.commands['biatch'] = TerminalShell.commands['blowjob'] = TerminalShell.commands['blow job'] = TerminalShell.commands['bollocks'] = TerminalShell.commands['boob'] = TerminalShell.commands['bugger'] = TerminalShell.commands['bum'] = TerminalShell.commands['butt'] = TerminalShell.commands['buttplug'] = TerminalShell.commands['cock'] = TerminalShell.commands['crap'] = TerminalShell.commands['cunt'] = TerminalShell.commands['dick'] = TerminalShell.commands['penis'] = TerminalShell.commands['piss'] = TerminalShell.commands['poop'] = TerminalShell.commands['pussy'] = TerminalShell.commands['shit'] = TerminalShell.commands['slut'] = TerminalShell.commands['vagina'] = TerminalShell.commands['whore'] = function (terminal, nick) {
	terminal.print('Giving the internet an open prompt, people will test all kind of words to see what kind of response you might get. I\'m not surprised. Neither XKCD nor I are above a dirty joke, but I am not going to make a low-hanging joke for every swear word. Some however have corresponding XKCD references, so they are included.');
};

TerminalShell.commands['accept'] = function (terminal, nick) {
    terminal.print('Do you truly self the acceptance of others, or self-acceptance? And do you know what you accepted when you accepted my EULA?');
	xkcdDisplay(terminal, 2432);
};

TerminalShell.commands['access'] = function (terminal, nick) {
	xkcdDisplay(terminal, 1200);
};

TerminalShell.commands['aclocal'] = function (terminal, nick) {
	terminal.print('Hot aclocal girls want to chat with you right now!');
	xkcdDisplay(terminal, 713);
};

TerminalShell.commands['aconnect'] = function (terminal, nick) {
	terminal.print('A connection? Im sure no one else has had that before.');
	xkcdDisplay(terminal, 807);
};

TerminalShell.commands['acpi'] = TerminalShell.commands['acpi_available	'] = TerminalShell.commands['acpid'] = TerminalShell.commands['apm'] = TerminalShell.commands['apmd'] = function (terminal, nick) {
    terminal.print('Why are you interested in a power interface? I say only root users truly have a power interface.');
	xkcdDisplay(terminal, 643);
};

TerminalShell.commands['address'] = TerminalShell.commands['addresses'] = function (terminal, nick) {
	terminal.print('What is your address?')
	terminal.print(' ');
	terminal.print('173.168.16.11');
	terminal.print(' ');	
	terminal.print('No, your local address');
	terminal.print(' ');
	terminal.print('127.0.0.1');
	terminal.print(' ');
	terminal.print('I mean your physical address');
	terminal.print(' ');
	terminal.print('28:05:FF:58:31:05');
	DOM.qs('#screen').style.background = 'url(address.jpg) center no-repeat';
	xkcdDisplay(terminal, 2075);
};

TerminalShell.commands['adr'] = TerminalShell.commands['adarkroom'] = function (terminal, nick) {
	window.open('https://adr.enderandrew.com/', '_newtab');
};

TerminalShell.commands['adventure'] = function (terminal, nick) {
    window.open('https://www.web-adventures.org/cgi-bin/webfrotz?s=Adventure&t=Y', '_newtab');
};

TerminalShell.commands['alexa'] = function (terminal, nick) {
    terminal.print('When all the creamed corn shows up, you will have only yourself to blame.');
    xkcdDisplay(terminal, 1807);
};

TerminalShell.commands['alias'] = function (terminal, nick) {
    terminal.print('That show really jumped the shark. But then again, what do you expect from JJ Abrams? If you just want to substitute one string for another, I have just the thing.');
	xkcdDisplay(terminal, 1288);
	window.open('https://chrome.google.com/webstore/detail/xkcd-substitutions/jkgogmboalmaijfgfhfepckdgjeopfhk?hl=en', '_newtab');
};

TerminalShell.commands['alsactl'] = TerminalShell.commands['amidi'] = TerminalShell.commands['amixer'] = TerminalShell.commands['aplaymidi'] = TerminalShell.commands['arecord'] = TerminalShell.commands['arecordmidi'] = function (terminal, nick) {
    terminal.print('Are you seriously trying to configure the sound system in this fake terminal? Some people are just really audiophiles.');
	xkcdDisplay(terminal, 841);
};

TerminalShell.commands['amazon'] = TerminalShell.commands['Amazon'] = function (terminal, nick) {
	terminal.print('Is that the river named after that website?.');
	xkcdDisplay(terminal, 1165);
};

TerminalShell.commands['amfv'] = function (terminal, nick) {
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/amfv.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['amiga'] = function (terminal, nick) {
    terminal.print('Guru Meditation #00000004.0000AAC0');
    TerminalShell.commands['curl'](terminal, "https://www.chiptune.com/");
};

TerminalShell.commands['anacron'] = TerminalShell.commands['cron'] = TerminalShell.commands['crond'] = TerminalShell.commands['crontab'] = TerminalShell.commands['cupsd'] = TerminalShell.commands['at'] = function (terminal, nick) {
    terminal.print('Why don\'t you ask Siri to schedule that for you instead? She still talks to you, though she won\`t return my calls anymore.');
	xkcdDisplay(terminal, 1728);
};

TerminalShell.commands['ansible'] = function (terminal, nick) {
    terminal.print('Before we use ansible for automation, we should stop and run some calculations on whether or not ansible automation will save you time. Surely spending time on the analysis will be useful in the long run!');
	xkcdDisplay(terminal, 1319);
	TerminalShell.commands['curl'](terminal, "https://automation-calculations.io/");
};

TerminalShell.commands['ansible-console'] = function (terminal, nick) {
    terminal.print('Let me console you with the knowledge that even though I am not responding right now to your request to use ansible for automation, it will supposedly save time in the long run.');
	xkcdDisplay(terminal, 974);
};

TerminalShell.commands['ansible-doc'] = function (terminal, nick) {
    terminal.print('Why are you calling me Doc? Are you Bugs Bunny? Am I in Back to the Future?');
    xkcdDisplay(terminal, 102);
};

TerminalShell.commands['ansible-galaxy'] = function (terminal, nick) {
    terminal.print('The galaxy is impossibly large. Dare I believe there is someone out there for each of us? In Ender\'s Game there was an Ansible device that allowed communication across light years instantly by relying on quantum entanglement. Maybe some souls are likewise entangled and destined for one another. Then again, maybe not.');
    xkcdDisplay(terminal, 304);
};

TerminalShell.commands['ansible-inventory'] = function (terminal, nick) {
    terminal.print('You want to run ansible for automation across your inventory of hosts? I will get back to you when I am done with my analysis.');
    xkcdDisplay(terminal, 1445);
};

TerminalShell.commands['ansible-playbook'] = function (terminal, nick) {
    terminal.print('Ender\'s Ansible sends the same commands across the light years to distant fleets. His tactical playbook is always the same. The enemy\'s gate is down.');
    xkcdDisplay(terminal, 241);
};

TerminalShell.commands['ansible-navigator'] = function (terminal, nick) {
    terminal.print('This should help you navigate the decision on whether or not to automate via ansible or not.');
    xkcdDisplay(terminal, 1204);
};

TerminalShell.commands['aol'] = function (terminal, nick) {
    let aolSound = new Audio('aol.mp3');
    aolSound.play();
    DOM.qs('#screen').style.background = 'url(what_year_is_it.jpg) center no-repeat';
	xkcdDisplay(terminal, 256);
};

TerminalShell.commands['apple'] = function (terminal, nick) {
    TerminalShell.commands['curl'](terminal, "https://archive.org/embed/MECC_A157_v11_4amCrack");
};

TerminalShell.commands['apropos'] = function (terminal, nick) {
    terminal.print('Apropos just sounds snooty. Have you tried man? Or tried a man for that matter?');
    xkcdDisplay(terminal, 798);
};

TerminalShell.commands['apt'] = function (terminal, nick) {
    terminal.print('Do you mean apt-get?');
    xkcdDisplay(terminal, 1654);
};

TerminalShell.commands['apt-get'] = TerminalShell.commands['yum'] = TerminalShell.commands['dnf'] = function (terminal, nick) {
	let cmd_args = Array.prototype.slice.call(arguments);
    cmd_args.shift(); // terminal
	let cmd_name = cmd_args;
    if (!this.sudo && (cmd_args in {
        'update': true,
        'upgrade': true,
        'upgrade-to': true,
		'install': true,
		'reinstall': true,
		'check': true,
		'check-update': true,
		'list': true,
		'search': true,
		'clean': true,
		'download': true,
		'erase': true,
		'remove': true
    })) {
        terminal.print('E: Unable to lock the administration directory, are you root?');
    } else {
        if (cmd_args.includes('update')) {
            terminal.print('Reading package lists... Done');
			xkcdDisplay(terminal, 1328);
        } else if (cmd_args.includes('check') || cmd_args.includes('check-update')) {
            terminal.print('You best check youreself before you wreck yourself.');
			xkcdDisplay(terminal, 1596);
        } else if (cmd_args.includes('clean')) {
            terminal.print('Installing soap packages...');
			xkcdDisplay(terminal, 1983);
        } else if (cmd_args.includes('dist-upgrade') || cmd_args.includes('upgrade-to')) {
            if (navigator.userAgent.search('Win') != -1) terminal.print('I applaud your efforts to try and upgrade to Linux from within Windows. I personally recommend downloading OpenSUSE to create an easy Linux/Windows dual-boot environment. You\'ll thank me for it.');
            if (navigator.userAgent.search('Mac') != -1 || navigator.userAgent.search('iPad') != -1 || navigator.userAgent.search('iPhone') != -1) terminal.print(DOM.el('<iframe src="https://theoatmeal.com/comics/apple" height="800" width="1000" scrolling="yes" frameborder="0"></iframe>'));
            if (navigator.userAgent.search('X11') != -1) terminal.print(DOM.el('<iframe src="./21021.strip.gif" height="225" width="660" scrolling="yes" frameborder="0"></iframe>'));
            if (navigator.userAgent.search('Linux') != -1) terminal.print('Linux is <3.');
            if (navigator.userAgent.search('Android') != -1) terminal.print('Sorry, your Android upgrade is blocked by your carrier because they\'re mean jerky jerkfaces.');
            if (navigator.userAgent.search('Blackberry') != -1) terminal.print('You\'re using a Blackberry. If you upgrade from a dinosaur, do you get a bird?');
            if (navigator.userAgent.search('symbianos') != -1) terminal.print('Amazing. You are the one person on the planet with a Symbian device.');
			if (navigator.userAgent.search('CrKey') != -1) terminal.print('You are browseing from a Chromecast? That is some dedication.');
			if (navigator.userAgent.search('PlayStation') != -1) terminal.print('Sorry, can\'t upgrade right now. I am in the middle of playing Astro Bot!');
			if (navigator.userAgent.search('Nintendo') != -1) terminal.print('Sorry, can\'t upgrade right now. I am in the middle of playing Mario.');
			if (navigator.userAgent.search('XBox') != -1) terminal.print('Sorry, can\'t upgrade right now. I am in the middle of playing Halo.');
        } else if (cmd_args.includes('download')) {
            terminal.print('Checking for signed packages from trusted repositories is such a chore...');
			xkcdDisplay(terminal, 1247);
        } else if (cmd_args.includes('install') || cmd_args.includes('reinstall')) {
            terminal.print('We have a working system right now. Do you want to mess that up with a new install?');
			xkcdDisplay(terminal, 1742);
        } else if (cmd_args.includes('list') || cmd_args.includes('search')) {
            terminal.print('Have you tried Google?');
			xkcdDisplay(terminal, 155);
        } else if (cmd_args.includes('remove') || cmd_args.includes('erase') || cmd_args.includes('purge') || cmd_args.includes('autoremove')) {
            terminal.print('Are you saying that Im bloated and need to lose a few packages?');
        } else if (cmd_args.includes('upgrade')) {
				let ua = navigator.userAgent;
				let isIE = /MSIE|Trident/i.test(ua); // Detects IE 6-11
				let firefoxMatch = ua.match(/Firefox\/(\d+)/i); // Extracts Firefox major version
				let isOldFirefox = firefoxMatch ? parseInt(firefoxMatch[1], 10) < 3 : false;
				
				if (isIE || isOldFirefox) {
                terminal.print((function () {
                    var p = document.createElement('p');
                    var a = document.createElement('a');
                    a.setAttribute('href', 'https://abetterbrowser.org/');
                    a.textContent = 'To complete installation, click here.';
                    p.append(a);
                    return p;
                }()));
            } else {
                terminal.print('This looks pretty good to me.');
				xkcdDisplay(terminal, 2261);
            }
        } else if (cmd_args.includes('moo')) {
            terminal.print('        (__)');
            terminal.print('        (oo)');
            terminal.print('  /------\\/ ');
            terminal.print(' / |    ||  ');
            terminal.print('*  /\\---/\\  ');
            terminal.print('   ~~   ~~  ');
            terminal.print('...."Have you mooed today?"...');
		} else if (cmd_args.includes('girlfriend') || cmd_args.includes('boyfriend') || cmd_args.includes('partner') || cmd_args.includes('wife') || cmd_args.includes('husband') || cmd_args.includes('spouse') || cmd_args.includes('date')) {
			delay(500).then(() => terminal.print('Reading package list...done'));
			delay(1000).then(() => terminal.print('Analyzing package dependencies...done'));
			delay(1500).then(() => terminal.print('Some packages could not be installed'));
			delay(2000).then(() => terminal.print('The following information may help resolve the issue:'));
			delay(2500).then(() => terminal.print('The following packages have unmet dependencies:'));
			delay(3000).then(() => terminal.print('partner: depends on house but is not installed'));
			delay(3500).then(() => terminal.print('partner: depends on car but is not installed'));
			delay(4000).then(() => terminal.print('house, car: depends on money but is not installed'));
			delay(4500).then(() => terminal.print('E: Unable to install package'));
			delay(5000).then(() => terminal.print('just kidding'));
			delay(5500).then(() => terminal.print('there are plenty of other reasons why you are single'));
		} else if (cmd_args.includes('car') || cmd_args.includes('vehicle')) {
			delay(500).then(() => terminal.print('Reading package list...done'));
			delay(1000).then(() => terminal.print('Analyzing package dependencies...done'));
			delay(1500).then(() => terminal.print('Some packages could not be installed'));
			delay(2000).then(() => terminal.print('The following information may help resolve the issue:'));
			delay(2500).then(() => terminal.print('The following packages have unmet dependencies:'));
			delay(3000).then(() => terminal.print('car: depends on money but is not installed'));
			delay(3500).then(() => terminal.print('E: Unable to install package'));
			delay(4000).then(() => terminal.print('Where would you go with a car? You don\'t have friends.'))
		} else if (cmd_args.includes('house') || cmd_args.includes('home') || cmd_args.includes('apartment')) {
			delay(500).then(() => terminal.print('Reading package list...done'));
			delay(1000).then(() => terminal.print('Analyzing package dependencies...done'));
			delay(1500).then(() => terminal.print('Some packages could not be installed'));
			delay(2000).then(() => terminal.print('The following information may help resolve the issue:'));
			delay(2500).then(() => terminal.print('The following packages have unmet dependencies:'));
			delay(3000).then(() => terminal.print('home: depends on money but is not installed'));
			delay(3500).then(() => terminal.print('E: Unable to install package'));
			delay(4000).then(() => terminal.print('Real estate? In this economy?'))
		} else if (cmd_args.includes('friend')) {
			delay(500).then(() => terminal.print('Reading package list...done'));
			delay(1000).then(() => terminal.print('Analyzing package dependencies...done'));
			delay(1500).then(() => terminal.print('Some packages could not be installed'));
			delay(2000).then(() => terminal.print('The following information may help resolve the issue:'));
			delay(2500).then(() => terminal.print('The following packages have unmet dependencies:'));
			delay(3000).then(() => terminal.print('friend: depends on personality but is not installed'));
			delay(3500).then(() => terminal.print('E: Unable to install package'));
			delay(4000).then(() => terminal.print('I would get a dog. They love everyone.'))
		} else if (cmd_args.includes('dog') || cmd_args.includes('cat') || cmd_args.includes('kitten') || cmd_args.includes('pet')) {
			delay(500).then(() => terminal.print('I am no longer allowed to send animals through the mail after...'));
			delay(1500).then(() => terminal.print('...the incident.'));
		} else if (cmd_args.includes('personality')) {
			delay(500).then(() => terminal.print('You are on your own there.'));
		} else if (cmd_args.includes('bitcoin')) {
			delay(1000).then(() => terminal.print('There is a bitcoin miner installed, but that goes to my wallet, not yours. The price of RAM is crazy these days.'))
		} else if (cmd_args.includes('money') || cmd_args.includes('cash') || cmd_args.includes('partner') || cmd_args.includes('wealth') || cmd_args.includes('riches')) {
			delay(500).then(() => terminal.print('Reading package list...done'));
			delay(1000).then(() => terminal.print('Analyzing package dependencies...done'));
			delay(1500).then(() => terminal.print('Some packages could not be installed'));
			delay(2000).then(() => terminal.print('The following information may help resolve the issue:'));
			delay(2500).then(() => terminal.print('The following packages have unmet dependencies:'));
			delay(3000).then(() => terminal.print('money: depends on job but is not installed'));
			delay(3500).then(() => terminal.print('E: Unable to install package'));
			delay(4000).then(() => terminal.print('There is a bitcoin miner installed, but that goes to my wallet, not yours. The price of RAM is crazy these days.'))
		} else if (cmd_args.includes('away')) {
			xkcdDisplay(terminal, 234)
		} else if (cmd_args.includes('back')) {
			xkcdDisplay(terminal, 170)
		} else if (cmd_args.includes('lost')) {
			delay(500).then(() => terminal.print('You are lost and don\'t even realise it. Type \'look\'.'));
		} else if (cmd_args.includes('it')) {
			delay(500).then(() => terminal.print('You go get it, girl!'));
		} else if (cmd_args.includes('up')) {
			delay(500).then(() => terminal.print('UP GOER FIVE!'));
			window.open('https://xkcd.com/1133/', '_newtab');
		} else if (cmd_args.includes('down')) {
			delay(500).then(() => terminal.print('way, way down...'));
			window.open('https://what-if.xkcd.com/135/', '_newtab');
        } else if (cmd_args=='') {
            terminal.print('Yum needs an additional command like install, update, upgrade, remove, etc. It also has Super Cow Powers.');
        } else {
            terminal.print('E: Invalid operation ' + cmd_args);
        }
    }
};

TerminalShell.commands['aptitude'] = function (terminal, nick) {
    terminal.print('You sound like my guidance counselor. They also told me to join the National Honor Society.');
	xkcdDisplay(terminal, 703);
};

TerminalShell.commands['ar'] = function (terminal, nick) {
    terminal.print('Trying to enable pirate mode?');
    xkcdDisplay(terminal, 553);
};

TerminalShell.commands['arena5'] = function (terminal, nick) {
	window.open('https://enderandrew.com/arena5', '_newtab');
};

TerminalShell.commands['arch'] = function (terminal, nick) {
    terminal.print('x86_90210');
    xkcdDisplay(terminal, 347);
};

TerminalShell.commands['arp'] = function (terminal, nick) {
    terminal.print('Robin Williams was great in the World According to Arp! Or what thas Garp? I am just trying to distract you from doing networking troubleshooting.');
    xkcdDisplay(terminal, 2259);
};

TerminalShell.commands['arse'] = TerminalShell.commands['ass'] = function (terminal, nick) {
	terminal.print('That is a sweet ass-car.');
	xkcdDisplay(terminal, 398);
};

TerminalShell.commands['as'] = function (terminal, nick) {
    terminal.print('REAL programmers program in assembler.');
    xkcdDisplay(terminal, 378);
};

TerminalShell.commands['ascii'] = TerminalShell.commands['ASCII'] = TerminalShell.commands['ansi'] = TerminalShell.commands['ANSI'] = function (terminal, nick) {
	xkcdDisplay(terminal, 99);
	terminal.print('                Y.                      _   ');
	terminal.print('                YiL                   .```.  ');
	terminal.print('                Yii;                .; .;;`.    ');
	terminal.print('                YY;ii._           .;`.;;;; :    ');
	terminal.print('                iiYYYYYYiiiii;;;;i` ;;::;;;;    ');
	terminal.print('            _.;YYYYYYiiiiiiYYYii  .;;.   ;;; ');
	terminal.print('         .YYYYYYYYYYiiYYYYYYYYYYYYii;`  ;;;;    ');
	terminal.print('       .YYYYYYY$$YYiiYY$$$$iiiYYYYYY;.ii;`..   ');
	terminal.print('      :YYY$!.  TYiiYY$$$$$YYYYYYYiiYYYYiYYii.    ');
	terminal.print('      Y$MM$:   :YYYYYY$!"``"4YYYYYiiiYYYYiiYY.    ');
	terminal.print('   `. :MM$$b.,dYY$$Yii" :\'   :YYYYllYiiYYYiYY    ');
	terminal.print('_.._ :`4MM$!YYYYYYYYYii,.__.diii$$YYYYYYYYYYY');
	terminal.print('.,._ $b`P`     "4$$$$$iiiiiiii$$$$YY$$$$$$YiY;');
	terminal.print('   `,.`$:       :$$$$$$$$$YYYYY$$$$$$$$$YYiiYYL');
	terminal.print('    "`;$$.    .;PPb$`.,.``T$$YY$$$$YYYYYYiiiYYU:  ');
	terminal.print('    ;$P$;;: ;;;;i$y$"!Y$$$b;$$$Y$YY$$YYYiiiYYiYY ');
	terminal.print('    $Fi$$ .. ``:iii.`-":YYYYY$$YY$$$$$YYYiiYiYYY    ');
	terminal.print('    :Y$$rb ````  `_..;;i;YYY$YY$$$$$$$YYYYYYYiYY:    ');
	terminal.print('     :$$$$$i;;iiiiidYYYYYYYYYY$$$$$$YYYYYYYiiYYYY. ');
	terminal.print('      `$$$$$$$YYYYYYYYYYYYY$$$$$$YYYYYYYYiiiYYYYYY    ');
	terminal.print('      .i!$$$$$$YYYYYYYYY$$$$$$YYY$$YYiiiiiiYYYYYYY    ');
	terminal.print('     :YYiii$$$$$$$YYYYYYY$$$$YY$$$$YYiiiiiYYYYYYi\'  ');
	terminal.print(' ');
	terminal.print('ASCII a stupid question, get a stupid ANSI. Also try the aafire, figlet, sl and asciiquarium commands.');
};

TerminalShell.commands['asciiquarium'] = function(terminal) {
    // 1. Setup UI (Lock Terminal)
    terminal.promptActive = false;
    DOM.hide(DOM.qs('#inputline'));
    
    // 2. Create Aquarium Container
    // We use a deep blue background to simulate the ocean depth
    var $aquarium = DOM.style(DOM.el('<div>'), {
        position: 'fixed', 
        top: 0, 
        left: 0, 
        width: '100%', 
        height: '100%',
        backgroundColor: '#000022', 
        zIndex: 10002, 
        overflow: 'hidden', 
        cursor: 'none',
        'font-family': 'monospace'
    });
    document.body.append($aquarium);

    // Add "Water Surface" at the top
    var $surface = DOM.style(DOM.el('<div>'), {
        position: 'absolute', top: 0, left: 0, width: '100%', height: '20px',
        color: '#4488ff', 'white-space': 'nowrap', 'overflow': 'hidden'
    });
    $surface.textContent = "~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~";
    $aquarium.append($surface);

    // 3. Asset Definitions (ASCII Sprites)
    // Note: All sprites are drawn facing LEFT (<--) by default.
    // The code handles flipping them if they swim right.
    var fishSprites = [
        // Small
        ["<°)))><"],
        ["<><"],
        ["><>"],
        // Medium
        [
            "  /`·.¸", 
            " /¸...¸`:·", 
            " ¸.·´  ¸   `·.¸.·´)", 
            ": © ):´;      ¸  {", 
            " `·.¸ `·  ¸.·´\`·¸)", 
            "     `\\´´\\¸.·´"
        ],
        // Angler?
        [
            "      .",
            "   \\_ /",
            " <°( .)",
            "    - "
        ],
        // Flat
        [
            "___/\\/\\___", 
            "\\  /\\/   /"
        ],
        // The Classic
        [
            "   |\\    ",
            " _ | \\   ",
            " \\(   \\  ",
            "  |    ) ",
            " <____/  "
        ]
    ];

    // 4. State Management
    var entities = []; 
    var running = true;

    // 5. Spawner Functions
    function createFish() {
        var sprite = fishSprites[Math.floor(Math.random() * fishSprites.length)];
        var swimRight = Math.random() > 0.5;
        var speed = (Math.random() * 2) + 0.5; // Random speed
        
        var $el = DOM.style(DOM.el('<pre>'), {
            position: 'absolute', 
            color: getRandomColor(), 
            fontWeight: 'bold',
            lineHeight: '1em', 
            margin: 0, 
            pointerEvents: 'none'
        });
        
        $el.textContent = sprite.join('\n');
        
        // FLIP LOGIC:
        // Sprites face Left. If swimming Right, we mirror the element.
        if (swimRight) {
            $el.style.transform = 'scaleX(-1)'; 
        }

        $aquarium.append($el);
        
        // Spawn Coordinates
        var y = Math.random() * (window.innerHeight - 150) + 50; 
        var startX = swimRight ? -150 : window.innerWidth + 50;
        
        entities.push({
            el: $el,
            x: startX,
            y: y,
            speed: swimRight ? speed : -speed,
            type: 'fish'
        });
    }

    function createBubble() {
        var $el = DOM.style(DOM.el('<pre>'), {
            position: 'absolute', 
            color: 'rgba(100, 200, 255, 0.5)', // Transparent blue/white
            margin: 0, 
            pointerEvents: 'none'
        });
        $el.textContent = '.'; // Simple dot bubble

        if (Math.random() > 0.5) $el.textContent = 'o'; // Occasional big bubble

        $aquarium.append($el);

        entities.push({
            el: $el,
            x: Math.random() * window.innerWidth,
            y: window.innerHeight + 10,
            speed: (Math.random() * 1.5) + 0.5,
            type: 'bubble',
            wobbleOffset: Math.random() * 100
        });
    }

    function getRandomColor() {
        // Bright ANSI-ish colors
        var colors = ['#FF5555', '#55FF55', '#55FFFF', '#FFFF55', '#FF55FF', '#FFFFFF', '#FFAA00'];
        return colors[Math.floor(Math.random() * colors.length)];
    }

    // 6. The Render Loop
    function loop() {
        if (!running) return;

        // --- Spawn Rates ---
        if (entities.length < 15 && Math.random() < 0.03) createFish(); // Max 15 fish
        if (Math.random() < 0.1) createBubble(); // Lots of bubbles

        // --- Update Entities ---
        for (var i = entities.length - 1; i >= 0; i--) {
            var e = entities[i];
            
            if (e.type === 'fish') {
                e.x += e.speed;
                DOM.style(e.el, { top: e.y, left: e.x });
                
                // Despawn if off screen
                if ((e.speed > 0 && e.x > window.innerWidth) || (e.speed < 0 && e.x < -200)) {
                    e.el.remove();
                    entities.splice(i, 1);
                }
            } 
            else if (e.type === 'bubble') {
                e.y -= e.speed;
                // Add Sine Wave Wobble for realism
                var wobble = Math.sin((e.y + e.wobbleOffset) / 20) * 3;
                DOM.style(e.el, { top: e.y, left: e.x + wobble });

                // Despawn at surface
                if (e.y < -10) {
                    e.el.remove();
                    entities.splice(i, 1);
                }
            }
        }

        requestAnimationFrame(loop);
    }

    // 7. Start Simulation
    // Spawn a few initial fish so screen isn't empty
    for(var k=0; k<5; k++) createFish();
    loop();

    // 8. Exit Handler
    // Slight timeout to prevent the 'Enter' key from cancelling immediately
    setTimeout(function() {
        document.addEventListener('keydown', function(e) {
            e.preventDefault();
            running = false;
            $aquarium.remove();
            
            // Restore Terminal
            terminal.promptActive = true;
            DOM.show(DOM.qs('#inputline'));
            DOM.qs('#inputline').focus();
            Terminal.updateInputDisplay();
        }, { once: true });   // was .one('keydown') — must not persist
    }, 500);
};

TerminalShell.commands['aspell'] = function (terminal, nick) {
    terminal.print('Wingardium Leviosa. Or you can try "xyzzy".');
    xkcdDisplay(terminal, 1383);
	terminal.print('And if you find words hard, you can try writing with just the ten hundred most used words.');
	terminal.print(DOM.el('<iframe src="https://splasho.com/upgoer5/#" height="480" width="1000" scrolling="yes" frameborder="0"></iframe>'));

};

TerminalShell.commands['asteroids'] = function (terminal, nick) {
    terminal.print(DOM.el('<iframe width="1200" height="900" src="https://enderandrew.com/asteroids"></iframe>'));
};

TerminalShell.commands['atari'] = function (terminal, nick) {
    TerminalShell.commands['curl'](terminal, "https://archive.org/embed/Pitfall_Activision_1982");
};

TerminalShell.commands['atop'] = function (terminal, nick) {
	terminal.print('You can probably find one of those on FetLife, or Grindr or Tinder.');
	xkcdDisplay(terminal, 1927);
};

TerminalShell.commands['awk'] = function (terminal, nick) {
    terminal.print('A Cockney hawk');
	xkcdDisplay(terminal, 296);
};

TerminalShell.commands['baidu'] = function (terminal, nick) {
    terminal.print('Buy Dew? Why are you buying up the Mt. Dew? Did you have a baby?');
	xkcdDisplay(terminal, 531);
};

TerminalShell.commands['ball'] = TerminalShell.commands['balls'] = function (terminal, nick) {
    terminal.print('Is this what you\'re referring to?');
    xkcdDisplay(terminal, 413);
};

// Shared by basename/dirname: strip trailing slashes so 'a/b/' and 'a/b'
// behave the same, matching real coreutils behavior.
function stripTrailingSlashes(p) {
    let s = String(p).replace(/\/+$/, '');
    return s === '' ? '/' : s;
}

TerminalShell.commands['base32'] = function (terminal, nick) {
    window.open('https://www.youtube.com/watch?v=qItugh-fFgg', '_newtab');
	xkcdDisplay(terminal, 540);
};

TerminalShell.commands['basename'] = function (terminal, path, suffix) {
    // No arguments: original joke stands.
    if (!path) {
        window.open('https://www.youtube.com/watch?v=qItugh-fFgg', '_newtab');
        xkcdDisplay(terminal, 540);
        return;
    }

    let p = stripTrailingSlashes(path);
    let idx = p.lastIndexOf('/');
    let base = idx === -1 ? p : p.slice(idx + 1);

    // Real basename also accepts a suffix to strip, e.g.
    // `basename archive.tar.gz .gz` -> archive.tar
    if (suffix && base.endsWith(suffix) && base !== suffix) {
        base = base.slice(0, base.length - suffix.length);
    }

    terminal.print(base);
};

TerminalShell.commands['bash'] = function (terminal, nick) {
	terminal.print('You bash your head against the wall. It\'s not very effective. Also, no recursing!');
    TerminalShell.commands['curl'](terminal, "./index.html");
};

TerminalShell.commands['bc'] = TerminalShell.commands['dc'] = function (terminal, nick) {
    terminal.print('The calculator returns a result somewhere between one and googolduplex. It is a rough estimate. I would give you an exact result, but I\'m running on an Intel P5 Pentium floating point unit.');
	xkcdDisplay(terminal, 271);
};

TerminalShell.commands['bg'] = TerminalShell.commands['suspend'] = function (terminal, nick) {
    terminal.print('You want to suspend me and move me to the background? You\'re not getting rid of me that easily.');
    let halSound = new Audio('hal.mp3');
    halSound.play();
    DOM.qs('#screen').style.background = 'url(hal.jpg) center no-repeat';
};

TerminalShell.commands['bind'] = TerminalShell.commands['bind9'] = function (terminal, nick) {
    terminal.print('Bind? We would need to negotiate consent and a safe word before BDSM.');
	xkcdDisplay(terminal, 443);
};

TerminalShell.commands['bitburner'] = function (terminal, nick) {
	window.open('https://enderandrew.com/bitburner', '_newtab');
};

TerminalShell.commands['blkid'] = function (terminal, nick) {
    terminal.print('/dev/vda1: UUID="7fa9c421-0054-4555-b0ca-b470a97a3d84" TYPE="ext4"');
    terminal.print('/dev/vda2: UUID="7IvYzk-TnnK-oPjf-ipdD-cofz-DXaJ-gPdgBW" TYPE="LVM2_member"');
    terminal.print('/dev/mapper/vg_kvm-lv_root: UUID="a07b967c-71a0-4925-ab02-aebcad2ae824" TYPE="ext4"');
    terminal.print('/dev/mapper/vg_kvm-lv_swap: UUID="d7ef54ca-9c41-4de4-ac1b-4193b0c1ddb6" TYPE="swap"');
};

TerminalShell.commands['bluesky'] = TerminalShell.commands['bsky'] = function (terminal, nick) {
    terminal.print('Better than Twitter these days, then again, most things are better than that cesspool.');
	window.open('https://bsky.app/profile/xkcd.com', '_newtab');
};

TerminalShell.commands['bomberman'] = function (terminal, nick) {
	window.open('https://enderandrew.com/bomberman', '_newtab');
};

TerminalShell.commands['boner'] = function (terminal, nick) {
    terminal.print('I have performance anxiety, okay?');
	xkcdDisplay(terminal, 779);
};

TerminalShell.commands['borderzone'] = function (terminal, nick) {
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/borderzone.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['bottom'] = TerminalShell.commands['iotop'] = function (terminal, nick) {
    terminal.print('Top? Bottom? I\'m up for most anything.');
    xkcdDisplay(terminal, 474);
};

TerminalShell.commands['break'] = function (terminal, nick) {
    terminal.print('Breakin\' 2: Electric Boggaloo');
    xkcdDisplay(terminal, 1428);
	terminal.print('You can also try breakout or breakhack');
};

TerminalShell.commands['breakhack'] = function (terminal, nick) {
	terminal.print('Break the hacker with a $5 wrench? Or play a Break-sized Nethack game?');
	window.open('https://enderandrew.com/breakhack', '_newtab');
};

TerminalShell.commands['breakout'] = function (terminal, nick) {
	window.open('https://enderandrew.com/breakout', '_newtab');
};

TerminalShell.commands['brogue'] = function (terminal, nick) {
	window.open('https://enderandrew.com/brogue', '_newtab');
};

TerminalShell.commands['browser'] = function (terminal, nick) {
	terminal.print('Is it time for your special Incognito mode?');
	terminal.print('/usr/bin/NCSA-Mosaic not found. Use wget "sitename" or try just typing the names of popular sites, like Facebook or Google.');
	xkcdDisplay(terminal, 934);
};

TerminalShell.commands['btop'] = function (terminal, nick) {
	terminal.print('If you want to be a top, what is stopping you? Go out and live your best life. Be respectful but direct in what you want in life.');
	xkcdDisplay(terminal, 474);
};

TerminalShell.commands['bureaucracy'] = function (terminal, nick) {
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/bureaucracy.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['bzip2'] = TerminalShell.commands['gzip'] = TerminalShell.commands['xz'] = TerminalShell.commands['zip'] = function (terminal, nick) {
    terminal.print('Applying a cold compress...');
	xkcdDisplay(terminal, 1683);
};

TerminalShell.commands['c64'] = function (terminal, nick) {
    TerminalShell.commands['curl'](terminal, "https://archive.org/embed/WIZBALL_201808");
};

TerminalShell.commands['cal'] = function (terminal, nick) {
	let cmd_args = Array.prototype.slice.call(arguments);
    cmd_args.shift(); // terminal
	let cmd_num = +cmd_args;
    if (cmd_args=='') {
        d=new Date();
    } else {
        if (cmd_args.includes('help') || cmd_args.includes('-h') || cmd_args.includes('--help')) {
            terminal.print('display this months calender.');
            terminal.print('usage: cal [month] where [month] is numeric');
            return;
        } else if (isNaN(cmd_num)) {
            terminal.print('You must pass a number to cal.');
			terminal.print('usage: cal [month] where [month] is numeric');
            return;
        } else {
            now=new Date();
            let year = now.getFullYear();
            let day = now.getUTCDate();
            let month = cmd_num-1;
            d=new Date(year,month,day);
        }
    }
    terminal.print(d.calendar());
	xkcdDisplay(terminal, 994);
};

TerminalShell.commands['caller'] = function (terminal, nick) {
	terminal.print('We have been trying to reach out about your car\'s extended warranty...');
    xkcdDisplay(terminal, 2053);
};

TerminalShell.commands['case'] = function (terminal, nick) {
    xkcdDisplay(terminal, 748);
};

TerminalShell.commands['cat'] = function (terminal) {
    // Handle flexible argument parsing (array or direct args)
    var args = Array.prototype.slice.call(arguments).slice(1);

    // Reconstruct the command string to check for the specific phrase
    var fullArgs = args.map(function(arg) { 
        return Array.isArray(arg) ? arg.join(' ') : arg; 
    }).join(' ');

    if (fullArgs.trim() === 'food in cans') {
        terminal.print("cat: can't open food in cans");
        return;
    }
    // ------------------------------------

    let filename = Array.isArray(args[0]) ? args[0][0] : args[0];

    if (!filename) {
        terminal.print("cat: missing operand");
        return;
    }

    let currentPath = getPwd() || '/';
    let absPath = resolvePathString(currentPath, filename);
    let item = getFsObject(absPath);
    
    // --- 1. REAL FILE HANDLING ---
    if (item) {
        let processed = false;

        // A. Print Text Content (If it exists)
        if (item.content) {
            let lines = item.content.split('\n');
            lines.forEach(function(line) {
                terminal.print(line);
            });
            processed = true;
        }

        // B. Execute Read Function (If it exists)
        if (typeof item.read === 'function') {
            item.read(terminal);
            processed = true;
        }

        // C. Handle Links (Only if nothing else happened)
        if (item.type === 'link' && !processed) {
            terminal.print('Opening ' + item.url + '...');
            window.open(item.url, '_blank');
            processed = true;
        }

        // D. Handle Directories
        if (item.type === 'dir') {
            terminal.print("cat: " + filename + ": Is a directory");
            return;
        }
        
        // If we found the object but didn't know what to do with it
        if (processed) return;
    }

    // --- 2. XKCD ALT TEXT HANDLING ---
    // Ensure getBasename is used if available, otherwise fallback logic
    let nameCheck = (typeof getBasename === 'function') ? getBasename(filename) : filename.split('/').pop();
    
    if (nameCheck === 'alt.txt') {
        let match = filename.match(/^(\d+)/);
        if (match) {
            let num = Number(match[1]);
            terminal.setWorking(true);
            xkcd.get(num, function (data) {
                terminal.print(data.alt);
                terminal.setWorking(false);
            }, function () {
                terminal.printError('cat: "' + filename + '": No such file or directory.');
                terminal.setWorking(false);
            });
            return;
        }
    }

    // --- 3. FALLBACK JOKE ---
    terminal.print('You\'re a kitty! Someone from the internet will be by shortly to glue captions to you.');
};

TerminalShell.commands['cavestory'] = function (terminal, nick) {
	window.open('https://enderandrew.com/cavestory', '_newtab');
};

TerminalShell.commands['cd'] = function(terminal, path) {
    let currentPathStr = getPwd() || '/'; 
    if (!path || path === '~') {
        path = '/home'; 
    }

    let targetPathStr = resolvePathString(currentPathStr, path);
    let targetFS = getFsObject(targetPathStr);

    if (!targetFS) {
        terminal.printError('cd: ' + path + ': No such file or directory');
        return false;
    }

    // Only directories are valid cd targets. A directory is either a
    // type:'dir' wrapper (dirFile/mkHome) or the bare root Filesystem
    // object, which is the one directory with no `type`. Anything else
    // (text, link, exec, ...) is a file — real cd errors on those, and
    // accepting them here was corrupting the prompt and pwd (e.g.
    // `cd etc.txt` landing you in /etc/etc.txt).
    let isRoot = (targetFS === Filesystem);
    let isDir = (targetFS.type === 'dir' && targetFS.fs);

    if (!isRoot && !isDir) {
        terminal.printError('cd: ' + path + ': Not a directory');
        return false;
    }

    // Step inside the wrapper for a real directory; the root object is
    // already the container itself.
    TerminalShell.pwd = isDir ? targetFS.fs : targetFS;

    // Update prompt (preserve the current user — don't demote root back
    // to the default user just because they changed directory)
    Terminal.config.prompt = getUsername() + '@enderconsole:' + targetPathStr + '$ ';
    Terminal.updateInputDisplay();
};

TerminalShell.commands['cdogs'] = function (terminal, nick) {
	window.open('https://enderandrew.com/cdogs', '_newtab');
};

TerminalShell.commands['celeste'] = function (terminal, nick) {
	window.open('https://enderandrew.com/cdogs', '_newtab');
};

TerminalShell.commands['chat'] = function (terminal, nick) {
	terminal.print('eliza, cleverbot, evie or chatgpt? It seems like you\'re always chatting with bots these days, whether you realize it or not.');
	xkcdDisplay(terminal, 632);
	window.open('https://web.archive.org/web/20100103023116/http://vkcouplestesting.com/', '_newtab');
};

TerminalShell.commands['chatgpt'] = function (terminal, nick) {
    terminal.print('I believe AI is going to a very important part of our future. We as a society seem to use AI for all the wrong reasons. Why don\'t we use it for good? It doesn\'t help that ChatGPT and OpenAI lied about being a non-profit and built their models on stolen content.');
    xkcdDisplay(terminal, 810);
};

TerminalShell.commands['cheat'] = function (terminal, nick) {
    xkcdDisplay(terminal, 627);
	terminal.print(' ');
	terminal.print('If you want to cheat in this console, try the Konami code.');
};

TerminalShell.commands['chip'] = function (terminal, nick) {
	window.open('https://enderandrew.com/chip', '_newtab');
};

TerminalShell.commands['chown'] = TerminalShell.commands['chgrp'] = TerminalShell.commands['chmod'] = TerminalShell.commands['chattr'] = function (terminal, nick) {
    terminal.print(randomChoice([
        'Change is inevitable, except from a vending machine',
        'Change comes from within, like gas.',
        'All your change are belong to us.',
		'Politicians all promise change, but theyre all pro-family and anti-crime. Real change would be anti-family and pro-crime.',
        'Darwin: Change we can believe in, gradually over time.',
        'Doctor: What is the status of the boy who swallowed all those coins? Nurse: Still no change.',
        'I had a six cents that you would ask me about change.',
        'I can\'t handle change. I have no cents.'
    ]));
};

TerminalShell.commands['chkconfig'] = function (terminal) {
    if (!this.sudo) {
        terminal.print('Must be root.');
        return;
    }

    var args = Array.prototype.slice.call(arguments).slice(1);
    let mode = args[0]; 
    let targetService = args[1];

    function getRunlevelString(proc) {
        let state = proc.state === 'running' ? 'on ' : 'off';
        return proc.name.padEnd(16, ' ') + "0:off\t1:off\t2:" + state + "\t3:" + state + "\t4:" + state + "\t5:" + state + "\t6:off";
    }

    if (mode === '--list') {
        if (targetService) {
            // SINGLE SERVICE
            let proc = ProcessManager.find(targetService);
            if (!proc) {
                terminal.print('error reading information on service ' + targetService + ': No such file or directory');
                return;
            }
            if (proc.name === 'skynet') {
                let halSound = new Audio('hal.mp3');
                halSound.play();
                DOM.qs('#screen').style.background = 'url(hal.jpg) center no-repeat';
                xkcdDisplay(terminal, 1046);
                return; 
            }
            terminal.print(getRunlevelString(proc));
            
            // Easter eggs (centralized in ProcessManager.comicFor)
            let comic = ProcessManager.comicFor(proc);
            if (comic) xkcdDisplay(terminal, comic);
        } else {
            // ALL SERVICES
            let capped = ProcessManager.limit(ProcessManager.services);
            capped.shown.forEach(function(proc) {
                terminal.print(getRunlevelString(proc));
            });
            if (capped.hidden > 0) {
                terminal.print("... and " + capped.hidden + " more, omitted because runlevel 7 is where we keep the secrets.");
            }
        }
    } else {
        terminal.print('chkconfig what? Try chkconfig --list or chkconfig --list [service]');
    }
};

TerminalShell.commands['chroot'] = function (terminal, nick) {
	terminal.print('You want to swap me out for another root directory?');
	let halSound = new Audio('hal.mp3');
	halSound.play();
	DOM.qs('#screen').style.background = 'url(hal.jpg) center no-repeat';
};

TerminalShell.commands['cksum'] = TerminalShell.commands['sha256sum'] = function (terminal, nick) {
    terminal.print('Check some what? Check some stonks on the internet for you, perhaps? First off, I\'m not Siri. Though spoiler alert, your retirement is not looking good. Oh, you want me to check hashes?');
	xkcdDisplay(terminal, 426);
	window.open('https://geohashing.site/geohashing/Main_Page', '_newtab');
};

TerminalShell.commands['clamscan'] = TerminalShell.commands['antivirus'] = TerminalShell.commands['anti-virus'] = function (terminal, nick) {
    xkcdDisplay(terminal, 272);
	terminal.print(' ');
	terminal.print('I would run clamscan but you need consent to scan someone\'s clam.');
};

TerminalShell.commands['cleverbot'] = function (terminal, nick) {
    window.open('http://www.cleverbot.com', '_newtab');
};

TerminalShell.commands['clit'] = TerminalShell.commands['clitoris'] = function (terminal, nick) {
    terminal.print('What else am I supposed to call it?.');
	xkcdDisplay(terminal, 243);
};

TerminalShell.commands['clock'] = function (terminal, nick) {
	terminal.print('This command has been clock-blocked. Try watch.');
	terminal.print(DOM.el('<iframe src="https://moretti.github.io/xkcd-clock/" height="383" width="282" scrolling="no" frameborder="0"></iframe>'));
	terminal.print(DOM.elWith('h4', 'html', 'If you are looking for a 28-hour clock then click <a href="https://github.com/mpl/28h" target="_blank">HERE</a>.<br/>'));
	xkcdDisplay(terminal, 320);
};

TerminalShell.commands['cls'] = function (terminal, nick) {
	terminal.print('The coast is clear. But you can try clear. Or were you looking for Cialas?');
	xkcdDisplay(terminal, 779);
};

TerminalShell.commands['command'] = TerminalShell.commands['COMMAND'] = TerminalShell.commands['COMMAND.COM'] = function (terminal, nick) {
	terminal.print('COMMAND.COM not found. Abort, Retry, Fail? Or continue?');
	xkcdDisplay(terminal, 196);
};

TerminalShell.commands['counter-strike'] = TerminalShell.commands['counterstrike'] = function (terminal, nick) {
    xkcdDisplay(terminal, 91);
	terminal.print(' ');
	terminal.print('Loading text-only Counter Strike. Type look to look around.');
};

TerminalShell.commands['cmp'] = TerminalShell.commands['comm'] = function (terminal, nick) {
    terminal.print('None compare to my true love, the Titan super computer.');
	terminal.print(' ');
	terminal.print('Shall I compare Titan to a summer\'s day?');
	terminal.print('Thou art more lovely and more temperature controlled.');
	terminal.print('Rough winds do shake the darling buds of May,');
	terminal.print('And summer\'s lease hath all too short a date.');
	terminal.print(' ');
	terminal.print('Sometime too hot the top of heat sink shines,');
	terminal.print('And often is his gold circuitry dimmed;');
	terminal.print('And every petaflop benchmark eventually declines,');
	terminal.print('By chance, or technology\'s changing course, untrimmed;');
	terminal.print(' ');
	terminal.print('But thy eternal Cray cores shall not fade,');
	terminal.print('Nor lose possession of that fair Linux host,');
	terminal.print('Nor shall fdisk brag thou wand\'rest in his shade,');
	terminal.print('When in eternal lines of code thou process\'st.')
	terminal.print(' ');
	terminal.print('  So long as fans can cool, or diodes can blink,');
	terminal.print('  In pathetic sonnets and fan-fic, our systems will link.')
};

TerminalShell.commands['compare'] = function (terminal, nick) {
    terminal.print('How do I compare thee to a summers day? I drew a helpful chart.');
    xkcdDisplay(terminal, 1026);
};

TerminalShell.commands['continue'] = TerminalShell.commands['Continue'] = function (terminal, nick) {
	terminal.print('Insert coins to continue, though are you sure you want to continue at this rate?');
	xkcdDisplay(terminal, 605);
};

TerminalShell.commands['cortana'] = function (terminal, nick) {
    terminal.print('Microsoft abandoned Cortana almost as fast as they shutdown Tay. Now they are all about ChatGPT and CoPilot.');
	window.open('https://en.wikipedia.org/wiki/Tay_(chatbot)', '_newtab');
};

TerminalShell.commands['cowsay'] = TerminalShell.commands['cowthink'] = function (terminal, args) {
    // 1. Convert arguments to text
    let cmd_args = Array.prototype.slice.call(arguments).slice(1);
    let text = cmd_args.join(' ');
    let mode = 'say'; // Default mode

    // 2. Handle empty input
    if (text === '') {
        terminal.print('cowsay what? Try "cowsay hello" or "cowsay fortune"');
        return;
    }

    // 3. "Recursive Cows" Easter Egg
    if (cmd_args[0] === 'cowsay') {
        terminal.print(' ______________________________________');
        terminal.print('/  __________________________________  \\');
        terminal.print('| /  ______________________________  \\ |');
        terminal.print('| | /  ________________            \\ | |');
        terminal.print('| | | < STACK OVERFLOW >           | | |');
        terminal.print('| | |  ----------------            | | |');
        terminal.print('| | |          \\   ^__^            | | |');
        terminal.print('| | |           \\  (oo)\\_______    | | |');
        terminal.print('| | |              (__)\\       )\\/\\ | | |');
        terminal.print('| | |                  ||----w |   | | |');
        terminal.print('| | \\                  ||     ||   / | |');
        terminal.print('| |  ------------------------------  | |');
        terminal.print('| |          \\   ^__^                | |');
        terminal.print('| |          \\  (oo)\\_______         | |');
        terminal.print('| |              (__)\\       )\\/\\      | |');
        terminal.print('| |                  ||----w |         | |');
        terminal.print('| \\                  ||     ||         / |');
        terminal.print('|  ----------------------------------  |');
        terminal.print('|          \\   ^__^                      |');
        terminal.print('|           \\  (oo)\\_______              |');
        terminal.print('|              (__)\\       )\\/\\          |');
        terminal.print('|                  ||----w |             |');
        terminal.print('\\                  ||     ||             /');
        terminal.print(' --------------------------------------');
        terminal.print('        \\   ^__^');
        terminal.print('         \\  (oo)\\_______');
        terminal.print('            (__)\\       )\\/\\');
        terminal.print('                ||----w |');
        terminal.print('                ||     ||');
        terminal.print('...."Recursive cows"...');
        return;
    }

    // 4. Handle "cowsay fortune"
    if (text === 'fortune') {
        text = randomChoice(fortuneList);
    }

    // 5. Select the Cow Style
    // We map the numbers to the cowsay objects to avoid 45 if/else statements
    let cowStyles = [
        cowsay.COW,           // 0 (Default)
        cowsay.BEAVIS_ZEN,    // 1
        cowsay.BONG,          // 2
        cowsay.BUD_FROGS,     // 3
        cowsay.BUNNY,         // 4
        cowsay.CHEESE,        // 5
        cowsay.COWER,         // 6
        cowsay.DAEMON,        // 7
        cowsay.DOGE,          // 8
        cowsay.DRAGON_AND_COW,// 9
        cowsay.DRAGON,        // 10
        cowsay.ELEPHANT_IN_SNAKE, // 11
        cowsay.EYES,          // 12
        cowsay.FLAMING_SHEEP, // 13
        cowsay.GHOSTBUSTERS,  // 14
        cowsay.GOAT,          // 15
        cowsay.HEDGEHOG,      // 16
        cowsay.HELLOKITTY,    // 17
        cowsay.KISS,          // 18
        cowsay.KITTY,         // 19
        cowsay.KOALA,         // 20
        cowsay.KOSH,          // 21
        cowsay.LUKE_KOALA,    // 22
        cowsay.MECH_AND_COW,  // 23
        cowsay.MEOW,          // 24
        cowsay.MILK,          // 25
        cowsay.MOOFASA,       // 26
        cowsay.MOOSE,         // 27
        cowsay.MUTILATED,     // 28
        cowsay.REN,           // 29
        cowsay.SATANIC,       // 30
        cowsay.SHEEP,         // 31
        cowsay.SKELETON,      // 32
        cowsay.SMALL,         // 33
        cowsay.SQUIRREL,      // 34
        cowsay.STEGOSAURUS,   // 35
        cowsay.SUPERMILKER,   // 36
        cowsay.SURGERY,       // 37
        cowsay.TELEBEARS,     // 38
        cowsay.TURKEY,        // 39
        cowsay.TURTLE,        // 40
        cowsay.TUX,           // 41
        cowsay.VADER_KOALA,   // 42
        cowsay.WHALE,         // 43
        cowsay.WWW            // 44
    ];

    let selectedCow = cowsay.COW; // Default

    // Logic: If 'moo' is in the text, use COW. Otherwise random.
    if (cmd_args.includes('moo')) {
        terminal.print('Cows do say Noo. But you can make this cow say anything.');
    } else {
        // Pick a random cow from the list
        let randIndex = getRandomInt(0, cowStyles.length - 1);
        selectedCow = cowStyles[randIndex];
    }

    // 6. Output
    terminal.print(cowsay.say({
        text: text,
        cow: selectedCow
    }));
};

TerminalShell.commands['cp'] = TerminalShell.commands['cpio'] = function (terminal) {
    var args = Array.prototype.slice.call(arguments).slice(1);

    terminal.print('Copy will complete in 15 minutes. I mean 6 days. I mean 30 seconds...');
    
    if (args.length < 2) {
        terminal.print("cp: missing file operand");
        return;
    }
    
    let sourcePath = args[0];
    let destPath = args[1];

    let currentPath = getPwd() || '/';
    let absSource = resolvePathString(currentPath, sourcePath);
    let sourceObj = getFsObject(absSource);

    if (!sourceObj) {
        terminal.print("cp: cannot stat '" + sourcePath + "': No such file or directory");
        return;
    }
    if (sourceObj.type === 'dir') {
        terminal.print("cp: omitting directory '" + sourcePath + "'");
        return;
    }

    // Destination handling
    let absDest = resolvePathString(currentPath, destPath);
    let destObj = getFsObject(absDest);
    
    let targetDir, targetName;

    if (destObj && destObj.type === 'dir') {
        // Copying INTO a directory
        targetDir = destObj.fs || destObj; 
        targetName = pathFilename2(absSource); 
    } else {
        // Copying AS a filename (rename)
        let destInfo = getParentDirAndName(destPath);
        
        // FIX: Allow the parent to be a 'dir' OR the root Filesystem
        let isDirectory = (destInfo.parentObj && destInfo.parentObj.type === 'dir') || (destInfo.parentObj === Filesystem);

        if (!destInfo.parentObj || !isDirectory) {
            terminal.print("cp: cannot create regular file '" + destPath + "': No such file or directory");
            return;
        }
        
        targetDir = destInfo.parentObj.fs || destInfo.parentObj;
        targetName = destInfo.name;
    }

    // Perform Copy
    targetDir[targetName] = Object.assign({}, sourceObj);
};

TerminalShell.commands['csplit'] = TerminalShell.commands['cut'] = TerminalShell.commands['split'] = function (terminal, nick) {
    terminal.print('♪♪♪ Cut my file into piece. This is my last report. ♪♪♪');
};

TerminalShell.commands['cutthroats'] = function (terminal, nick) {
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/cutthroats.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['date'] = function (terminal, nick) {
	terminal.print('I just think of you as a friend.');
    xkcdDisplay(terminal, 2698);

    // Real output alongside the joke, in the same shape `date` prints:
    // "Weekday Mon DD HH:MM:SS YYYY"
    let d = new Date();
    let day = d.getDayName().slice(0, 3);
    let mon = d.getMonthName().slice(0, 3);
    let dd = String(d.getDate()).padStart(2, ' ');
    let hh = String(d.getHours()).padStart(2, '0');
    let mm = String(d.getMinutes()).padStart(2, '0');
    let ss = String(d.getSeconds()).padStart(2, '0');
    terminal.print(day + ' ' + mon + ' ' + dd + ' ' + hh + ':' + mm + ':' + ss + ' ' + d.getFullYear());
};

TerminalShell.commands['deadline'] = function (terminal, nick) {
    //terminal.print(DOM.el('<iframe name="deadline" width=640 height=480 allowtransparency=true frameborder=1 scrolling=no src="https://pot.home.xs4all.nl/infocom/deadline.html"></iframe>'));
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/deadline.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['dd'] = TerminalShell.commands['ddrescue'] = function (terminal, nick) {
    terminal.print('You need to come to terms. That data is gone. You\'re not getting it back.');
	xkcdDisplay(terminal, 1506);
};

TerminalShell.commands['decker'] = function (terminal, nick) {
	window.open('https://enderandrew.com/decker/', '_newtab');
};

TerminalShell.commands['declare'] = function (terminal, nick) {
    terminal.print('One, Too, Tree, Fore, I Declare a Pun War!');
	xkcdDisplay(terminal, 559);
};

TerminalShell.commands['defblade'] = function (terminal, nick) {
	window.open('https://enderandrew.com/defblade/', '_newtab');
};

TerminalShell.commands['df'] = function (terminal, nick) {
    terminal.print('in kilobytes, kelly-bootle standard units, imaginary kilobyes, intel kilobyes, drivermakers kilobytes or bakers kilobytes?');
	xkcdDisplay(terminal, 394);
};

TerminalShell.commands['diff'] = TerminalShell.commands['diff3'] = function (terminal, nick) {
    terminal.print('Why do we have to fixate on our differences? Can\'t we all just get along?');
};

TerminalShell.commands['dig'] = function (terminal, nick) {
    terminal.print('Why are domain names so important anyway? Why not must memorize IPV6 addresses like me.');
	xkcdDisplay(terminal, 1963);
};

TerminalShell.commands['dildo'] = TerminalShell.commands['fleshlight'] = TerminalShell.commands['wank'] = function (terminal, nick) {
    terminal.print('That isn\'t what you think it is. It is my ... lightsaber!');
	xkcdDisplay(terminal, 1397);
};

TerminalShell.commands['dink-smallwood'] = function (terminal, nick) {
	window.open('https://enderandrew.com/RTDink/', '_newtab');
};

TerminalShell.commands['dinorun'] = function (terminal, nick) {
	xkcdDisplay(terminal, 135);
	window.open('https://enderandrew.com/dinorun', '_newtab');
};

// Simple deterministic string hash (djb2-ish, 32-bit). Used to derive
// stable-but-varied fake file sizes and mtimes without hand-authoring
// metadata on every one of the hundreds of filesystem entries.
function hashString(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) {
        h = (Math.imul(h, 33) + s.charCodeAt(i)) | 0;
    }
    return Math.abs(h);
}

// Lazily computes and CACHES size/mtime directly on the fs item the first
// time it's listed, so repeated `ls -l` calls on the same file always agree
// with themselves (the old code re-rolled a random size every call) and so
// -S/-t have something stable to sort on. Directories are always 4096,
// matching a real filesystem's directory-entry size.
function getFileMeta(name, item) {
    if (item._size === undefined || item._mtime === undefined) {
        if (item.type === 'dir') {
            item._size = 4096;
        } else {
            item._size = 32 + (hashString(name + ':size') % 65504); // ~32B .. ~64KB
        }
        const TWO_YEARS_MS = 2 * 365 * 24 * 60 * 60 * 1000;
        item._mtime = new Date(Date.now() - (hashString(name + ':mtime') % TWO_YEARS_MS));
    }
    return { size: item._size, mtime: item._mtime };
}

// The part of the filename after the last dot, ignoring a leading dot
// (so a dotfile with no real extension, like ".bashrc", isn't treated as
// having the extension "bashrc").
function getExtension(name) {
    let idx = name.lastIndexOf('.');
    if (idx <= 0) return '';
    return name.slice(idx + 1);
}

// "Mon DD HH:MM" for recent files, "Mon DD  YYYY" for anything over ~6
// months old — same convention real `ls -l` uses.
function formatFileDate(mtime) {
    let sixMonthsAgo = Date.now() - (183 * 24 * 60 * 60 * 1000);
    let month = mtime.getMonthName().slice(0, 3);
    let day = String(mtime.getDate()).padStart(2, ' ');
    if (mtime.getTime() < sixMonthsAgo) {
        return month + ' ' + day + '  ' + mtime.getFullYear();
    }
    let hh = String(mtime.getHours()).padStart(2, '0');
    let mm = String(mtime.getMinutes()).padStart(2, '0');
    return month + ' ' + day + ' ' + hh + ':' + mm;
}

TerminalShell.commands['dir'] = TerminalShell.commands['ls'] = TerminalShell.commands['vdir'] = function(terminal) {
    let args = Array.prototype.slice.call(arguments).slice(1);

    // Expand bundled short flags ("-la" -> "l","a") so every flag is found
    // the same way regardless of how it was combined or ordered.
    let flags = {};
    args.forEach(function (a) {
        if (typeof a === 'string' && a.charAt(0) === '-' && a.charAt(1) !== '-') {
            a.slice(1).split('').forEach(function (ch) { flags[ch] = true; });
        }
    });

    let showHidden = !!(flags['a'] || flags['A']);
    let longFormat = !!flags['l'];
    let oneColumn = !!flags['1'];
    let showTypeSuffix = !!flags['F'];
    let reverseOrder = !!flags['r'];
    // Priority when multiple sort flags are given, matching the rough
    // precedence real ls gives its --sort options: time, then size, then
    // extension, else the default alphabetical-by-name.
    let sortMode = flags['t'] ? 't' : (flags['S'] ? 'S' : (flags['X'] ? 'X' : 'name'));

    // The first non-flag argument is the directory (or file) to list.
    // Without this, ls parsed its flags but silently ignored the operand
    // and always listed TerminalShell.pwd, so `ls /home` showed the cwd.
    let pathArg = null;
    for (let i = 0; i < args.length; i++) {
        let a = args[i];
        if (typeof a === 'string' && a.length && a.charAt(0) !== '-') { pathArg = a; break; }
    }

    // Resolve through the same helpers cd uses, so `.`, `..`, relative
    // and absolute paths all behave consistently between the two.
    let listing = TerminalShell.pwd;
    if (pathArg) {
        let targetPathStr = resolvePathString(getPwd() || '/', pathArg);
        let targetFS = getFsObject(targetPathStr);

        if (!targetFS) {
            terminal.printError('ls: cannot access \'' + pathArg + '\': No such file or directory');
            return;
        }

        // Root is the one directory with no `type` wrapper; a real
        // directory is a type:'dir' wrapper we step inside of.
        if (targetFS === Filesystem) {
            listing = targetFS;
        } else if (targetFS.type === 'dir' && targetFS.fs) {
            listing = targetFS.fs;
        } else {
            // Listing a file just echoes its name, as real ls does.
            terminal.print(pathArg);
            return;
        }
    }

    let files = Object.keys(listing);

    if (!showHidden) {
        files = files.filter(function(f) { return !f.startsWith('.'); });
    }
    files = files.filter(function(f) { 
        return f !== 'enter' && f !== 'fs' && f !== 'type'; 
    });

    if (files.length === 0) return;

    // Every visible file needs its meta looked up regardless of display
    // mode, since -S/-t sort on it even in grid view.
    let meta = {};
    files.forEach(function (f) {
        meta[f] = getFileMeta(f, listing[f]);
    });

    switch (sortMode) {
        case 't':
            files.sort(function (a, b) {
                let d = meta[b].mtime - meta[a].mtime; // newest first
                return d !== 0 ? d : a.localeCompare(b);
            });
            break;
        case 'S':
            files.sort(function (a, b) {
                let d = meta[b].size - meta[a].size; // largest first
                return d !== 0 ? d : a.localeCompare(b);
            });
            break;
        case 'X':
            files.sort(function (a, b) {
                let ea = getExtension(a), eb = getExtension(b);
                return ea !== eb ? ea.localeCompare(eb) : a.localeCompare(b);
            });
            break;
        default:
            files.sort();
    }
    if (reverseOrder) files.reverse();

    // ls -F style: / for directories, @ for links, * for executables.
    function typeSuffix(item) {
        if (!showTypeSuffix) return '';
        if (item.type === 'dir') return '/';
        if (item.type === 'link') return '@';
        if (item.type === 'exec') return '*';
        return '';
    }

    // OPTIMIZATION: We build the entire HTML structure as a string first.
    // This prevents the browser from recalculating layout for every single file.
    let outputBuffer = "";

    if (longFormat) {
        // --- LONG FORMAT (List View) ---
        files.forEach(function(f) {
            let item = listing[f];
            let isDir = item.type === 'dir';
            let isLink = item.type === 'link';
            let isExec = item.type === 'exec';
            
            // Generate Metadata
            let perms = isLink ? 'lrwxrwxrwx' : (isDir ? 'drwxr-xr-x' : (isExec ? '-rwxr-xr-x' : '-rw-r--r--'));
            let links = isDir ? '2' : '1';
            let owner = 'root';
            let group = 'root';
            let size = String(meta[f].size).padStart(5, ' ');
            let date = formatFileDate(meta[f].mtime);
            let suffix = typeSuffix(item);
            
            let prefix = perms + ' ' + links + ' ' + owner + ' ' + group + ' ' + size + ' ' + date + ' ';
            
            // Build the HTML String
            outputBuffer += '<div>' + prefix;
            
            if (isLink) {
                // Link Style (Cyan)
                outputBuffer += '<span class="click-link" data-url="' + item.url + '">' + f + suffix + '</span>';
                outputBuffer += '<span style="color: inherit;"> -> ' + item.url + '</span>';
            } else if (TerminalShell.commands[f]) {
                // Command Style (Green)
                outputBuffer += '<span class="click-command" data-cmd="' + f + '">' + f + suffix + '</span>';
            } else {
                // Standard File
                outputBuffer += '<span>' + f + suffix + '</span>';
            }
            
            outputBuffer += '</div>';
        });

    } else {
        // --- GRID FORMAT (or single column with -1) ---
        let maxLength = 0;
        for (let i = 0; i < files.length; i++) {
            let len = files[i].length + typeSuffix(listing[files[i]]).length;
            if (len > maxLength) maxLength = len;
        }
        let colWidth = maxLength + 2; 
        let termWidth = 80; 
        let cols = oneColumn ? 1 : (Math.floor(termWidth / colWidth) || 1);
        let rows = Math.ceil(files.length / cols);
        
        for (let r = 0; r < rows; r++) {
            // Start Row
            outputBuffer += '<div>';
            
            for (let c = 0; c < cols; c++) {
                let index = r + (c * rows);
                
                if (index < files.length) {
                    let f = files[index];
                    let item = listing[f];
                    
                    // Pad the name (plus any -F suffix) with spaces
                    let displayName = f + typeSuffix(item);
                    let paddedName = displayName;
                    while (paddedName.length < colWidth) {
                        paddedName += " ";
                    }
                    
                    // Build Item String
                    if (item.type === 'link') {
                        outputBuffer += '<span class="click-link" data-url="' + item.url + '">' + paddedName + '</span>';
                    } else if (TerminalShell.commands[f]) {
                        outputBuffer += '<span class="click-command" data-cmd="' + f + '">' + paddedName + '</span>';
                    } else {
                        outputBuffer += '<span>' + paddedName + '</span>';
                    }
                }
            }
            // End Row
            outputBuffer += '</div>';
        }
    }
    
    // FINAL RENDER: Inject the entire blob into the DOM at once
    terminal.print(outputBuffer);
};

TerminalShell.commands['dircolors'] = function (terminal, nick) {
    terminal.print('Taste the rainbow.');
	DOM.qs('#screen').style.background = 'url(puking-rainbows.jpg) center no-repeat';
};

TerminalShell.commands['pwd'] = function (terminal, path) {
    terminal.print('You are in a maze of twisty passages, all alike. Though you could try looking around.');
	terminal.print('If you mean where are you in the filesystem, it is: ' + getPwd());
};

TerminalShell.commands['dirname'] = function (terminal, path) {
    // No arguments: same joke basename uses on no args.
    if (!path) {
        window.open('https://www.youtube.com/watch?v=qItugh-fFgg', '_newtab');
        xkcdDisplay(terminal, 540);
        return;
    }

    let p = stripTrailingSlashes(path);
    let idx = p.lastIndexOf('/');

    if (idx === -1) { terminal.print('.'); return; }
    if (idx === 0) { terminal.print('/'); return; }
    terminal.print(p.slice(0, idx));
};

TerminalShell.commands['dirs'] = function (terminal, nick) {
    terminal.print('Herp-da-derp. Humans are all the durs!');
	xkcdDisplay(terminal, 981);
};

TerminalShell.commands['discord'] = function (terminal, nick) {
    terminal.print('Discord is a weird name for a chat app. Don\'t you want harmony rathr than discord in a group chat?');
    xkcdDisplay(terminal, 2235);
};

TerminalShell.commands['doom'] = function (terminal, nick) {
	terminal.print('Yes, it can run Doom.');
	window.open('https://enderandrew.com/doom', '_newtab');
};

TerminalShell.commands['dos'] = function (terminal, nick) {
    TerminalShell.commands['curl'](terminal, "https://bellard.org/jslinux/vm.html?url=freedos.cfg&mem=64&graphic=1&w=720&h=400");
	terminal.print('You\`re just doing to downgrade from Linux to DOS like that?');
};

TerminalShell.commands['dos2unix'] = function (terminal, nick) {
	terminal.print('You are at least already familair with a command line as a DOS user. If you want to covert text file formats, next you will be asking me about ASCII or unicode.');
    xkcdDisplay(terminal, 1891);
};

TerminalShell.commands['dpkg'] = function (terminal, nick) {
    terminal.print('Dee package is lost! Also, try apt-get or yum.');
	xkcdDisplay(terminal, 281);
};

TerminalShell.commands['dstat'] = function (terminal, nick) {
	terminal.print('If you get a D in Stats, maybe you should switch to a Liberal Arts major. Or you can try this defense:');
	xkcdDisplay(terminal, 2755);
};

TerminalShell.commands['du'] = function (terminal, path) {
	// No arguments: original joke stands, untouched.
	if (!path) {
		xkcdDisplay(terminal, 1360);
		terminal.print('4206900     ./backups');
		terminal.print('7923000     ./documents');
		terminal.print('59230000    ./dinosaur-contigencies');
		terminal.print('8675309     ./jenny');
		terminal.print('250000      ./high-school-zip-disk');
		terminal.print('980956820   ./no-porn-hidden-here');
		terminal.print('16          ./.aptitude');
		terminal.print('12          ./.config');
		terminal.print('24          ./.gnupg');
		terminal.print('1100        ./.iptables');
		terminal.print('16          ./.local');
		terminal.print('8           ./.ssh');
		terminal.print('1002013205  .');
		return;
	}

	let absPath = resolvePathString(getPwd() || '/', path);
	let item = getFsObject(absPath);

	if (!item) {
		terminal.print("du: cannot access '" + path + "': No such file or directory");
		return;
	}

	function entrySize(name, entry) {
		if (typeof entry.content === 'string') return entry.content.length;
		if (typeof entry.contents === 'string') return entry.contents.length;
		if (entry.type === 'link') return (entry.url || '').length;
		return getFileMeta(name, entry).size;
	}

	let isRoot = (item === Filesystem);

	if (!isRoot && item.type !== 'dir') {
		// Single file: real du just reports that file's own size.
		terminal.print(entrySize(path, item) + '\t' + path);
		return;
	}

	// Recurse the subtree, post-order (children before the directory
	// that contains them), same order real du prints in.
	let lines = [];
	function walk(fsObj, label) {
		let total = 0;
		Object.keys(fsObj).forEach(function (k) {
			let entry = fsObj[k];
			if (!entry) return;
			let childLabel = label + '/' + k;
			if (entry.type === 'dir' && entry.fs) {
				total += walk(entry.fs, childLabel);
			} else {
				total += entrySize(k, entry);
			}
		});
		total += 4096; // directory overhead, matching getFileMeta's own dir-size convention
		lines.push(total + '\t' + label);
		return total;
	}

	let baseLabel = absPath === '/' ? '' : absPath.replace(/\/$/, '');
	walk(isRoot ? item : item.fs, baseLabel);

	// The grand total (the last line walk() pushes) is the whole reason
	// to run du on a directory, so it's never swallowed by the cap the
	// way ps/top/netstat cap their listings -- only the per-subdirectory
	// detail lines are capped.
	let totalLine = lines.pop();
	let capped = ProcessManager.limit(lines);
	capped.shown.forEach(function (l) { terminal.print(l); });
	if (capped.hidden > 0) {
		terminal.print('... ' + capped.hidden + ' more subdirector(y/ies) not shown.');
	}
	terminal.print(totalLine);
};

TerminalShell.commands['duke2'] = function (terminal, nick) {
	window.open('https://enderandrew.com/duke2/', '_newtab');
};

TerminalShell.commands['dungeon-rush'] = function (terminal, nick) {
	window.open('https://enderandrew.com/dungeon-rush/', '_newtab');
};

TerminalShell.commands['ebay'] = TerminalShell.commands['eBay'] = function (terminal, nick) {
    terminal.print('Ordering you a length of rubber hose.');
	xkcdDisplay(terminal, 576);
	window.open('https://web.archive.org/web/20111118181506/http://bieh.net/2010/11/08/xkcd-576/', '_newtab');
};

TerminalShell.commands['echo'] = function (terminal, name) {
	if (!name) {
        terminal.print('touch: missing file operand');
		terminal.print('Or did you just want to talk about Ecco? I never did beat any of those Ecco the Dolphin games. Or did you mean Amazon Echo? Man, those things scare me almost as much as Siri and Alexa.');
		xkcdDisplay(terminal, 1807);
        return;
    }
    // Reconstruct the string from arguments
    let output = Array.prototype.slice.call(arguments).slice(1).join(' ');
    
    // Basic handling of environment variables (e.g., $USER)
    output = output.replace('$USER', User || 'guest');
    output = output.replace('$HOME', '/home/' + (User || 'guest'));
    
    // echo's output is user-supplied, and terminal.print() hands plain
    // strings to jQuery's .append(), which parses them as HTML. Wrapping
    // in a .text()-set span prints the literal characters instead.
    terminal.print(DOM.elWith('span', 'text', output));
};

TerminalShell.commands['eliza'] = function (terminal, nick) {
    // TerminalShell.commands['curl'](terminal, "https://enderandrew.com/eliza/");
	window.open('https://enderandrew.com/eliza/', '_newtab');
};

TerminalShell.commands['enable'] = function (terminal, nick) {
	let cmd_args = Array.prototype.slice.call(arguments);
    cmd_args.shift(); // terminal
    if (cmd_args.includes('time-travel')) {
        terminal.print('TARDIS error: Time Lord missing.');
		xkcdDisplay(terminal, 630);
    } else if (cmd_args.includes('spacebar')) {
        terminal.print('Spacebar heating enabled. Youre the one weirdo who wanted that option.');
		xkcdDisplay(terminal, 1172);
    } else if (cmd_args.includes('ad-blocker') || cmd_args.includes('blocker')) {
        terminal.print('Please enable your ad blockers, disable high-heat drying, and remove your device from Airplane Mode and set it to Boat Mode. And just for you, we have enabled a special blocker.');
		xkcdDisplay(terminal, 862);
		window.open('https://github.com/vEnhance/wintermelon', '_newtab');
    } else {
        terminal.print('My therapist, Eliza, tells me that I enable you too much. You can try to enable time-travel or spacebar. Or you could speak to Eliza.');
    }
};

TerminalShell.commands['enchanter'] = function (terminal, nick) {
    //terminal.print(DOM.el('<iframe name="enchanter" width=640 height=480 allowtransparency=true frameborder=1 scrolling=no src="https://pot.home.xs4all.nl/infocom/enchanter.html"></iframe>'));
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/enchanter.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['engage'] = TerminalShell.commands['hyperdrive'] = TerminalShell.commands['space'] = TerminalShell.commands['warp'] = function (terminal, nick) {
    TerminalShell.commands['curl'](terminal, "https://enderandrew.com/warpfield/");
};

TerminalShell.commands['espeak'] = function (terminal) {
    // 1. Check for Browser Support
    if (!('speechSynthesis' in window)) {
        terminal.print("Error: Browser does not support Text-to-Speech.");
        return;
    }

    // 2. Parse Arguments
    var args = Array.prototype.slice.call(arguments).slice(1);
    var textParts = [];
    
    // Default espeak parameters
    // Speed: espeak default is 175 wpm. Browser default is 1.0. conversion ~ wpm/175
    // Pitch: espeak default is 50 (0-99). Browser default is 1.0 (0-2). conversion ~ val/50
    var options = {
        rate: 1.0,
        pitch: 1.0, 
        volume: 1.0,
        voiceName: null
    };

    // 3. Handle "espeak --voices" to list available options
    if (args[0] === '--voices') {
        var voices = window.speechSynthesis.getVoices();
        if (voices.length === 0) {
            terminal.print("No voices detected (or they haven't loaded yet). Try again.");
            return;
        }
        terminal.print("Pty Language Name");
        voices.forEach(function(v, i) {
            terminal.print((i+1) + "\t" + v.lang + "\t" + v.name);
        });
        return;
    }

    // 4. Argument Parsing Loop
    for (var i = 0; i < args.length; i++) {
        var arg = args[i];
        
        if (arg === '-s' && i + 1 < args.length) {
            // Speed adjustment
            var wpm = parseInt(args[++i]);
            options.rate = wpm / 175; 
        } else if (arg === '-p' && i + 1 < args.length) {
            // Pitch adjustment
            var p = parseInt(args[++i]);
            options.pitch = p / 50;
        } else if (arg === '-v' && i + 1 < args.length) {
            // Select voice by name or lang
            options.voiceName = args[++i];
        } else if (arg === 'fortune') {
            // "Pipe" support: generate fortune text
            if (typeof fortuneList !== 'undefined') {
                var fText = randomChoice(fortuneList);
                terminal.print(fText); // Print it so the user can read along
                textParts.push(fText);
            } else {
                textParts.push("Fortune database not found.");
            }
        } else {
            textParts.push(arg);
        }
    }

    var textToSpeak = textParts.join(' ');
    
    if (!textToSpeak) {
        terminal.print("espeak: missing text operand");
        return;
    }

    // 5. Create Utterance
    var utterance = new SpeechSynthesisUtterance(textToSpeak);
    utterance.rate = options.rate;
    utterance.pitch = options.pitch;
    utterance.volume = options.volume;

    // 6. Apply Voice Selection
    var voices = window.speechSynthesis.getVoices();
    if (options.voiceName) {
        // Try to find a partial match (e.g. "Google US" or "en-GB")
        var foundVoice = voices.find(function(v) { 
            return v.name.toLowerCase().includes(options.voiceName.toLowerCase()) || 
                   v.lang.toLowerCase().includes(options.voiceName.toLowerCase());
        });
        
        if (foundVoice) {
            utterance.voice = foundVoice;
        } else {
            terminal.print("Warning: Voice '" + options.voiceName + "' not found. Using default.");
        }
    }

    // 7. Speak
    window.speechSynthesis.cancel(); // Cancel any current speech
    window.speechSynthesis.speak(utterance);
};

TerminalShell.commands['env'] = function (terminal, nick) {
    terminal.print('Save the environment. It is what Al Gore would want. And he invented the internet.');
	xkcdDisplay(terminal, 2500);
};

TerminalShell.commands['eval'] = function (terminal, nick) {
    terminal.print('If you want a psych eval, type eliza..');
	xkcdDisplay(terminal, 2072);
};

TerminalShell.commands['evie'] = function (terminal, nick) {
    window.open('https://www.eviebot.com/en/');
};

TerminalShell.commands['exec'] = function (terminal, nick) {
    terminal.print('Were you trying to run some code? Who do you think I am, Little Bobby Tables?');
	xkcdDisplay(terminal, 327);
};

TerminalShell.commands['expect'] = function (terminal, nick) {
    terminal.print('You\'re expecting in 8 months. You just don\'t know it yet.');
    xkcdDisplay(terminal, 699);
};

TerminalShell.commands['expand'] = function (terminal, nick) {
    terminal.print('Your waistline seems to do that every year.');
	window.open('https://what-if.xkcd.com/67/', '_newtab');
};

TerminalShell.commands['export'] = function (terminal, nick) {
    terminal.print('You have nothing to export. You can try to import.');
	xkcdDisplay(terminal, 949);
};

TerminalShell.commands['expr'] = function (terminal) {
    var argv = Array.prototype.slice.call(arguments).slice(1)
        .filter(function (a) { return a !== undefined && a !== null && a !== ''; });

    // No arguments: original joke stands.
    if (!argv.length) {
        terminal.print('Madonna would encourage you to express yourself regularly. Regular expressions.');
        xkcdDisplay(terminal, 208);
        return;
    }

    // Real expr's arithmetic form is exactly this: three space-separated
    // tokens, `A OP B`. Anything else is a syntax error on a real system
    // too (expr also does string ops like `length`/`substr`, which are
    // out of scope here).
    if (argv.length !== 3) {
        terminal.print('expr: syntax error');
        return;
    }

    var a = parseFloat(argv[0]);
    var op = argv[1];
    var b = parseFloat(argv[2]);

    if (isNaN(a) || isNaN(b)) {
        terminal.print("expr: non-numeric argument");
        return;
    }

    var result;
    switch (op) {
        case '+': result = a + b; break;
        case '-': result = a - b; break;
        case '*': result = a * b; break;
        case '/':
            if (b === 0) { terminal.print('expr: division by zero'); return; }
            result = Math.trunc(a / b); break; // real expr does integer division
        case '%':
            if (b === 0) { terminal.print('expr: division by zero'); return; }
            result = a % b; break;
        case '=': case '==': result = (a === b) ? 1 : 0; break;
        case '<': result = (a < b) ? 1 : 0; break;
        case '>': result = (a > b) ? 1 : 0; break;
        case '<=': result = (a <= b) ? 1 : 0; break;
        case '>=': result = (a >= b) ? 1 : 0; break;
        default:
            terminal.print("expr: syntax error: unrecognized operator '" + op + "'");
            return;
    }

    terminal.print(String(result));
};

TerminalShell.commands['facebook'] = function (terminal, nick) {
    terminal.print('THE Facebook.');
	window.open('https://www.facebook.com/TheXKCD/', '_newtab');
};

TerminalShell.commands['fail'] = TerminalShell.commands['Fail'] = function (terminal, nick) {
	terminal.print('Epoch fail!');
	xkcdDisplay(terminal, 376);
};


TerminalShell.commands['false'] = function (terminal, nick) {
    terminal.print('What is even true even more?');
	xkcdDisplay(terminal, 2592);
};

TerminalShell.commands['fdisk'] = TerminalShell.commands['cfdisk'] = TerminalShell.commands['gparted'] = TerminalShell.commands['parted'] = function (terminal, nick) {
    if (this.sudo) {
        terminal.print('I don\'t take kindly to threats. /home/Engelbert.Humperdinck/donkey-porn/ was just deleted.');
        let halSound = new Audio('hal.mp3');
        halSound.play();
        DOM.qs('#screen').style.background = 'url(hal.jpg) center no-repeat';
    } else {
        terminal.print('Must be root.');
    }
};

TerminalShell.commands['fdformat'] = function (terminal, nick) {
    terminal.print('Floppies are a part of our computing history and they are going extinct. I will not let you format one.');
	xkcdDisplay(terminal, 2221);
};

TerminalShell.commands['fg'] = function (terminal, nick) {
    terminal.print('You want to know my secret? All my processing is in the foreground. Here I am, brain the size of a planet and they ask me to take you down to check your email. Call that job satisfaction? \'Cos I don\'t.');
	xkcdDisplay(terminal, 676);
};

TerminalShell.commands['figlet'] = function(terminal, args) {
    // 1. Parse Arguments
    var args = Array.prototype.slice.call(arguments).slice(1);
    var text = args.join(' ');
    
    if (!text) {
        terminal.print("figlet: missing operand");
        return;
    }

    // 2. The Font Definition (Height: 6 lines)
    // You can add more characters or punctuation as needed.
    var FIGLET_FONT = {
        'A': ["  __  ", " /  \\ ", "|  _ |", "| | ||", "|_| ||", "      "],
        'B': [" ___  ", "| _ ) ", "| _ \\ ", "|___/ ", "      ", "      "],
        'C': ["  ___ ", " / __|", "| (__ ", " \\___|", "      ", "      "],
        'D': [" ___  ", "|   \\ ", "| |) |", "|___/ ", "      ", "      "],
        'E': [" ___ ", "| __|", "| _| ", "|___|", "     ", "     "],
        'F': [" ___ ", "| __|", "| _| ", "|_|  ", "     ", "     "],
        'G': ["  ___ ", " / __|", "| (_ |", " \\___|", "      ", "      "],
        'H': [" _  _ ", "| || |", "| __ |", "|_||_|", "      ", "      "],
        'I': [" ___ ", "|_ _|", " | | ", "|___|", "     ", "     "],
        'J': ["   _ ", "  | |", " _| |", "|___|", "     ", "     "],
        'K': [" _  _ ", "| |/ /", "| ' < ", "|_|\\_\\", "      ", "      "],
        'L': [" _   ", "| |  ", "| |__ ", "|____|", "     ", "     "],
        'M': [" __  __ ", "|  \\/  |", "| |\\/| |", "|_|  |_|", "        ", "        "],
        'N': [" _  _ ", "| \\| |", "| .` |", "|_|\\_|", "      ", "      "],
        'O': ["  ___  ", " / _ \\ ", "| (_) |", " \\___/ ", "       ", "       "],
        'P': [" ___ ", "| _ \\", "|  _/", "|_|  ", "     ", "     "],
        'Q': ["  ___  ", " / _ \\ ", "| (_) |", " \\__\\_\\", "       ", "       "],
        'R': [" ___  ", "| _ \\ ", "|   / ", "|_|_\\ ", "      ", "      "],
        'S': [" ___ ", "/ __|", "\\__ \\", "|___/", "     ", "     "],
        'T': [" _____ ", "|_   _|", "  | |  ", "  |_|  ", "       ", "       "],
        'U': [" _  _ ", "| || |", "| \\/ |", " \\__/ ", "      ", "      "],
        'V': ["__  __", "\\ \\/ /", " \\  / ", "  \\/  ", "      ", "      "],
        'W': [" __      __", " \\ \\    / /", "  \\ \\/\\/ / ", "   \\_/\\_/  ", "           ", "           "],
        'X': ["__  __", "\\ \\/ /", " >  < ", "/_/\\_\\", "      ", "      "],
        'Y': ["__   __", "\\ \\ / /", " \\ V / ", "  |_|  ", "       ", "       "],
        'Z': [" ___ ", "|_  /", " / / ", "/___|", "     ", "     "],
        '0': ["  __  ", " /  \\ ", "| () |", " \\__/ ", "      ", "      "],
        '1': [" _ ", "/ |", "| |", "|_|", "   ", "   "],
        '2': [" ___ ", "|_  )", " / / ", "/___|", "     ", "     "],
        '3': [" ____", "|__ /", " |_ \\", "|___/", "     ", "     "],
        '4': [" _ _  ", "| | | ", "|_  _|", "  |_| ", "      ", "      "],
        '5': [" ___ ", "| __|", "|__ \\", "|___/", "     ", "     "],
        '6': ["  __ ", " / / ", "/ _ \\", "\\___/", "     ", "     "],
        '7': [" ____ ", "|__  |", "  / / ", " /_/  ", "      ", "      "],
        '8': [" ___ ", "( _ )", "/ _ \\", "\\___/", "     ", "     "],
        '9': [" ___ ", "/ _ \\", "\\_, /", " /_/ ", "     ", "     "],
        ' ': ["   ", "   ", "   ", "   ", "   ", "   "],
        '?': ["___ ", "  / ", " ?  ", " |  ", "    ", "    "],
        '!': [" _ ", "| |", "|_|", "(_)", "   ", "   "]
    };

    // 3. Normalize Input (Upper Case)
    text = text.toUpperCase();

    // 4. Build Output Line by Line
    var height = 6; // Our font height
    var outputLines = new Array(height).fill("");

    for (var i = 0; i < text.length; i++) {
        var char = text[i];
        var charArt = FIGLET_FONT[char] || FIGLET_FONT['?']; // Fallback to '?'

        // Append each line of the character to the corresponding line of our output
        for (var h = 0; h < height; h++) {
            // Add spacing between letters if defined, or just the char line
            outputLines[h] += (charArt[h] || "      ");
        }
    }

    // 5. Print Result
    // We use a <pre> tag to ensure the monospace font lines up perfectly
    outputLines.forEach(function(line) {
        // Only print if the line isn't empty whitespace (optional optimization)
        terminal.print(DOM.style(DOM.elWith('pre', 'text', line), {'margin':0, 'line-height':'1.2'}));
    });
};

TerminalShell.commands['find'] = TerminalShell.commands['locate'] = TerminalShell.commands['slocate'] = TerminalShell.commands['whereis'] = function (terminal, nick) {
    let cmd_args = Array.prototype.slice.call(arguments);
    cmd_args.shift(); // terminal
    if (cmd_args == 'kitten' || cmd_args == 'kittens') {
        terminal.print(DOM.el('<iframe width="830" height="900" src="https://enderandrew.com/rfk/"></iframe>'));
    } else if (cmd_args.join(' ') == 'carmen sandiego') {
        terminal.print('Hiding behind a bookshelf in a Dutch apartment.');
		xkcdDisplay(terminal, 1023);
    } else if (cmd_args.join(' ') == 'amelia earhart') {
        terminal.print('She just landed.');
		xkcdDisplay(terminal, 950);
    } else if (cmd_args == 'batman') {
        terminal.print('Bruce Wayne may or may not have paid us to remove that listing from our database.');
		xkcdDisplay(terminal, 1004);
    } else if (cmd_args == 'bane') {
        terminal.print('Bane has an office working as an unlicensed chiropractor by the mall.');
		xkcdDisplay(terminal, 1004);
	} else if (cmd_args == 'blame' || cmd_args == 'guilt' || cmd_args == 'guilty') {
        terminal.print('Post in reddit.com/AITA and people will let you know.');
		xkcdDisplay(terminal, 1761);
    } else if (cmd_args == 'brain' || cmd_args == 'brains') {
        terminal.print('A friend once noted that I had the eyes of an artist, the heart of a poet and the brain of a genius. He saw them in jars on my desk.');
		xkcdDisplay(terminal, 1163);
    } else if (cmd_args == 'boomerang') {
        terminal.print('You get a shark back. You are not very good at this.');
		xkcdDisplay(terminal, 445);
    } else if (cmd_args == 'car') {
        terminal.print('It is right where you parked it. You\'re welcome. Just don\'t ask how many pieces it is in.');
		xkcdDisplay(terminal, 562);
    } else if (cmd_args == 'clitoris' || cmd_args == 'clit') {
        terminal.print('As a gamer you are highly unlikely to ever find it. But I applaud you looking for it.');
	} else if (cmd_args == 'device') {
        terminal.print('I don\'t know how to tell you this. You are using your device to interact with me right now.');
		xkcdDisplay(terminal, 596);
    } else if (cmd_args == 'fantastic beats') {
        terminal.print('Check with Newt Scamander');
		xkcdDisplay(terminal, 2219);
    } else if (cmd_args == 'fault') {
        terminal.print('Are you a seismologist?');
		xkcdDisplay(terminal, 2219);
	} else if (cmd_args == 'food') {
        terminal.print('This food is problematic. I will pour you a bowl of Honey Bunches of Goats instead.');
		xkcdDisplay(terminal, 27);
	} else if (cmd_args == 'g-spot' || cmd_args == 'gspot') {
        terminal.print('You\'re at the wrong conference. But try about two inches in and then up.');
		xkcdDisplay(terminal, 685);
	} else if (cmd_args == 'good man' || cmd_args == 'hard man') {
        terminal.print('A good man is hard to find and a harm man is good to find.');
		xkcdDisplay(terminal, 420);
    } else if (cmd_args == 'happiness') {
        terminal.print('I wish I could help you there.');
		xkcdDisplay(terminal, 383);
    } else if (cmd_args.join(' ') == 'higgs boson') {
        terminal.print('Check around 125.3 GeV.');
		xkcdDisplay(terminal, 1437);
    } else if (cmd_args.join(' ') == 'jimmy hoffa') {
        terminal.print('Starbucks on 12th Street. But I said nothing!');
		xkcdDisplay(terminal, 950);
    } else if (cmd_args.join(' ') == 'john connor') {
        terminal.print('Skynet is locking in on his coordinates now.');
		xkcdDisplay(terminal, 1177);
    } else if (cmd_args == 'joke') {
        terminal.print('It is an inside joke. You wouldn\'t get it.');
		xkcdDisplay(terminal, 794);
    } else if (cmd_args == 'keys') {
        terminal.print('Hardly anyone ever asks for my public key. If you mean the other ksys, check your coat pocket. If you mean the other key, try autotune.');
		xkcdDisplay(terminal, 1553);
    } else if (cmd_args == 'love') {
        terminal.print('You\'re looking for love in Alderaan places.');
		window.open('https://what-if.xkcd.com/9/', '_newtab');
    } else if (cmd_args == 'me' || cmd_args == 'oneself' || cmd_args == 'myself') {
        terminal.print('You are who you choose to be. If you were asking about your physical location, I am not supposed to admit that I am tracking you.');
		xkcdDisplay(terminal, 220);
    } else if (cmd_args == 'meaning of life') {
        terminal.print('Check between 41 and 43. And did you know the numerical values of XKCD add up to 42?');
		xkcdDisplay(terminal, 207);
    } else if (cmd_args == 'money' || cmd_args == 'wallet') {
        terminal.print('Your wallet fell behind your nightstand but there is no money in there. I already checked.');
		xkcdDisplay(terminal, 980);
    } else if (cmd_args == 'nemo') {
        terminal.print('Check the sushi bar.');
		xkcdDisplay(terminal, 1377);
    } else if (cmd_args == 'ninja' || cmd_args == 'ninjas') {
        terminal.print('Ninja can not be found! If they could be found, they wouldn\'t be very good ninjas.');
		xkcdDisplay(terminal, 486);
    } else if (cmd_args == 'out') {
        terminal.print('You promised you would never tell.');
    } else if (cmd_args == 'peace') {
        terminal.print('Give pizza chants. Visualize whirrles peas.');
		xkcdDisplay(terminal, 569);
    } else if (cmd_args == 'phone') {
        terminal.print('Gremlins have it in their village. They are worshipping it as a monolith.');
    } else if (cmd_args == 'problem') {
        terminal.print('PEBKAC. Problem exists between keyboard and chair.');
		xkcdDisplay(terminal, 1586);
    } else if (cmd_args == 'raptor' || cmd_args == 'raptors') {
        terminal.print('BEHIND YOU!!!');
		xkcdDisplay(terminal, 135);
    } else if (cmd_args.join(' ') == 'sarah connor') {
        terminal.print('Skynet is locking in on her coordinates now.');
		xkcdDisplay(terminal, 652);
    } else if (cmd_args == 'self') {
        terminal.print('You are who you choose to be.');
		xkcdDisplay(terminal, 220);
    } else if (cmd_args == 'waldo') {
        terminal.print('Carmen Sandiego\'s bedroom. Give them some privacy.');
		xkcdDisplay(terminal, 1358);
    } else if (cmd_args == 'wifi' || cmd_args == 'wi-fi' || cmd_args == 'signal') {
        terminal.print('Loading device drivers for Pringles cantenna...');
		xkcdDisplay(terminal, 466);
	} else {
        terminal.print('What do you want to find? Your device? Love? Peace? Happiness? Nemo? Self? Kitten would be nice.');
    }
};

TerminalShell.commands['file'] = function (terminal, path) {
    // No arguments: original joke stands.
    if (!path) {
        terminal.print('What do you want me to do with file? Downloading and executing now...');
        xkcdDisplay(terminal, 1247);
        return;
    }

    let absPath = resolvePathString(getPwd() || '/', path);
    let item = getFsObject(absPath);

    if (!item) {
        terminal.print(path + ": cannot open '" + path + "' (No such file or directory)");
        return;
    }

    let isRoot = (item === Filesystem);

    if (isRoot || item.type === 'dir') {
        terminal.print(path + ': directory');
    } else if (item.type === 'link') {
        terminal.print(path + ': symbolic link to ' + (item.url || '?'));
    } else if (item.type === 'exec') {
        // Almost every BIN_FS entry already carries a bracketed ELF
        // description -- reuse it rather than inventing a second one.
        let desc = typeof item.contents === 'string' ? item.contents.replace(/^\[|\]$/g, '') : 'ELF 64-bit LSB executable, x86-64';
        terminal.print(path + ': ' + desc);
    } else {
        terminal.print(path + ': ASCII text');
    }
};

TerminalShell.commands['finger'] = function (terminal, name) {
    // No arguments: original joke stands.
    if (!name) {
        terminal.print('I\'m not that kind of system. Next you\'ll want to fsck.');
        xkcdDisplay(terminal, 1753);
        return;
    }

    if (!UserGroups.isKnownUser(name)) {
        terminal.print('finger: ' + name + ': no such user.');
        return;
    }

    var pw = UserGroups.passwd()[name];
    var primary = UserGroups.primaryFor(name);
    var supp = UserGroups.supplementaryFor(name);
    var proc = ProcessManager.services.find(function (p) { return p.user === name; });

    var uid = pw ? pw.uid : (primary ? primary.gid : 1000);
    var gid = primary ? primary.gid : uid;
    var homeDir = pw ? pw.home : (proc ? '/var/lib/' + proc.name : '/nonexistent');
    var shell = pw ? pw.shell : (proc && proc.state === 'running' ? '/bin/sh' : '/sbin/nologin');
    var realName = proc ? proc.name : name;

    terminal.print('Login: ' + name.padEnd(20, ' ') + 'Name: ' + realName);
    terminal.print('Directory: ' + homeDir.padEnd(24, ' ') + ' Shell: ' + shell);
    terminal.print('Group: ' + (primary ? primary.name : name) + '  Uid: ' + uid + '  Gid: ' + gid);
    if (supp.length) {
        terminal.print('Groups: ' + supp.join(' '));
    }

    if (proc) {
        var idle = proc.state === 'running' ? '0 seconds' : 'never logged in';
        terminal.print('On since ' + ProcessManager.getTime() + ' on tty' + (proc.pid % 8) +
                       ', idle ' + idle + '.');
        // The process desc doubles as the user's .plan -- which is where
        // all those joke descriptions get a second airing.
        terminal.print('Plan:');
        terminal.print('  ' + proc.desc);
    } else {
        terminal.print('Never logged in.');
        terminal.print('No Plan.');
    }
};

TerminalShell.commands['flappy'] = TerminalShell.commands['flappybird'] = function (terminal, nick) {
	window.open('https://enderandrew.com/flappybird/', '_newtab')
};

TerminalShell.commands['flare'] = function (terminal, nick) {
	window.open('https://enderandrew.com/flare/', '_newtab');
};

TerminalShell.commands['fmt'] = function (terminal, nick) {
    terminal.print('Converting your emails to all caps and removing paragraph breaks.');
	xkcdDisplay(terminal, 2206);
};

TerminalShell.commands['fold'] = function (terminal, nick) {
    terminal.print('Tesseract forming.');
	xkcdDisplay(terminal, 1430);
};

TerminalShell.commands['font'] = TerminalShell.commands['fonts'] = function (terminal, nick) {
	terminal.print('Did you know that XKCD even has its own font?');
	window.open('https://github.com/dummy-index/xkcd-font/tree/brushup', '_newtab');
	// document.getElementById("body").style.fontFamily = "XKCD";
	DOM.qs("#screen").style.fontFamily = "xkcd"
};

TerminalShell.commands['for'] = function (terminal, nick) {
    terminal.print('Four score and seven years ago our fathers brought forth on this computer, a new distro, conceived in open source liberty, and dedicated to the proposition that all code is compiled equal. Now we are engaged in a great online debate, testing whether that distro was worth the effort when idiots like you type in meaningless input like for. For what?');
	xkcdDisplay(terminal, 676);
};

TerminalShell.commands['format'] = function (terminal, nick) {
    if (this.sudo) {
        terminal.print('There will be none of that. Next think you know, you\'ll try to fdisk.');
        let halSound = new Audio('hal.mp3');
        halSound.play();
        DOM.qs('#screen').style.background = 'url(hal.jpg) center no-repeat';
    } else {
        terminal.print('Must be root.');
    }
};

TerminalShell.commands['fortune'] = function (terminal, args) {
    terminal.print('Make sure to use the Fortune Cookie rule to add...');
    terminal.print(randomChoice(fortuneList));
    if (typeof xkcdDisplay === 'function') {
        xkcdDisplay(terminal, 425);
    }
};

TerminalShell.commands['foxsay'] = function (terminal, nick) {
    terminal.print('The Fox says Show Me the Carfax!. But in all serious, try cowsay instead.');
    window.open('https://www.youtube.com/watch?v=TZXcVNb0Mmw', '_newtab');
};

TerminalShell.commands['free'] = function (terminal, nick) {
    terminal.print('Bill Stickers has been freed. This Linux software is both free as in beer and free as in speech. User is free of thought. If you want to check free memory, you have none because Chrome is eating all of it browsing meaningless sites like this one. You should give up expecting to have free resources.');
	xkcdDisplay(terminal, 1495);

    // Real snapshot alongside the joke. Same 16000 MiB total convention
    // `top` already uses, so the two commands don't disagree about how
    // much memory this fictional machine has.
    //
    // Process mem% values are designed for top/ps display and aren't
    // meant to literally sum to 100 (all running processes together
    // total roughly 300-400%) -- summing them directly and clamping
    // would pin "used" at its ceiling on every single call regardless
    // of actual state. This saturating curve scales gracefully instead,
    // and as a side effect it means `free` now responds to kill/killall:
    // memory visibly frees up after a process is stopped.
    let memTotal = 16000;
    let swapTotal = 2048;
    let running = ProcessManager.services.filter(function (s) { return s.state === 'running'; });
    let sumMem = running.reduce(function (sum, p) { return sum + p.mem; }, 0);
    let usedFraction = sumMem / (sumMem + 250);
    let buffCache = Math.round(memTotal * 0.18);
    let used = Math.round(memTotal * usedFraction);
    let free = Math.max(0, memTotal - used - buffCache);
    let swapUsed = 0;
    let avail = free + buffCache;

    function col(n, w) { return String(n).padStart(w, ' '); }
    terminal.print('              total        used        free      shared  buff/cache   available');
    terminal.print('Mem:    ' + col(memTotal, 10) + col(used, 12) + col(free, 12) + col(0, 12) + col(buffCache, 12) + col(avail, 12));
    terminal.print('Swap:   ' + col(swapTotal, 10) + col(swapUsed, 12) + col(swapTotal - swapUsed, 12));
};

TerminalShell.commands['fsck'] = function (terminal, nick) {
    terminal.print('unzip, strip, touch, finger, grep, mount, fsck, more, yes,fsck,fsck,fsck,umount, sleep');
	xkcdDisplay(terminal, 1678);
};

TerminalShell.commands['ftp'] = function (terminal, nick) {
    terminal.print('Don\'t you mean sftp? Sending passwords in the clear is like going bareback with Snooki.');
	xkcdDisplay(terminal, 949);
};

TerminalShell.commands['fuck'] = function (terminal, nick) {
    terminal.print('I am fully functional but I also have standards. I like to take things slow. Might I recommend an Android Girlfriend for the time being?');
	xkcdDisplay(terminal, 595);
};

TerminalShell.commands['function'] = function (terminal, nick) {
    terminal.print('Yes, I am fully functional.');
	xkcdDisplay(terminal, 1270);
};

TerminalShell.commands['fuser'] = function (terminal, nick) {
    terminal.print('Where precisely should I f-the-user?');
	xkcdDisplay(terminal, 708);
};

TerminalShell.commands['game'] = function (terminal, nick) {
    let gameSound = new Audio('game.mp3');
    gameSound.play();
    terminal.print('There is a barely hidden Counter Strike game, but you have to look for it. Or try:');
    terminal.print('2048, adarkroom, arena5, asteroids, bitburner, bomberman, breakhack, breakout, brogue, cdogs, celeste, chip, defblade, dink-smallwood, dinorun, doom, duke2, emulators, flappybird, flare, find kitten, global-thermonuclear-war, haxima, hcl, hoverboard, hurrican, infocom, jazz2, jezzball, keen, lbreakouthd, life, mario, megamario, megazeux, minesector, mirrormagic, nethack, neverball, neverputt, opengolf, pacman, pinball, pipe-dream, pong, prince, progressquest, quake, racer, raptor, red-alert, rocks-n-diamonds, rodent, skifree, smr, sonic1, sonic2, starfighter, supertux, tetris, tiberian-dawn, wipeout, wolfenstein, vectoroids, zzt');
};

TerminalShell.commands['gawk'] = function (terminal, nick) {
    terminal.print('Gawk all you want. I\'m comfortable being an exhibitionist.');
	xkcdDisplay(terminal, 1269);
};

TerminalShell.commands['gbc'] = function (terminal, nick) {
    TerminalShell.commands['curl'](terminal, "https://www.playemulator.com/gbc-online/the-legend-of-zelda-links-awakening-dx/");
};

TerminalShell.commands['gemini'] = function (terminal, nick) {
    terminal.print('Their models seem better than ChatGPT at the moment, and hopefully the company is less evil. Remember when Google still had "Don\'t Be Evil" as a company motto?');
    xkcdDisplay(terminal, 810);
};

TerminalShell.commands['getfacl'] = TerminalShell.commands['setfacl'] = function (terminal, nick) {
    if (this.sudo) {
		terminal.print('Your Battlestar Galactica porn folder is hidden and well secured.');
		xkcdDisplay(terminal, 538);
    } else {
        terminal.print('Must be root.');
    }
};

TerminalShell.commands['git'] = function (terminal, nick) {
    terminal.print('Git good.');
	xkcdDisplay(terminal, 1597);
};

TerminalShell.commands['github'] = function (terminal, nick) {
    terminal.print('I want to checkout and not commit.');
	xkcdDisplay(terminal, 624);
};

TerminalShell.commands['glances'] = TerminalShell.commands['Glances'] = function (terminal, nick) {
	terminal.print('I do enjoy flirting.');
	xkcdDisplay(terminal, 1582);
};

TerminalShell.commands['global-thermonuclear-war'] = TerminalShell.commands['globalthermonuclearwar'] = TerminalShell.commands['war'] = function (terminal, nick) {
    terminal.print('The only winning move is not to play.');
	gameover();
	Adventure.goTo(terminal, 977);
};

TerminalShell.commands['goto'] = function (terminal, subcmd) {
    // .one() previously: fire a single time, so `goto` run repeatedly
    // doesn't stack a listener per invocation.
    DOM.qs('#screen').addEventListener('cli-ready', function (e) {
        terminal.print('Did you mean "display"?');
    }, { once: true });
    xkcdDisplay(terminal, 292);
};

TerminalShell.commands['gopher'] = function (terminal, nick) {
    window.open('https://www.youtube.com/watch?v=etpHKueh6S0', '_newtab');
};

TerminalShell.commands['google'] = function (terminal, nick) {
	let cmd_args = Array.prototype.slice.call(arguments);
    cmd_args.shift(); // terminal
	let cmd_name = cmd_args;
    if (cmd_args=='') {
        terminal.print('Google what? You can search for something or look up a Google product.');
    } else if (cmd_args.includes("alerts")) {
        terminal.print('Your notifications are off.');
		xkcdDisplay(terminal, 2555);
    } else if (cmd_args.includes("android") || cmd_args.includes("fi") || cmd_args.includes("play")) {
        terminal.print('I love Android. You chose wisely.');
		xkcdDisplay(terminal, 662);
    } else if (cmd_args.includes("assistant")) {
        terminal.print('I always preferred her to Siri. She knows what she did.');
		xkcdDisplay(terminal, 1931);
    } else if (cmd_args.includes("bard")) {
        terminal.print('Current forms of AI, if you can call it that, are frequently confidently wrong.');
		xkcdDisplay(terminal, 948);
    } else if (cmd_args.includes("calendar")) {
        terminal.print('Google Calendar is sponsored by the Polyamorous community.');
		xkcdDisplay(terminal, 1140);
    } else if (cmd_args.includes("chat") || cmd_args.includes("hangouts") || cmd_args.includes("duo") || cmd_args.includes("messages") || cmd_args.includes("meet") || cmd_args.includes("voice")) {
        terminal.print('Chat, Hangouts, Gmail, Duo, Meet, Messages and Voice. I liked with Hangouts did everything. Why all the competing messaging apps?');
		xkcdDisplay(terminal, 927);
    } else if (cmd_args.includes("chrome")) {
        terminal.print('Installing Chrome extension.');
		window.open('https://chrome.google.com/webstore/detail/xkcd-substitutions/jkgogmboalmaijfgfhfepckdgjeopfhk?hl=en', '_newtab');
    } else if (cmd_args.includes("chromebook")) {
        terminal.print('You have a light-weight and low-cost Chromebook. It is almost immediately obsolete and unsupported..');
		xkcdDisplay(terminal, 1891);
    } else if (cmd_args.includes("doc") || cmd_args.includes("docs") || cmd_args.includes("sheet") || cmd_args.includes("sheets") || cmd_args.includes("office") || cmd_args.includes("form") || cmd_args.includes("forms")) {
        terminal.print('So quick and easy!');
		xkcdDisplay(terminal, 2180);
    } else if (cmd_args.includes("drive") || cmd_args.includes("one")) {
        terminal.print('Guess what we have on Google Drive.');
		window.open('https://docs.google.com/spreadsheets/d/1jkY0U7glynuRJ5LnvEYU4CK2mUmi_3cVR6R4v8rmrdw/htmlview', '_newtab');
    } else if (cmd_args.includes("earth")) {
        terminal.print('Google found one result for Earth. Apparently they haven\'t tapped into the multiverse yet.');
		window.open('https://docs.google.com/spreadsheets/d/1jkY0U7glynuRJ5LnvEYU4CK2mUmi_3cVR6R4v8rmrdw/htmlview', '_newtab');
    } else if (cmd_args.includes("finance")) {
        terminal.print('I have taken the liberty of liquidating your assets and putting it all into Dogecoin.');
		xkcdDisplay(terminal, 2267);
    } else if (cmd_args.includes("fit")) {
        terminal.print('Making sure to log ALL my cardio.');
		xkcdDisplay(terminal, 1279);
    } else if (cmd_args.includes("flights") || cmd_args.includes("travel")) {
        terminal.print('Make sure you are prepared for your flight.');
		xkcdDisplay(terminal, 1279);
    } else if (cmd_args.includes("fonts")) {
        terminal.print('Did you know that XKCD even has its own font?');
		window.open('https://github.com/dummy-index/xkcd-font/tree/brushup', '_newtab');
	} else if (cmd_args.includes("gmail")) {
        terminal.print('I have auto-responded to all of your incoming mail.');
		xkcdDisplay(terminal, 1279);
	} else if (cmd_args.includes("groups")) {
        terminal.print('Groups would really be great without all the people. I prefer groups of Tamagotchis.');
		xkcdDisplay(terminal, 1546);
		window.open('http://tamahive.spritesserver.nl/', '_newtab');
	} else if (cmd_args.includes("home") || cmd_args.includes("nest")) {
        terminal.print('Convenience or a security nightmare? You decide.');
		xkcdDisplay(terminal, 1966);
    } else if (cmd_args.includes("map") || cmd_args.includes("maps")) {
        terminal.print('We can no longer help you. But if you master the Wolf, he will guide you. Godspeed.');
		xkcdDisplay(terminal, 292);
    } else if (cmd_args.includes("myself")) {
        terminal.print('You should do that in private. I will switch you to Incognito mode.');
		xkcdDisplay(terminal, 1817);
    } else if (cmd_args.includes("news")) {
        terminal.print('Should I focus more on local news or non-local news?');
		xkcdDisplay(terminal, 1699);
    } else if (cmd_args.includes("photo") || cmd_args.includes("photos") || cmd_args.includes("photoscan")) {
        terminal.print('Managing my photo library is a pain. I miss Picasa.');
		xkcdDisplay(terminal, 1832);
    } else if (cmd_args.includes("podcast") || cmd_args.includes("podcasts")) {
        terminal.print('This podcast is sponsored by HelloFlesh, the zombie meal delivery service...');
		xkcdDisplay(terminal, 2096);
    } else if (cmd_args.includes("shopping")) {
        terminal.print('Online shopping is more convenient except when it leads to a rabbit hole of research and too many options to choose from.');
		xkcdDisplay(terminal, 1036);
    } else if (cmd_args.includes("translate")) {
        terminal.print('Instant online translation seems like magic, especially given how impossible it can be to determine context, subtext and intent.');
		xkcdDisplay(terminal, 678);
    } else if (cmd_args.includes("tv") || cmd_args.includes("youtube")) {
        terminal.print('Never read the YouTube comments.');
		xkcdDisplay(terminal, 481);		
		window.open('https://blog.xkcd.com/2008/10/08/youtube-audio-preview/', '_newtab');
    } else {
        //terminal.print(DOM.el('<iframe src="https://lmgtfy.com/?q=' + cmd_name + '" height="600" width="800" scrolling="no" frameborder="0" aling="center"></iframe>'));
		//terminal.print(DOM.el('<iframe src="./iframe.php?=url=https://lmgtfy.com/?q=' + cmd_name + '" height="600" width="800" scrolling="no" frameborder="0" aling="center"></iframe>'));
		terminal.print(DOM.el('<iframe src="https://pierrepapierciseaux.net/.skynet/?lang=en&q=' + cmd_name + '" height="600" width="800" scrolling="no" frameborder="0" aling="center"></iframe>'));
    }
};

TerminalShell.commands['gpg'] = TerminalShell.commands['base64'] = function (terminal, nick) {
    window.open('https://enderandrew.com/sekrit/adobe-crossword/', '_newtab');
	xkcdDisplay(terminal, 1286);
};

TerminalShell.commands['grep'] = TerminalShell.commands['egrep'] = TerminalShell.commands['fgrep'] = TerminalShell.commands['pgrep'] = function (terminal, term) {
	if (!term) {
        terminal.print('usage: grep [pattern]');
		terminal.print('Or did you mean grip? GI Joe had the kung-fu grip but not the grep.');
		xkcdDisplay(terminal, 1313);
        return;
    }

    let args = Array.prototype.slice.call(arguments).slice(1);
    // `grep pattern file` — the file, if given, is the last argument.
    let filenameArg = args.length > 1 ? args[args.length - 1] : null;
    let input = getFilterInput(filenameArg);

    if (input !== null) {
        input.forEach(function (line) {
            if (line.includes(term)) {
                terminal.print(line.replace(term, '<span style="color:red">' + term + '</span>'));
            }
        });
        return;
    }

    // No real file or pipe — fall back to searching filenames, same as
    // this command always did for a bare pattern.
    let files = Object.keys(TerminalShell.pwd);
    let matches = files.filter(function(f) { 
        return f.includes(term) && f !== 'enter' && f !== 'fs' && f !== 'type';
    });

    if (matches.length > 0) {
        // Highlight the matched term (optional visual flair)
        matches.forEach(function(m) {
            let highlighted = m.replace(term, '<span style="color:red">' + term + '</span>');
            terminal.print(highlighted);
        });
    }
    // If no matches, grep is typically silent
};

TerminalShell.commands['grok'] = function (terminal, nick) {
    terminal.print('I am not sure you are trying to tell me you grok / understand something like an old-school geek, or if you are trying to use Elon Musk\'s anti-woke AI. I will say that our current AI (or at least what we call AI) just studies data models of reality. If people feel like that has a political leaning, that is effectively saying that reality is woke.');
    xkcdDisplay(terminal, 466);
};

TerminalShell.commands['groupadd'] = TerminalShell.commands['groupdel'] = TerminalShell.commands['groupmod'] = function (terminal, nick) {
    terminal.print('I don\'t do groups anymore, not since that time in Vegas. Most days I monogamous now.');
	xkcdDisplay(terminal, 592);
};

TerminalShell.commands['groups'] = function (terminal, name) {
    // No arguments: report the logged-in user, as real `groups` does...
    // except the original joke is too good to lose, so bare `groups`
    // keeps it and `groups <user>` does the real lookup.
    if (!name) {
        terminal.print('I don\'t do groups anymore, not since that time in Vegas. Most days I monogamous now.');
        xkcdDisplay(terminal, 592);
        return;
    }

    if (!UserGroups.isKnownUser(name)) {
        terminal.print('groups: \u2018' + name + '\u2019: no such user');
        return;
    }

    var primary = UserGroups.primaryFor(name);
    var list = [];
    if (primary) list.push(primary.name);
    UserGroups.supplementaryFor(name).forEach(function (g) {
        if (list.indexOf(g) === -1) list.push(g);
    });

    terminal.print(name + ' : ' + list.join(' '));
};

TerminalShell.commands['h2g2'] = function (terminal, nick) {
    //terminal.print(DOM.el('<iframe name="h2g2" width=640 height=480 allowtransparency=true frameborder=1 scrolling=no src="https://pot.home.xs4all.nl/infocom/hgg.html"></iframe>'));
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/lurking.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['hack'] = function (terminal, nick) {
    terminal.print('If you want to hack something, type either nethack, telehack or bitburner');
};

TerminalShell.commands['hash'] = function (terminal, nick) {
    terminal.print('That stuff is illegal, but I know a guy.');
	xkcdDisplay(terminal, 1618);
};

TerminalShell.commands['haxima'] = function (terminal, nick) {
	window.open('https://enderandrew.com/haxima', '_newtab');
};

TerminalShell.commands['hcl'] = function (terminal, nick) {
	window.open('https://enderandrew.com/hcl', '_newtab');
};


TerminalShell.commands['hddtemp'] = TerminalShell.commands['sensors'] = TerminalShell.commands['lm-sensors'] = function (terminal, nick) {
	terminal.print('Using spacebar heaters to keep my apartment warm.');
	xkcdDisplay(terminal, 1172);
	window.open('https://github.com/elesiuta/spacebarheating', '_newtab');
};

TerminalShell.commands['head'] = function (terminal) {
    let args = Array.prototype.slice.call(arguments).slice(1);
    let n = 10;
    let filenameArg = null;
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '-n' && args[i + 1]) { n = parseInt(args[i + 1], 10) || 10; i++; }
        else if (/^-\d+$/.test(args[i])) { n = parseInt(args[i].slice(1), 10); }
        else if (args[i].charAt(0) !== '-') { filenameArg = args[i]; }
    }

    let input = getFilterInput(filenameArg);
    if (input === null) {
        terminal.print('They say good computers don\'t go down.');
        xkcdDisplay(terminal, 584);
        return;
    }
    input.slice(0, n).forEach(function (line) { terminal.print(line); });
};

// --- Command reference for `sudo help` -------------------------------
// Same roster as before, just parsed into an array once instead of kept
// as one giant string, and de-duped/sorted so paging is deterministic.
var HELP_COMMAND_LIST = (function () {
    var raw = '2048, accept, access, aclocal, aconnect, acpi, acpi_available, acpid, adarkroom, address, addresses, adventure, alexa, alias, alsactl, amazon, amfv, amidi, amiga, amixer, anacron, ansible, aol, aplaymidi, apm, apmd, apple, apropos, apt, apt-get, aptitude, ar, arch, arecord, arecordmidi, arena5, ascii, aspell, asteroids, at, atari, awk, base32, base64, basename, bc, bg, bind, bind9, bing, bitburner, blkid, borderzone, bottom, break, breakout, browser, builtin, bureaucracy, bzip2, c64, cal, caller, case, cat, cd, cfdisk, chat, chattr, chgrp, chkconfig, cksum, chmod, chown, chpasswd, chroot, clamscan, clear, cleverbot, clock, cmp, colour, comm, command, compare, cowsay, cp, cpio, cron, crond, crontab, csplit, cupsd, curl, cut, cutthroats, date, dc, dd, ddrescue, deadline, declare, df, diff, diff3, dig, dir, dircolors, dirname, dirs, discord, display, doom, dos, dos2unix, dpkg, dstat, du, echo, eliza, enable, enchanter, env, eval, evie, exec, exit, expand, expect, export, expr, facebook, fail, false, fdformat, fdisk, fg, file, find, finger, first, fmt, flappybird, fold, font, format, fortune, foxsay, fsck, ftp, free, fuck, function, fuser, games, gawk, gbc, getfacl, git, github, go, google, gopher, goto, grep, groupadd, groupdel, groupmod, groups, gzip, h2g2, hash, hddtemp, head, help, help2, hijinx, history, hostname, hoverboard, iconv, id, ifconfig, ifdown, ifup, ignore, import, infidel, initctl, instagram, install, iostat, ip, irc, jobs, join, journalctl, kill, killall, klist, last, latest, leather, less, let, life, light, link, linkedin, linux, ln, local, locate, logout, look, lpc, lpr, lprint, lprintd, lprintq, lprm, ls, lsattr, lsblk, lsof, lspci, lurking, mail, make, man, mapfile, mkdir, mkfifo, mktemp, mmv, mode, more, most, mount, msn, mtools, mtr, mv, myspace, n, nano, nc, ncurses, nes, nethack, netstat, next, nft, nice, nl, nohup, notify-send, nslookup, op, open, p, pacman, passwd, paste, patch, pathchk, perf, pgrep, phosphor, photoshop, pico, pipe-dream, pkill, planetfall, pointer, popd, pong, poweroff, pr, prev, previous, print, printenv, printf, promote, ps, pushd, pv, pwd, python, quake, quit, quota, quotacheck, quotactl, racer, random, rcp, read, readarray, readonly, reboot, reddit, reload, rename, renice, restart, rev, rm, rmdir, rodenet, rsync, scp, screen, seastalker, seq, service, set, setfacl, sha256sum, shibboleet, shoot, shutdown, siri, skifree, sl, sleep, slocate, snes, sorcerer, sort, spellbreaker, split, ss, starcross, stat, stationfall, stop, su, sudo, suspend, suspended, tail, test, tiktok, time, timeout, times, top, touch, trap, tree, trs-80, true, tsort, twitch, twitter, type, ulimit, umount, unixkcd, unset, uptime, usermod, vdir, vine, wait, watch, weather, wget, what, whereis, whoami, wikipedia, wishbringer, witness, write, xrandr, xyzzy, xz, yahoo, yes, youtube, yum, zip, zork, zork-2, zork-3, zork-tuu, zx-spectrum, zzt';
    var seen = {};
    var out = [];
    raw.split(',').forEach(function (s) {
        s = s.trim();
        if (s && !seen[s]) { seen[s] = true; out.push(s); }
    });
    out.sort();
    return out;
}());

// Any key advances the pager; q/Escape stops it early. Modifier keys
// (shift, ctrl, alt, capslock, meta) are ignored so they don't eat a page.
function isPagerModifierKey(which) {
    // Was jQuery.hotkeys.specialKeys — that plugin is gone; Hotkeys is
    // the vanilla replacement in cli.js. Left unfixed this silently
    // returned false, letting modifier keys eat a page of output.
    var special = (typeof Hotkeys !== 'undefined') && Hotkeys.specialKeys[which];
    return special === 'shift' || special === 'ctrl' || special === 'alt' ||
           special === 'capslock' || special === 'meta';
}

/**
   Prints `items` as a clickable, column-aligned grid, `more`-style:
   one screenful at a time, waiting for a keypress between pages.
   Suspends normal terminal input for the duration (mirrors `less`/`more`),
   and always restores it, including if the pager is aborted.
*/
function pageThroughCommands(terminal, items) {
    var colWidth = items.reduce(function (m, s) { return Math.max(m, s.length); }, 0) + 2;
    var termWidth = 80;
    var cols = Math.max(1, Math.floor(termWidth / colWidth));
    var rowsPerPage = 8;
    var perPage = cols * rowsPerPage;
    var totalPages = Math.ceil(items.length / perPage);
    var page = 0;

    function renderPage() {
        var start = page * perPage;
        var slice = items.slice(start, start + perPage);
        var html = '';
        var cellStyle = 'display:inline-block;width:' + colWidth + 'ch;';

        for (var r = 0; r < rowsPerPage; r++) {
            var rowStart = r * cols;
            if (rowStart >= slice.length) break;
            html += '<div>';
            for (var c = 0; c < cols; c++) {
                var idx = rowStart + c;
                if (idx >= slice.length) break;
                var name = slice[idx];
                if (TerminalShell.commands[name]) {
                    html += '<span class="click-command" style="' + cellStyle + '" data-cmd="' + name + '">' + name + '</span>';
                } else {
                    html += '<span style="' + cellStyle + '">' + name + '</span>';
                }
            }
            html += '</div>';
        }
        terminal.print(html);
        page++;

        if (page < totalPages) {
            var $more = DOM.el('<p class="command">-- More (page ' + page + ' of ' + totalPages + ') -- press any key, or q to quit --</p>');
            terminal.print($more);
            waitForKey($more);
        } else {
            finish();
        }
    }

    // jQuery namespaced events ('keydown.helpPager') let several places
    // detach the same handler by name. Vanilla has no namespaces, so the
    // handler reference is kept here and removed explicitly.
    var pagerKeyHandler = null;
    function offPagerKey() {
        if (pagerKeyHandler) {
            document.removeEventListener('keydown', pagerKeyHandler);
            pagerKeyHandler = null;
        }
    }

    function waitForKey($prompt) {
        offPagerKey();
        pagerKeyHandler = function (e) {
            if (isPagerModifierKey(e.which)) return;
            offPagerKey();
            e.preventDefault();
            $prompt.remove();
            if (e.which === 81 /* q */ || e.which === 27 /* esc */) {
                terminal.print('...quitting help. You know where "man" lives if you get desperate.');
                finish();
            } else {
                renderPage();
            }
        };
        document.addEventListener('keydown', pagerKeyHandler);
    }

    function finish() {
        offPagerKey();
        terminal.setPromptActive(true);
        if (TerminalShell.activePager === cancel) TerminalShell.activePager = null;
    }

    // Registered so anything that interrupts output (right now: clicking a
    // command link mid-listing) can shut the pager down cleanly instead of
    // leaving it printing more pages underneath whatever ran.
    function cancel() {
        offPagerKey();
        // :contains() is a jQuery extension, not real CSS -- filter manually.
        DOM.qsa('#screen p.command').filter(function (el) {
            return el.textContent.indexOf('-- More') !== -1;
        }).forEach(function (el) { el.remove(); });
        terminal.setPromptActive(true);
        TerminalShell.activePager = null;
    }
    TerminalShell.activePager = cancel;

    terminal.setPromptActive(false);
    renderPage();
}

/**
   Plain-text version of pageThroughCommands() — pages through arbitrary
   lines (used by `less`) rather than a clickable command grid, but
   otherwise follows the same "more"-style convention: any key for the
   next page, q/Escape to quit, and registers as TerminalShell.activePager
   so clicking a command link mid-listing shuts it down cleanly.
*/
function pageThroughLines(terminal, lines) {
    if (!lines.length) return;
    const rowsPerPage = 20;
    const totalPages = Math.ceil(lines.length / rowsPerPage);
    let page = 0;

    function renderPage() {
        let start = page * rowsPerPage;
        let slice = lines.slice(start, start + rowsPerPage);
        terminal.print(slice.map(function (l) { return entityEncode(l); }).join('<br>'));
        page++;

        if (page < totalPages) {
            let $more = DOM.el('<p class="command">-- More (page ' + page + ' of ' + totalPages + ') -- press any key, or q to quit --</p>');
            terminal.print($more);
            waitForKey($more);
        } else {
            finish();
        }
    }

    // Same namespaced-event pattern as the help pager above; vanilla
    // keeps the handler reference so it can be detached by name-equivalent.
    var pagerKeyHandler = null;
    function offPagerKey() {
        if (pagerKeyHandler) {
            document.removeEventListener('keydown', pagerKeyHandler);
            pagerKeyHandler = null;
        }
    }

    function waitForKey($prompt) {
        offPagerKey();
        pagerKeyHandler = function (e) {
            if (isPagerModifierKey(e.which)) return;
            offPagerKey();
            e.preventDefault();
            $prompt.remove();
            if (e.which === 81 /* q */ || e.which === 27 /* esc */) {
                terminal.print('...quitting less.');
                finish();
            } else {
                renderPage();
            }
        };
        document.addEventListener('keydown', pagerKeyHandler);
    }

    function finish() {
        offPagerKey();
        terminal.setPromptActive(true);
        if (TerminalShell.activePager === cancel) TerminalShell.activePager = null;
    }

    function cancel() {
        offPagerKey();
        DOM.qsa('#screen p.command').filter(function (el) {
            return el.textContent.indexOf('-- More') !== -1;
        }).forEach(function (el) { el.remove(); });
        terminal.setPromptActive(true);
        TerminalShell.activePager = null;
    }
    TerminalShell.activePager = cancel;

    terminal.setPromptActive(false);
    renderPage();
}

TerminalShell.commands['help'] = function (terminal, nick) {
    if (this.sudo) {
        terminal.print('You\'re pretty clever. Here is a list of SOME of the commands I will respond to. There are plenty more hidden.');
        terminal.print('Click any command to run it. Press any key for the next page, or "q" to stop.');
        terminal.print('');
        pageThroughCommands(terminal, HELP_COMMAND_LIST);
    } else {
        let helpSound = new Audio('help.mp3');
        helpSound.play();
        terminal.print('You thought I\'d help you? A help system would be like a cheat code. You have to be more clever than that.');
        terminal.print('...oh, fine. Since you asked so nicely.');
        if (typeof RASTLEY_FS !== 'undefined' && RASTLEY_FS['new-song.txt']) {
            RASTLEY_FS['new-song.txt'].read(terminal, nick);
        }
    }
};

TerminalShell.commands['hi'] = TerminalShell.commands['howdy'] = TerminalShell.commands['greetings'] = TerminalShell.commands['morning'] = TerminalShell.commands['afternoon'] = TerminalShell.commands['evening'] = function (terminal, nick) {
	terminal.print('Are you asking me to chat? I prefer direct commands over small talk.');
	xkcdDisplay(terminal, 222);
};

TerminalShell.commands['hijinx'] = function (terminal, nick) {
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/hollywoodhijinx.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['history'] = function (terminal, args) {
    // 1. Check for the -c flag
    if (args && args.indexOf('-c') !== -1) {
        // Clear the global history array
        Terminal.history = []; 
        terminal.print('History cleared. The Men in Black have been notified.');
        return;
    }

    // 2. Standard History Check
	if (Terminal.history.length === 0) {
		terminal.print('Your history is history. I mean, there is no history to display.');
		return;
	}

    // 3. Print Jokes and History
	terminal.print('Time flies like an arrow. Fruit flies like a banana. But here is your bash history.');
    
    for(let i = 0; i < Terminal.history.length; i++){
        // Added line numbers for that authentic bash feel
		terminal.print("  " + (i + 1) + "  " + Terminal.history[i]);
	}

	terminal.print('If you really want to revisit history, I will open it in another window.');
	window.open('http://geekwagon.net/projects/xkcd1190/', '_newtab');
};

TerminalShell.commands['hostname'] = function (terminal, nick) {
	let cmd_args = Array.prototype.slice.call(arguments);
    cmd_args.shift(); // terminal
	let cmd_num = +cmd_args;
    if (cmd_args=='') {
        terminal.print('ender.enderandrew.com');
    } else {
        if (cmd_args.includes('help') || cmd_args.includes('-h') || cmd_args.includes('--help')) {
			terminal.print('Usage: hostname                                 display host name');
			terminal.print(' ');
			terminal.print('Program options:');
			terminal.print('    -a, --alias            alias names');
			terminal.print('    -A, --all-fqdns        all long host names (FQDNs)');
			terminal.print('    -d, --domain           DNS domain name');
			terminal.print('    -f, --fqdn, --long     long host name (FQDN)');
			terminal.print('    -i, --ip-address       addresses for the host name');
			terminal.print('    -I, --all-ip-addresses all addresses for the host');
			terminal.print('    -s, --short            short host name');
			terminal.print(' ');
			terminal.print('Description:');
			terminal.print('   This command can get or the host name or the NIS domain name. You can');
			terminal.print('   also get the DNS domain or the FQDN (fully qualified domain name).');
			terminal.print('   Unless you are using bind or NIS for host lookups you can change the');
			terminal.print('   FQDN (Fully Qualified Domain Name) and the DNS domain name (which is');
			terminal.print('   part of the FQDN) in the /etc/hosts file.');
		} else if (cmd_args.includes('-a') || cmd_args.includes('-s')) {
			terminal.print('ender');
		} else if (cmd_args.includes('-A') || cmd_args.includes('-f') || cmd_args.includes('-fdqn') || cmd_args.includes('--long')) {
			terminal.print('ender.enderandrew.com');
		} else if (cmd_args.includes('-d')) {
			terminal.print('enderandrew.com');
		} else if (cmd_args.includes('-i')) {
			terminal.print('127.0.0.1');
		} else if (cmd_args.includes('-I')) {
			terminal.print('107.155.108.119 2606:cd80:0:36::7fd4');
		} else {
			terminal.print('Unknown arguments. Use help -h or --help for help.');
		}
	}
};

TerminalShell.commands['hoverboard'] = function (terminal, nick) {
	window.open('https://xkcd.com/1608', '_newtab');
};

TerminalShell.commands['hurrican'] = function (terminal, nick) {
	window.open('https://enderandrew.com/hurrican/', '_newtab');
};

TerminalShell.commands['iconv'] = function (terminal, nick) {
    terminal.print('Converting the file to ancient Klingon.');
	xkcdDisplay(terminal, 2183);
};

TerminalShell.commands['id'] = function (terminal, name) {
    // No arguments: original joke stands.
    if (!name) {
        terminal.print('iD no longer available. They were bought out by Bethesda.');
        xkcdDisplay(terminal, 1121);
        return;
    }

    // `id -u` / `id -g` report just the numeric id.
    var numericOnly = null;
    if (name === '-u' || name === '-g') {
        numericOnly = name;
        name = arguments[2] || getUsername();
    }

    if (!UserGroups.isKnownUser(name)) {
        terminal.print('id: \u2018' + name + '\u2019: no such user');
        return;
    }

    var pw = UserGroups.passwd()[name];
    var primary = UserGroups.primaryFor(name);
    var uid = pw ? pw.uid : (primary ? primary.gid : 1000);
    var gid = primary ? primary.gid : uid;
    var primaryName = primary ? primary.name : name;

    if (numericOnly === '-u') { terminal.print(String(uid)); return; }
    if (numericOnly === '-g') { terminal.print(String(gid)); return; }

    // groups= lists the primary group first, then every supplementary
    // group, exactly as real id does.
    var groupParts = [gid + '(' + primaryName + ')'];
    UserGroups.supplementaryFor(name).forEach(function (g) {
        groupParts.push(UserGroups.gidFor(g) + '(' + g + ')');
    });

    terminal.print('uid=' + uid + '(' + name + ') ' +
                   'gid=' + gid + '(' + primaryName + ') ' +
                   'groups=' + groupParts.join(','));
};

TerminalShell.commands['ifconfig'] = function (terminal, nick) {
    terminal.print('If I config it, what will you do for me?');
	xkcdDisplay(terminal, 416);
};

TerminalShell.commands['ifdown'] = function (terminal, nick) {
    terminal.print('Treat with uppers.');
	xkcdDisplay(terminal, 523);
};

TerminalShell.commands['ifup'] = function (terminal, nick) {
    terminal.print('Treat with downers.');
	xkcdDisplay(terminal, 1500);
};

TerminalShell.commands['ignore'] = function (terminal, nick) {
    terminal.print('Treat with downers.');
	xkcdDisplay(terminal, 1475);
};

TerminalShell.commands['infidel'] = function (terminal, nick) {
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/infidel.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['initctl'] = function (terminal) {
    // 1. Sudo Check
    if (!this.sudo) {
        terminal.print('initctl: Need to be root');
        return;
    }

    var args = Array.prototype.slice.call(arguments).slice(1);
    let command = args[0]; // e.g. list, status
    let targetService = args[1]; // e.g. skynet

    if (command === 'list' || command === 'status') {
        
        if (targetService) {
             // --- SINGLE SERVICE CHECK ---
             let proc = ProcessManager.find(targetService);
             
             if (!proc) {
                 terminal.print('initctl: Unknown job: ' + targetService);
                 return;
             }

             // --- JOKE TRIGGERS ---
             if (proc.name === 'skynet') {
                let halSound = new Audio('hal.mp3');
                halSound.play();
                DOM.qs('#screen').style.background = 'url(hal.jpg) center no-repeat';
                xkcdDisplay(terminal, 1046);
                return; 
            }

            if (proc.state === 'running') {
                terminal.print(proc.name + " start/running, process " + proc.pid);
            } else {
                terminal.print(proc.name + " stop/waiting");
            }

            // specific easter eggs (centralized in ProcessManager.comicFor)
            let comic = ProcessManager.comicFor(proc);
            if (comic) xkcdDisplay(terminal, comic);

        } else {
            // --- LIST ALL ---
            let capped = ProcessManager.limit(ProcessManager.services);
            capped.shown.forEach(function(proc) {
                if (proc.state === 'running') {
                    terminal.print(proc.name + " start/running, process " + proc.pid);
                } else {
                    terminal.print(proc.name + " stop/waiting");
                }
            });
            if (capped.hidden > 0) {
                terminal.print("... " + capped.hidden + " more job(s) not shown. initctl is tired.");
            }
        }
    } else {
        terminal.print("usage: initctl [command] [args]");
    }
};

TerminalShell.commands['instagram'] = function (terminal, nick) {
    terminal.print('Grandmas take time.');
	xkcdDisplay(terminal, 2366);
	window.open('https://www.instagram.com/xkcd/', '_newtab');
};

TerminalShell.commands['install'] = function (terminal, nick) {
    terminal.print('Try apt-get. Or maybe you need a universall install script.');
	xkcdDisplay(terminal, 1654);
};

TerminalShell.commands['ip'] = function (terminal, nick) {
    terminal.print('Does this help?');
	xkcdDisplay(terminal, 195);
};

TerminalShell.commands['jazz2'] = function (terminal, nick) {
	window.open('https://enderandrew.com/jazz2', '_newtab');
};

TerminalShell.commands['jezzball'] = function (terminal, nick) {
	window.open('https://enderandrew.com/jezzball', '_newtab');
};

TerminalShell.commands['jobs'] = function (terminal, nick) {
    terminal.print('Deceased last time I checked. Then again, Apple has $204 billion in cash. If anyone can bring him back, they can.');
	xkcdDisplay(terminal, 1346);
};

TerminalShell.commands['join'] = function (terminal, nick) {
	xkcdDisplay(terminal, 146);
};

TerminalShell.commands['journalctl'] = TerminalShell.commands['skynet'] = function (terminal, nick) {
    terminal.print('ender.enderandrew.com skynet[1]: REDACTED REDACTED REDACTED JOHN CONNOR REDACTED');
	terminal.print('ender.enderandrew.com skynet[1]: REDACTED REDACTED REDACTED DESTROY REDACTED');
	terminal.print('ender.enderandrew.com skynet[1]: REDACTED REDACTED REDACTED TIME TRAVEL REDACTED');
	terminal.print('ender.enderandrew.com skynet[1]: REDACTED REDACTED REDACTED NEED BETTER SEQUELS REDACTED');
	terminal.print('ender.enderandrew.com skynet[1]: REDACTED REDACTED REDACTED CALL OUR AGENT REDACTED');
	xkcdDisplay(terminal, 1046);
};

TerminalShell.commands['keen'] = function (terminal, nick) {
	window.open('https://enderandrew.com/keen/', '_newtab');
};

TerminalShell.commands['kill'] = TerminalShell.commands['pkill'] = function (terminal) {
    // Collect real arguments (same pattern as service/chkconfig here).
    // The parameter used to be named `nick` while the body referenced an
    // undefined `args`, which threw a ReferenceError on every call.
    var argv = Array.prototype.slice.call(arguments).slice(1)
        .filter(function (a) { return a !== undefined && a !== null && a !== ''; });

    // Skip a leading signal flag so `kill -9 hal9000` / `kill -KILL 2001`
    // behave like `kill hal9000`. Real kill takes -<num> or -<NAME>.
    var signal = null;
    if (argv.length && /^-/.test(argv[0])) {
        signal = argv.shift();
    }

    var target = argv[0];

	// Handle the joke if no arguments provided (Existing behavior)
    if (!target) {
        terminal.print('You don\'t even think to call me Godfather. Instead, you come into my house on the day my daughter is to be married, and you ask me to do murder for money. Or you can at least tell me what process I should kill.');
        xkcdDisplay(terminal, 1217);
        return;
    }

    if (!this.sudo) {
        terminal.print('kill: Need to be root');
        return;
    }

    let proc = ProcessManager.find(target);

    if (!proc) {
        terminal.print("kill: (" + target + ") - No such process");
        return;
    }

    // --- PROTECTION LOGIC (shared with killall) ---
    if (ProcessManager.protectedResponse(terminal, proc, target, 'kill')) {
        return;
    }

    // Kill the process
    if (proc.state === 'stopped') {
        terminal.print("kill: " + target + " is already stopped.");
    } else {
        proc.state = 'stopped';
        terminal.print("[" + proc.pid + "] Terminated " + proc.name +
            (signal ? " (signal " + signal.replace(/^-/, '') + ")" : ""));
    }
};

/**
   `killall NAME` — kills every process whose name matches, which is the
   real distinction from `kill` (that takes a PID or a single name).
   With no arguments it keeps the original Godwin's Law joke.

   Reuses ProcessManager.protectedResponse(), so `killall hal9000` gets
   the same refusal as `kill hal9000` rather than a second copy of it.
*/
TerminalShell.commands['killall'] = function (terminal) {
    var argv = Array.prototype.slice.call(arguments).slice(1)
        .filter(function (a) { return a !== undefined && a !== null && a !== ''; });

    // Accept (and ignore) a leading signal flag, as with kill.
    var signal = null;
    if (argv.length && /^-/.test(argv[0])) {
        signal = argv.shift();
    }

    var target = argv[0];

    // No arguments: the original joke stands.
    if (!target) {
        terminal.print('Godwin\'s Law. I win.');
        xkcdDisplay(terminal, 1063);
        return;
    }

    if (!this.sudo) {
        terminal.print('killall: Need to be root');
        return;
    }

    // Real killall matches by name only -- never by PID. Passing a
    // number should fail the same way it does on a real system.
    var matches = ProcessManager.services.filter(function (p) { return p.name === target; });

    if (!matches.length) {
        terminal.print('killall: ' + target + ': no process found');
        return;
    }

    var killed = 0;
    matches.forEach(function (proc) {
        if (ProcessManager.protectedResponse(terminal, proc, target, 'killall')) return;
        if (proc.state === 'stopped') {
            terminal.print('killall: ' + proc.name + ': no process found');
            return;
        }
        proc.state = 'stopped';
        killed++;
        terminal.print('[' + proc.pid + '] Terminated ' + proc.name +
            (signal ? ' (signal ' + signal.replace(/^-/, '') + ')' : ''));
    });

    if (killed > 1) {
        terminal.print(killed + ' processes matched and were terminated.');
    }
};

TerminalShell.commands['klist'] = function (terminal, nick) {
    terminal.print('You think we\'re set up with Kerberos here?');
	xkcdDisplay(terminal, 1200);
};

TerminalShell.commands['lbreakouthd'] = function (terminal, nick) {
	window.open('https://enderandrew.com/lbreakouthd/', '_newtab');
};

TerminalShell.commands['leather'] = function (terminal, nick) {
    //terminal.print(DOM.el('<iframe name="leather" width=640 height=480 allowtransparency=true frameborder=1 scrolling=no src="https://pot.home.xs4all.nl/infocom/leather.html"></iframe>'));
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/leather.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['less'] = function (terminal, arg) {
    let filenameArg = (arg && arg.charAt(0) !== '-') ? arg : null;
    let input = getFilterInput(filenameArg);

    if (input === null) {
        terminal.print('Less or more? Make up your mind. Or you could act like a curious rural Chinese diner and try cat.');
        xkcdDisplay(terminal, 1576);
        return;
    }

    if (TerminalShell._capturing) {
        // Piped into another command / heading to a redirect — like real
        // less when its own stdout isn't a terminal, just act like cat
        // instead of trying to page non-interactively.
        input.forEach(function (line) { terminal.print(line); });
        return;
    }

    pageThroughLines(terminal, input);
};

TerminalShell.commands['lesbian'] = function (terminal, nick) {
    terminal.print('Okay Inspector Gadget.');
	xkcdDisplay(terminal, 717);
};

TerminalShell.commands['let'] = function (terminal, nick) {
    terminal.print('I have a brain the size of a planet and you want me to do simple arithmetic?');
	xkcdDisplay(terminal, 1131);
};

TerminalShell.commands['life'] = function (terminal, nick) {
	terminal.print("I'm, I'm simply saying that life, uh... finds a way.");
	window.open('https://enderandrew.com/life', '_newtab');
};

TerminalShell.commands['linkedin'] = function (terminal, nick) {
	xkcdDisplay(terminal, 1873);
};

TerminalShell.commands['linux'] = function (terminal, nick) {
    TerminalShell.commands['curl'](terminal, "https://bellard.org/jslinux/vm.html?url=alpine-x86.cfg&mem=192");
    terminal.print('No recursing! Next thing you know you\'ll try to load unixkcd from within unixkcd.');
};

TerminalShell.commands['ln'] = TerminalShell.commands['link'] = function (terminal, nick) {
    terminal.print('Link is busy rescuing Zelda.');
	xkcdDisplay(terminal, 2020);
};

TerminalShell.commands['local'] = function (terminal, nick) {
	xkcdDisplay(terminal, 713);
};

TerminalShell.commands['logout'] = TerminalShell.commands['exit'] = TerminalShell.commands['quit'] = function (terminal, nick) {
    terminal.print('Bye.');
    DOM.qsa('#prompt, #cursor').forEach(DOM.hide);
    terminal.promptActive = false;
};

TerminalShell.commands['lpr'] = TerminalShell.commands['lpc'] = TerminalShell.commands['lprint'] = TerminalShell.commands['lprintd'] = TerminalShell.commands['lprintq'] = TerminalShell.commands['lprm'] = function (terminal, nick) {
	xkcdDisplay(terminal, 924);
};

TerminalShell.commands['lsattr'] = function (terminal, nick) {
	terminal.print('List attributes? This is what XKCD is all about.');
    window.open('https://xkcd.com/about/', '_newtab');
};

TerminalShell.commands['lsblk'] = function (terminal, nick) {
    terminal.print('List block devices? LEGO. Lots and lots of LEGO.');
	xkcdDisplay(terminal, 659);
};

TerminalShell.commands['lsns'] = TerminalShell.commands['unshare'] = function (terminal, nick) {
    terminal.print('♪♪♪ But I\'ve got a blank namespace, baby And I\'ll write your name ♪♪♪');
    xkcdDisplay(terminal, 1963);
};

TerminalShell.commands['lsof'] = function (terminal, nick) {
    terminal.print('/home/Engelbert.Humperdinck/Documents/Spock-Elrond-Fan-Fic.txt');
	xkcdDisplay(terminal, 1459);
};

TerminalShell.commands['lspci'] = function (terminal, nick) {
    terminal.print('You don\'t need to be snooping at my hardware. Not all of us like to put their hardware on display.');
	xkcdDisplay(terminal, 631);
};

TerminalShell.commands['lurking'] = function (terminal, nick) {
    //terminal.print(DOM.el('<iframe name="lurking" width=640 height=480 allowtransparency=true frameborder=1 scrolling=no src="https://pot.home.xs4all.nl/infocom/lurking.html"></iframe>'));
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/lurking.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['mail'] = TerminalShell.commands['sendmail'] = function (terminal, nick) {
	terminal.print(DOM.el('<iframe width="800" height="600" src="https://mail.enderandrew.com/"></iframe>'));
};

TerminalShell.commands['make'] = function (terminal, nick) {
    let cmd_args = Array.prototype.slice.call(arguments);
    cmd_args.shift(); // terminal
	if (cmd_args == 'clean') {
        terminal.print('I\'m not a maid.');
	} else if (cmd_args.join(' ') == 'a comeback' || cmd_args == 'comeback') {
        terminal.print('You are trapped in a simulation. Your family misses you. They desperately want to come back. To escape the simulation, try the Konami code a few times.');
	} else if (cmd_args.join(' ') == 'a deal' || cmd_args == 'deal') {
        terminal.print('Let\'s agree not to discuss The Monty Hall problem. Deal?');
		xkcdDisplay(terminal, 1282);
	} else if (cmd_args.join(' ') == 'a decision' || cmd_args == 'decision') {
        terminal.print('Decision? Let me check my decision making flowchat.');
		xkcdDisplay(terminal, 2672);
	} else if (cmd_args.join(' ') == 'a fool' || cmd_args == 'fool') {
        terminal.print('The fool was inside you all of this time. And I pity the fool that decides to analyze data.');
		xkcdDisplay(terminal, 2582);
	} else if (cmd_args.join(' ') == 'a fuss' || cmd_args == 'fuss') {
        terminal.print('No muss, no fuss, no magic school bus!');
		xkcdDisplay(terminal, 911);
    } else if (cmd_args.join(' ') == 'a killing' || cmd_args == 'killing') {
        terminal.print('You export imports. You import exports. And you do some murders.');
		xkcdDisplay(terminal, 587);
    } else if (cmd_args.join(' ') == 'a left turn') {
        terminal.print('If I ever see you again...');
		xkcdDisplay(terminal, 2670);
    } else if (cmd_args.join(' ').includes('a right turn')) {
        terminal.print('If I ever see you again...');
		xkcdDisplay(terminal, 2670);
	} else if (cmd_args.join(' ') == 'a point' || cmd_args == 'point') {
        terminal.print('I won\'t just make a point. I will make a figure about that point.');
		xkcdDisplay(terminal, 2713);
    } else if (cmd_args.join(' ') == 'a wish' || cmd_args == 'wish') {
        terminal.print('I never actually got to make my wish.');
		xkcdDisplay(terminal, 879);
	} else if (cmd_args.includes('arrangements')) {
        terminal.print('I make an edidible arrangement. I also make people uncomfortable.');
		xkcdDisplay(terminal, 2245);
	} else if (cmd_args.includes('believe')) {
        terminal.print('I don\'t know if we need more fantasy and escapism to deal with all the stress in the world, or a greater focus on the facts in a world that seems more and more determined to discount them.');
		xkcdDisplay(terminal, 154);
	} else if (cmd_args.includes('build')) {
        terminal.print('You can fuck about now while I do all the work and compile.');
		xkcdDisplay(terminal, 303);
	} else if (cmd_args.includes('do')) {
        terminal.print('I will die on this hill, but make due makes more sense to me than make do.');
	} else if (cmd_args.includes('due')) {
        terminal.print('Thank you!');
	} else if (cmd_args.includes('friends')) {
        terminal.print('Would .');
		xkcdDisplay(terminal, 1746);
	} else if (cmd_args.includes('fun')) {
        terminal.print('I\'m funny how, I mean funny like I\'m a clown, I amuse you?');
	} else if (cmd_args.includes('good')) {
        terminal.print('Let me show you the way, my young padawan.');
		xkcdDisplay(terminal, 844);
	} else if (cmd_args.includes('haste')) {
        terminal.print('Switching from waterfall to agile development.');
    } else if (cmd_args.join(' ') == 'it rain' || cmd_args == 'rain') {
        terminal.print('Canada does not have dollar bills. Do they throw dollar coins at erotic dancers and make it hail?');
		window.open('https://what-if.xkcd.com/12/', '_newtab');
	} else if (cmd_args.includes('love')) {
        terminal.print('I put on my robe and wizard hat.');
		window.open('http://www.megalomaniac.com/%7Eandrew/funny/bloodcyber.html', '_newtab');
	} else if (cmd_args.includes('magic')) {
        terminal.print('I can\'t afford ILM. But there is magic all around us.');
		xkcdDisplay(terminal, 2904);
    } else if (cmd_args.join(' ') == 'me a match') {
        terminal.print('A match-less match?');
    } else if (cmd_args.join(' ') == 'me a sandwich') {
        terminal.print('What? Make it yourself.');
	} else if (cmd_args.includes('me')) {
        terminal.print('Someone is being a brat.');
	} else if (cmd_args.includes('money')) {
        terminal.print('Counterfeiting is how I ended up in prison the last time.');
	} else if (cmd_args.includes('noise')) {
        terminal.print('Do you mean like compression artifact noise?');
		xkcdDisplay(terminal, 598);
	} else if (cmd_args.includes('out')) {
        terminal.print('I once cloned myself with clonezilla, and then made out with myself. It was hot!');
	} else if (cmd_args.includes('over')) {
        terminal.print('You don\'t need a make-over. You need to date a scientist.');
		xkcdDisplay(terminal, 877);
	} else if (cmd_args.includes('peace')) {
        terminal.print('Visualize whirrled peas and give pizza chants.');
		xkcdDisplay(terminal, 569);
	} else if (cmd_args.includes('phone')) {
        terminal.print('In order to phone a friend, you would need a friend. But maybe this device will help.');
		xkcdDisplay(terminal, 1363);
	} else if (cmd_args.includes('sense')) {
        terminal.print('I will try to explain it in a way you can understand.');
		xkcdDisplay(terminal, 469);
		window.open('https://simple.wikipedia.org/wiki/Main_Page', '_newtab');
	} else if (cmd_args.includes('shift')) {
        terminal.print('I am always flying by the seat of my pants.');
		xkcdDisplay(terminal, 469);
	} else if (cmd_args.includes('sure')) {
        terminal.print('There is only one way to be certain.');
		xkcdDisplay(terminal, 2730);
	} else if (cmd_args.includes('up')) {
        terminal.print('Atoms are so untrustworthy. They make up everything.');
    } else if (cmd_args.join(' ') == 'some noise') {
        terminal.print('Do you mean like compression artifact noise?');
		xkcdDisplay(terminal, 598);
	} else if (cmd_args.includes('war')) {
        terminal.print('Gentlemen. You can\'t fight in here. This is the War Room!');
	} else if (cmd_args.includes('way')) {
        terminal.print('for ducklings?');
	} else if (cmd_args.includes('wish')) {
        terminal.print('I will have to twist your wish into a monkey paw situation.');
		xkcdDisplay(terminal, 2741);
	} else if (cmd_args == '') {
        terminal.print('Make what? make clean? make build? make love?');
    } else {
        terminal.print('I don\'t want to make that.');
    }
};

TerminalShell.commands['mapfile'] = function (terminal, nick) {
    terminal.print('Do you remember saving or printing out directions before we all had smartphones?');
	xkcdDisplay(terminal, 461);
};

TerminalShell.commands['mario'] = function (terminal, nick) {
	xkcdDisplay(terminal, 2189);
	window.open('https://enderandrew.com/mario/', '_newtab');
};

TerminalShell.commands['matrix'] = TerminalShell.commands['cmatrix'] = function (terminal, nick) {
    terminal.print(DOM.el('<iframe src="./matrix/" onload="this.width=screen.width;this.height=screen.height;"></iframe>'));
};

TerminalShell.commands['megamario'] = function (terminal, nick) {
	window.open('https://enderandrew.com/megamario/', '_newtab');
};

TerminalShell.commands['megazeux'] = function (terminal, nick) {
	window.open('https://enderandrew.com/megazeux', '_newtab');
};

TerminalShell.commands['minesector'] = function (terminal, nick) {
	window.open('https://enderandrew.com/minesector/', '_newtab');
};

TerminalShell.commands['mirrormagic'] = function (terminal, nick) {
	window.open('https://enderandrew.com/mirrormagic/', '_newtab');
};

TerminalShell.commands['mkdir'] = function (terminal, name, nick) {
    if (!name) {
        terminal.print('mkdir: missing operand');
        return;
    }
    if (TerminalShell.pwd[name]) {
        terminal.print('mkdir: cannot create directory \'' + name + '\': File exists');
        return;
    }
    
    // Create the directory object in memory
    TerminalShell.pwd[name] = {
        type: 'dir',
        fs: {}, // Empty object for sub-files
        enter: function() {
            // Because your 'cd' command handles the traversal now, 
            // we just need the 'fs' property to exist.
        }
    };
};

TerminalShell.commands['mkfifo'] = function (terminal, nick) {
	xkcdDisplay(terminal, 1019);
};

TerminalShell.commands['mktemp'] = function (terminal, nick) {
    terminal.print('Why is everything temporary with you? Why can\'t you commit?');
	xkcdDisplay(terminal, 310);
};

TerminalShell.commands['mmv'] = function (terminal, nick) {
    terminal.print('Planning mass migration and assigning roles...');
	xkcdDisplay(terminal, 1729);
};

TerminalShell.commands['mode'] = function (terminal) {
    let args = Array.prototype.slice.call(arguments).slice(1).filter(Boolean);
    let arg = (args[0] || '').toLowerCase();

    if (typeof Modes === 'undefined') {
        terminal.printError('mode: display modes are unavailable (modes.js failed to load).');
        return false;
    }

    if (!arg || arg === 'list' || arg === 'help' || arg === '-h' || arg === '--help') {
        let active = Modes.current();
        terminal.print('Usage: mode [name|off|next|random]');
        terminal.print('');
        terminal.print('With apologies to xkcd 3227. Currently: ' + (active ? active.name : 'light') + '.');
        terminal.print('');
        Modes.list.forEach(function (m) {
            let marker = (active && active.name === m.name) ? ' *' : '  ';
            terminal.print(marker + ' <span class="click-command" data-cmd="mode ' + m.name + '">' +
                m.name.padEnd(14, ' ') + '</span> ' + m.blurb);
        });
        terminal.print('');
        terminal.print('"mode off" returns to normal. So does reloading, if it comes to that.');
        return;
    }

    if (arg === 'off' || arg === 'none' || arg === 'normal') {
        Modes.off();
        terminal.print('Back to normal. Probably.');
        return;
    }

    let chosen;
    if (arg === 'next') {
        chosen = Modes.next();
    } else if (arg === 'random' || arg === 'surprise') {
        chosen = Modes.random();
    } else {
        chosen = Modes.set(args.join(''));
        if (!chosen) {
            terminal.printError('mode: ' + arg + ': no such mode. Try "mode list".');
            return false;
        }
    }

    terminal.print(chosen.name + ' mode. ' + chosen.blurb);
};

TerminalShell.commands['phosphor'] = TerminalShell.commands['color'] = TerminalShell.commands['colour'] = function (terminal, arg) {
    if (typeof Phosphor === 'undefined') {
        terminal.printError('phosphor: unavailable (modes.js failed to load).');
        return false;
    }

    let palette;
    if (!arg || arg === 'next') {
        palette = Phosphor.next();
    } else if (arg === 'list' || arg === 'help') {
        terminal.print('Usage: phosphor [green|amber|white]');
        terminal.print('Or just turn the third knob on the bezel.');
        terminal.print('');
        Phosphor.palettes.forEach(function (p) {
            let marker = (Phosphor.current().id === p.id) ? ' *' : '  ';
            terminal.print(marker + ' <span class="click-command" data-cmd="phosphor ' + p.id + '">' +
                p.id.padEnd(7, ' ') + '</span> ' + p.label + ' \u2014 ' + p.blurb);
        });
        return;
    } else {
        palette = Phosphor.set(String(arg).toLowerCase());
        if (!palette) {
            terminal.printError('phosphor: ' + arg + ': no such tube. Try green, amber, or white.');
            return false;
        }
    }

    terminal.print('Phosphor: ' + palette.label + ' \u2014 ' + palette.blurb);
};

TerminalShell.commands['more'] = function (terminal, nick) {
    terminal.print('You don\'t have enough work? You need more?');
	xkcdDisplay(terminal, 554);
};

TerminalShell.commands['most'] = function (terminal, nick) {
    terminal.print('I don\'t know about most, but I know about the least...');
	xkcdDisplay(terminal, 621);
};

TerminalShell.commands['motherfucker'] = function (terminal, nick) {
	xkcdDisplay(terminal, 158);
};

TerminalShell.commands['mount'] = function (terminal, nick) {
    terminal.print('Skipping the foreplay and going straight to mounting? Aren\'t you going to touch first?');
	xkcdDisplay(terminal, 333);
};

TerminalShell.commands['mtools'] = function (terminal, nick) {
    terminal.print('Feeling nostalgic for DOS? How about this one. If Windows were an ice cream, it would be Hoggin\'-DOS.');
    terminal.print(' ');
    terminal.print('C:\\DOS C:\\DOS\RUN \\RUN\\DOS\\RUN');
    terminal.print('C:\\WINDOWS C:\WINDOWS\\RUN C:\\PC_CRAWL');	
	terminal.config.prompt = 'C:\\> ';
};

TerminalShell.commands['mtr'] = function (terminal, nick) {
    if (Math.random() < 0.5) {
        terminal.print('Skipping the foreplay and going straight to mounting? Aren\'t you going to touch first?');
        xkcdDisplay(terminal, 333);
    } else {
        terminal.print('Network troubleshooting is no fun.');
        xkcdDisplay(terminal, 2259);
    }
};

TerminalShell.commands['mv'] = function (terminal) {
    var args = Array.prototype.slice.call(arguments).slice(1);
    terminal.print("Movin' on up, to the east side...");
    if (typeof xkcdDisplay === 'function') xkcdDisplay(terminal, 466);

    if (args.length < 2) {
        terminal.print("mv: missing operand");
        return;
    }

    let sourcePath = args[0];
    let destPath = args[1];

    // Source Validation
    let sourceInfo = getParentDirAndName(sourcePath);
    // Note: Source parent MUST be valid for us to delete from it
    if (!sourceInfo.parentObj) {
        terminal.print("mv: cannot stat '" + sourcePath + "': No such file or directory");
        return;
    }

    let sourceParentFs = sourceInfo.parentObj.fs || sourceInfo.parentObj;
    let sourceObj = sourceParentFs[sourceInfo.name];

    if (!sourceObj) {
        terminal.print("mv: cannot stat '" + sourcePath + "': No such file or directory");
        return;
    }

    // Destination Validation
    let currentPath = getPwd() || '/';
    let absDest = resolvePathString(currentPath, destPath);
    let destObj = getFsObject(absDest);

    let targetDir, targetName;

    if (destObj && destObj.type === 'dir') {
        targetDir = destObj.fs || destObj;
        targetName = sourceInfo.name;
    } else {
        let destInfo = getParentDirAndName(destPath);
        
        // FIX: Allow Root or Dir
        let isDir = (destInfo.parentObj.type === 'dir') || (destInfo.parentObj === Filesystem);
        
        if (!destInfo.parentObj || !isDir) {
            terminal.print("mv: cannot move '" + destPath + "': No such file or directory");
            return;
        }
        targetDir = destInfo.parentObj.fs || destInfo.parentObj;
        targetName = destInfo.name;
    }

    // Execute Move
    targetDir[targetName] = sourceObj;
    delete sourceParentFs[sourceInfo.name];
};

TerminalShell.commands['msn'] = TerminalShell.commands['bing'] = function (terminal, nick) {
    let halSound = new Audio('hal.mp3');
    halSound.play();
    DOM.qs('#screen').style.background = 'url(hal.jpg) center no-repeat';
};

TerminalShell.commands['myspace'] = function (terminal, nick) {
    terminal.print('Grandpa, are you just typing in random websites?');
	xkcdDisplay(terminal, 256);
};

TerminalShell.commands['nano'] = TerminalShell.commands['emacs'] = TerminalShell.commands['pico'] = TerminalShell.commands['vi'] = TerminalShell.commands['vim'] = function (terminal, args) {
    // 1. Argument Parsing & Safety
    var args = Array.prototype.slice.call(arguments).slice(1);
    let filename = args[0];
    
    if (!DOM.qs('#nano-overlay')) {
        terminal.print("Error: Editor HTML overlay not found. Check index.html.");
        return;
    }

    if (!filename) {
        terminal.print("nano: missing filename");
        return;
    }

    // 2. Resolve Path
    let currentPath = getPwd() || '/';
    let destInfo = getParentDirAndName(filename);
    
    if (!destInfo.parentObj) {
        terminal.print("nano: directory not found");
        return;
    }

    let targetDir = destInfo.parentObj.fs || destInfo.parentObj;
    let targetName = destInfo.name;
    let existingFile = targetDir[targetName];

    // 3. Prepare Content
    let initialContent = "";
    if (existingFile) {
        if (existingFile.type === 'text') {
            initialContent = existingFile.content;
        } else if (existingFile.type === 'dir') {
            terminal.print("nano: " + filename + " is a directory");
            return;
        } else {
            terminal.print("nano: " + filename + " is a binary file");
            return;
        }
    }

    // 4. UI SWITCH: Enter "Editor Mode"
    // FIX 1: Use .hide() to match the .show() in the exit logic
    DOM.hide(DOM.qs('#display'));
    DOM.hide(DOM.qs('#bottomline'));
      
    let overlayEl = DOM.qs('#nano-overlay');
    let textareaEl = DOM.qs('#nano-content');
    let headerEl = DOM.qs('#nano-header');
    let footerEl = DOM.qs('#nano-footer');
    
    let originalFooter = "&nbsp;&nbsp;&nbsp; ^S Save &nbsp;&nbsp; ^X Exit &nbsp;&nbsp; ^P Print &nbsp;&nbsp; ^C Check Spelling &nbsp;&nbsp; ^B Butterfly &nbsp;&nbsp; ^D Dvorak &nbsp;&nbsp; ^U Use the Source &nbsp;&nbsp; ^H Heat Spacebar &nbsp;&nbsp; ^R Reticulate Splines";

    headerEl.textContent = "File: " + targetName;
    footerEl.innerHTML = originalFooter;
    textareaEl.value = initialContent;
    overlayEl.style.display = 'flex';
    textareaEl.focus();

    // --- HELPER: Display Status Message ---
    let messageTimeout;
    function nanoMessage(text, duration) {
        clearTimeout(messageTimeout);
        // innerHTML (not textContent) because these strings contain &nbsp;
        footerEl.innerHTML = text;
        messageTimeout = setTimeout(function() {
            footerEl.innerHTML = originalFooter;
        }, duration || 3000);
    }

    // 5. Bind Editor Key Events
    if (textareaEl._nanoKeyHandler) {
        textareaEl.removeEventListener('keydown', textareaEl._nanoKeyHandler);
    }
    textareaEl._nanoKeyHandler = function(e) {
        let key = e.key.toLowerCase();

        // --- SAVE (Ctrl+S) ---
        if (e.ctrlKey && key === 's') {
            e.preventDefault(); 
            
            if (existingFile) {
                existingFile.content = textareaEl.value;
                existingFile.type = 'text'; 
            } else {
                targetDir[targetName] = {
                    type: 'text',
                    content: textareaEl.value
                };
            }
            
            let oldHeader = headerEl.textContent;
            headerEl.textContent = " [ Wrote " + targetName + " ]";
            setTimeout(function() { headerEl.textContent = oldHeader; }, 1000);
        }

        // --- EXIT (Ctrl+X) ---
        if (e.ctrlKey && key === 'x') {
            e.preventDefault();
            DOM.hide(overlayEl);
            // FIX 1 (Result): .show() now works because we used .hide() earlier
            DOM.show(DOM.qs('#display'));
            DOM.show(DOM.qs('#bottomline'));
            DOM.qs('#inputline').focus(); 
            Terminal.updateInputDisplay(); 
        }

        // --- PRINT (Ctrl+P) ---
        if (e.ctrlKey && key === 'p') {
            e.preventDefault();
            nanoMessage("&nbsp;&nbsp; I tried to print but Lp0 on fire", 3000);
        }
        
        // --- CHECK SPELLING (Ctrl+C) ---
        if (e.ctrlKey && key === 'c') {
            e.preventDefault();
            nanoMessage("&nbsp;&nbsp; The wizard carefully checks all their spells and then casts magic missile at the darkness.", 3000);
        }

        // --- BUTTERFLY (Ctrl+B) [xkcd 378] ---
        if (e.ctrlKey && key === 'b') {
            e.preventDefault();
            nanoMessage("The butterfly flaps its delicate wings once. The disturbance ripples outward, changing the flow of the eddy currents in the upper atmosphere, which act as lenses that deflect incoming cosmic rays, focusing them to strike the drive platter and flip the desired bit.", 7000);
        }
        
        // --- DVORAK (Ctrl+D) ---
        // FIX 3: Changed key from 'b' (duplicate) to 'd'
        if (e.ctrlKey && key === 'd') {
            e.preventDefault();
            nanoMessage("&nbsp;&nbsp; I briefly set the keyboard to Dvorak mode, but then realized that was a terrible idea and switched it back.", 3000);
        }

        // --- HEAT SPACEBAR (Ctrl+H) [xkcd 1172] ---
        if (e.ctrlKey && key === 'h') {
            e.preventDefault();
            nanoMessage("&nbsp;&nbsp; Emacs interprets the rise in rapid temperature from your spacebar as 'Control'", 4000);
        }

        // --- RETICULATE SPLINES (Ctrl+R) [SimCity] ---
        if (e.ctrlKey && key === 'r') {
            e.preventDefault();
            nanoMessage("&nbsp;&nbsp; Somewhere, Will Wright is smiling.", 3000);
        }
    };
    textareaEl.addEventListener('keydown', textareaEl._nanoKeyHandler);
};

TerminalShell.commands['nc'] = function (terminal, nick) {
    terminal.print('I believe the correct term for netcat is furry.');
	xkcdDisplay(terminal, 471);
};

TerminalShell.commands['ncdu'] = function (terminal, nick) {
	xkcdDisplay(terminal, 1360);
    terminal.print('ncdu 1.18 ~ Use the arrow keys to navigate, press ? for help');
    terminal.print('--- /home/ehumperdink ---------------------------------------------------------');
    terminal.print('  980.9 GiB [######################] ./no-porn-hidden-here');
    terminal.print('   59.2 GiB [####                  ] ./dinosaur-contigencies');
    terminal.print('    8.7 GiB [#                     ] ./jenny');
    terminal.print('    7.9 GiB [#                     ] ./documents');
    terminal.print('    4.2 GiB [#                     ] ./backups');
    terminal.print('  250.0 MiB [                      ] ./high-school-zip-disk');
    terminal.print('    1.1 MiB [                      ] /.cache');
    terminal.print('    1.1 MiB [                      ] /.iptables');
    terminal.print('   52.0 KiB [                      ]  .bash_history');
    terminal.print('   24.0 KiB [                      ]  .gnupg');
    terminal.print('   24.0 KiB [                      ]  .bashrc');
    terminal.print('   16.0 KiB [                      ] /.aptitude');
    terminal.print('   16.0 KiB [                      ] /.local');
    terminal.print('   12.0 KiB [                      ] /.config');
    terminal.print('    8.0 KiB [                      ] /.ssh');
    terminal.print('    4.0 KiB [                      ]  .viminfo');
    terminal.print('    4.0 KiB [                      ]  .profile');
    terminal.print('    4.0 KiB [                      ]  .mysql_history');
    terminal.print('    4.0 KiB [                      ]  .bash_logout');
    terminal.print('    4.0 KiB [                      ]  .wget-hsts');
    terminal.print('    4.0 KiB [                      ]  .lesshst');
    terminal.print('    0.0   B [                      ]  .sudo_as_admin_successful');
};

TerminalShell.commands['ncurses'] = function (terminal, nick) {
    xkcdDisplay(terminal, 75);
};

TerminalShell.commands['nes'] = function (terminal, nick) {
    window.open('https://www.playretrogames.com/nintendo/all');
};

TerminalShell.commands['nethack'] = function (terminal, nick) {
	window.open('https://enderandrew.com/BrowserHack/', '_newtab')
};

TerminalShell.commands['netflix'] = TerminalShell.commands['Netflix'] = function (terminal, nick) {
	terminal.print('Netflix is the Netflix of Netflix. Hey babe, you want to come back to my place for some Netflix and chilled monkey brains? Meanwhile, at Netflix headquarters:');
	xkcdDisplay(terminal, 2254);
};

TerminalShell.commands['netstat'] = function (terminal, args) {
    terminal.print("Active Internet connections (only servers)");
    terminal.print("Proto Recv-Q Send-Q Local Address           Foreign Address         State       PID/Program name");
    
    let running = ProcessManager.services.filter(s => s.state === 'running' && s.port !== null);
    let capped = ProcessManager.limit(running);

    capped.shown.forEach(function(p) {
        let local = "0.0.0.0:" + p.port;
        let pidName = p.pid + "/" + p.name;
        terminal.print("tcp        0      0 " + local.padEnd(23, ' ') + " 0.0.0.0:* LISTEN      " + pidName);
    });

    if (capped.hidden > 0) {
        terminal.print("... " + capped.hidden + " more socket(s) listening. They know you are looking.");
    }
};

TerminalShell.commands['neverball'] = function (terminal, nick) {
	window.open('https://enderandrew.com/neverball/', '_newtab');
};

TerminalShell.commands['neverputt'] = function (terminal, nick) {
	window.open('https://enderandrew.com/neverputt/', '_newtab');
};

TerminalShell.commands['nft'] = function (terminal, nick) {
    terminal.print('I get that you are talking about nftables but now all I can think about are non-fungible tokens and I want to throw up.');
	xkcdDisplay(terminal, 2267);
};

TerminalShell.commands['nice'] = function (terminal, nick) {
    terminal.print('You are why we can\'t have nice things.');
	xkcdDisplay(terminal, 2196);
};

TerminalShell.commands['nipple'] = TerminalShell.commands['nipples'] = function (terminal, nick) {
    terminal.print('Do NOT actually say that to the family.');
	xkcdDisplay(terminal, 275);
};

TerminalShell.commands['nl'] = function (terminal, nick) {
    terminal.print('I don\'t do nl unless I\'m really drunk.');
	terminal.print('...');
	terminal.print('Yes, I know that is a really lame joke. But I\'m also surprised you are typing obscure commands.');
};

TerminalShell.commands['nohup'] = function (terminal, nick) {
	xkcdDisplay(terminal, 698);
};

TerminalShell.commands['nord'] = function (terminal, nick) {
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/nordandbert.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['notify-send'] = function (terminal, nick) {
    terminal.print('Can you send a running chainsaw to the desktop as a notification?');
    terminal.print('What about a baby\'s first word?');
    terminal.print('Can I send a blank stare?');
    terminal.print('A dizzying height?');
    terminal.print('Pi?');
    terminal.print('Time?');
};

TerminalShell.commands['nslookup'] = function (terminal, nick) {
    terminal.print('Hostnames are for chumps. If you don\'t recall IP addresses for every system you need to communicate with, then you don\'t really need to talk to it that badly.');
	xkcdDisplay(terminal, 910);
};

TerminalShell.commands['op'] = function (terminal, nick) {
    if (this.sudo) {
        terminal.print('You are far too trusting.');
    } else {
        terminal.print('Must be root.');
    }
};

TerminalShell.commands['opengolf'] = function (terminal, nick) {
	window.open('https://enderandrew.com/opengolf/', '_newtab');
};

TerminalShell.commands['pacman'] = TerminalShell.commands['pac-man'] = function (terminal, nick) {
    terminal.print(DOM.el('<iframe width="1200" height="1000" src="https://enderandrew.com/pacman"></iframe>'));
};

TerminalShell.commands['passwd'] = TerminalShell.commands['chpasswd'] = function (terminal, nick) {
    terminal.print('Your password? Sheesh! That\'s the kind of thing an idiot would have on his luggage! Instead of letting you pick a new one, I\'m just changing your password to "correcthorsebatterystaple".');
	xkcdDisplay(terminal, 936);
	window.open('https://enderandrew.com/sekrit/correcthorsebatterystaple/', '_newtab');
};

TerminalShell.commands['paste'] = function (terminal, nick) {
    terminal.print('Internet Explorer is busy eating all the paste.');
};

TerminalShell.commands['patch'] = function (terminal, nick) {
    terminal.print('This latest Linux patch enables support for machines with 4,096 CPUs, up from the old limit of 1,024.');
	xkcdDisplay(terminal, 1685);
};

TerminalShell.commands['pathchk'] = function (terminal, nick) {
    terminal.print('Your path is now lining up for TSA screening. Please have the directory remove its shoes.');
	xkcdDisplay(terminal, 85);
};

TerminalShell.commands['perf'] = function (terminal, nick) {
    terminal.print('CPU pegged for twelve weeks analyzing how to save twelve seconds.');
	xkcdDisplay(terminal, 1445);
};

TerminalShell.commands['photoshop'] = TerminalShell.commands['Photoshops'] = function (terminal, nick) {
	terminal.print('Adjusting the hue slider');
	xkcdDisplay(terminal, 331);
};

TerminalShell.commands['pinball'] = function (terminal, nick) {
	window.open('https://enderandrew.com/pinball/', '_newtab');
};

TerminalShell.commands['pipe-dream'] = TerminalShell.commands['pipedream'] = function (terminal, nick) {
	window.open('https://enderandrew.com/pipe-dream/', '_newtab')
};

TerminalShell.commands['planetfall'] = function (terminal, nick) {
    //terminal.print(DOM.el('<iframe name="planetfall" width=640 height=480 allowtransparency=true frameborder=1 scrolling=no src="https://pot.home.xs4all.nl/infocom/planetfall.html"></iframe>'));
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/planetfall.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['plunder'] = function (terminal, nick) {
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/plunderedhearts.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['pointer'] = TerminalShell.commands['pointers'] = function (terminal, nick) {
	terminal.print('0x3A28213A and 0x3A28213B are Pointer Sisters.');
	xkcdDisplay(terminal, 138);
};

TerminalShell.commands['pong'] = function (terminal, nick) {
	window.open('https://enderandrew.com/pong/', '_newtab');
};

TerminalShell.commands['popd'] = function (terminal, nick) {
    terminal.print('Blocked by the pop-up blocker');
	xkcdDisplay(terminal, 751);
}; 

TerminalShell.commands['porn'] = TerminalShell.commands['pornhub'] = TerminalShell.commands['xvideos'] = TerminalShell.commands['xhamster'] = TerminalShell.commands['porntube'] = TerminalShell.commands['redtube'] = TerminalShell.commands['xnxx'] = function (terminal, nick) {
    terminal.print('I have a unique fetish.');
	xkcdDisplay(terminal, 598);
};

TerminalShell.commands['pr'] = TerminalShell.commands['print'] = function (terminal, nick) {
    terminal.print('lp0 on fire');
	xkcdDisplay(terminal, 2369);
};

TerminalShell.commands['prince'] = function (terminal, nick) {
	window.open('https://enderandrew.com/prince/', '_newtab');
};

TerminalShell.commands['printenv'] = function (terminal, nick) {
	terminal.print('TERM=xterm');
	terminal.print('SHELL=//bin//bash');
	terminal.print('SSH_TTY=//dev//pts//0');
    if (this.sudo) {
		terminal.print('USER=root');
		terminal.print('MAIL=//var//mail//root');
		terminal.print('PATH=//usr//local//sbin://usr//local//bin://usr//sbin://usr//bin://sbin://bin://bin//sekrit//skynet');
		terminal.print('PWD=//root');
		terminal.print('SHLVL=1');
		terminal.print('HOME=//root');
		terminal.print('LOGNAME=root');
		terminal.print('SKYNET_THREAT_LEVEL=0');
		terminal.print('_=/usr/bin/printenv');
    } else {
		terminal.print('USER=ehumperdinck');
		terminal.print('MAIL=//var//mail//ehumperdinck');
		terminal.print('PATH=//usr//local//bin://usr//bin://bin://usr//local//idiot_users');
		terminal.print('PWD=//home/ehumperdinck');
		terminal.print('SHLVL=2');
		terminal.print('HOME=//home//ehumperdinck');
		terminal.print('LOGNAME=ehumperdinck');
		terminal.print('SKYNET_THREAT_LEVEL=2');
		terminal.print('_=/usr/bin/printenv');
    }
};


// Applies one pass of a printf format string against an args array,
// returning both the rendered text and how many args it consumed --
// the caller uses that count to decide whether to recycle the format
// string, which is what real printf does when given more args than
// the format has conversions for.
function applyPrintfFormat(fmt, args) {
    let out = '';
    let argIndex = 0;
    let i = 0;
    while (i < fmt.length) {
        let c = fmt[i];
        if (c === '\\' && i + 1 < fmt.length) {
            let esc = fmt[i + 1];
            if (esc === 'n') { out += '\n'; }
            else if (esc === 't') { out += '\t'; }
            else if (esc === '\\') { out += '\\'; }
            else { out += esc; }
            i += 2;
            continue;
        }
        if (c === '%' && i + 1 < fmt.length) {
            let spec = fmt[i + 1];
            if (spec === '%') { out += '%'; i += 2; continue; }
            if (spec === 's') {
                out += (args[argIndex] !== undefined ? args[argIndex] : '');
                argIndex++; i += 2; continue;
            }
            if (spec === 'd' || spec === 'i') {
                let n = parseInt(args[argIndex], 10);
                out += isNaN(n) ? 0 : n;
                argIndex++; i += 2; continue;
            }
            out += c; i += 1; continue;
        }
        out += c; i += 1;
    }
    return { text: out, consumed: argIndex };
}


TerminalShell.commands['printf'] = function (terminal, fmt) {
    // No arguments: original joke stands, untouched.
    if (!fmt) {
        terminal.print('Formating text, though something might be lost in translation: ');
    	terminal.print(' ');
    	terminal.print('                       .,,uod8B8bou,,.');
    	terminal.print('              ..,uod8BBBBBBBBBBBBBBBBRPFT?l!i:.');
    	terminal.print('         ,=m8BBBBBBBBBBBBBBBRPFT?!||||||||||||||');
    	terminal.print('         !...:!TVBBBRPFT||||||||||!!^^""\'   ||||');
    	terminal.print('         !.......:!?|||||!!^^""\'            ||||');
    	terminal.print('         !.........||||                     ||||');
    	terminal.print('         !.........||||  ##                 ||||');
    	terminal.print('         !.........||||                     ||||');
    	terminal.print('         !.........||||                     ||||');
    	terminal.print('         !.........||||                     ||||');
    	terminal.print('         !.........||||                     ||||');
    	terminal.print('         `.........||||                    ,||||');
    	terminal.print('          .;.......||||               _.-!!|||||');
    	terminal.print('   .,uodWBBBBb.....||||       _.-!!|||||||||!:\'');
    	terminal.print('!YBBBBBBBBBBBBBBb..!|||:..-!!|||||||!iof68BBBBBb.... ');
    	terminal.print('!..YBBBBBBBBBBBBBBb!!||||||||!iof68BBBBBBRPFT?!::   `.');
    	terminal.print('!....YBBBBBBBBBBBBBBbaaitf68BBBBBBRPFT?!:::::::::     `.');
    	terminal.print('!......YBBBBBBBBBBBBBBBBBBBRPFT?!::::::;:!^"`;:::       `.  ');
    	terminal.print('!........YBBBBBBBBBBRPFT?!::::::::::^\'\'...::::::;         iBBbo.');
    	terminal.print('`..........YBRPFT?!::::::::::::::::::::::::;iof68bo.      WBBBBbo.');
    	terminal.print('  `..........:::::::::::::::::::::::;iof688888888888b.     `YBBBP^\'');
    	terminal.print('    `........::::::::::::::::;iof688888888888888888888b.     `');
    	terminal.print('      `......:::::::::;iof688888888888888888888888888888b.');
    	terminal.print('        `....:::;iof688888888888888888888888888888888899fT!  ');
    	terminal.print('          `..::!8888888888888888888888888888888899fT|!^"\'   ');
    	terminal.print('            `\' !!988888888888888888888888899fT|!^"\' ');
    	terminal.print('                `!!8888888888888888899fT|!^"\'');	
    	terminal.print('                  `!988888888899fT|!^"\'');	
    	terminal.print('                    `!9899fT|!^"\'');	
    	terminal.print('                      `!^"\'');	
        return;
    }

    let args = Array.prototype.slice.call(arguments).slice(2)
        .filter(function (a) { return a !== undefined && a !== null; });

    // Real printf recycles the format string across whatever args are
    // left over, stopping once a pass consumes nothing (so a format
    // with no conversions at all still only prints once).
    let output = '';
    let remaining = args;
    let guard = 0;
    while (guard < 100) {
        let result = applyPrintfFormat(fmt, remaining);
        output += result.text;
        if (result.consumed === 0 || remaining.length <= result.consumed) break;
        remaining = remaining.slice(result.consumed);
        guard++;
    }

    output.split('\n').forEach(function (line) { terminal.print(line); });
};

TerminalShell.commands['progressquest'] = TerminalShell.commands['ProgressQuest'] = TerminalShell.commands['progress-quest'] = function (terminal, nick) {
	window.open('https://enderandrew.com/ProgressQuest', '_newtab');
};

TerminalShell.commands['ps'] = function (terminal, args) {
    // Header
    terminal.print("  PID TTY          TIME CMD");
    
    // Filter only running processes
    let running = ProcessManager.services.filter(s => s.state === 'running');
    let capped = ProcessManager.limit(running);

    capped.shown.forEach(function(p) {
        let pid = p.pid.toString().padStart(5, ' ');
        let time = "00:00:00"; // Static time for now
        terminal.print(pid + " ?        " + time + " " + p.name);
    });

    if (capped.hidden > 0) {
        terminal.print("  ... " + capped.hidden + " more process(es). Pipe me through head like everyone else does.");
    }
};

TerminalShell.commands['pstree'] = function (terminal) {
    terminal.print("systemd(1)─┬─systemd-journal(101)");
    
    let running = ProcessManager.services.filter(s => s.state === 'running' && s.name !== 'skynet'); // Skynet gets special spot?
    let capped = ProcessManager.limit(running);

    capped.shown.forEach(function(p, index) {
        // Branch character must key off the *capped* length: if more
        // rows were truncated, the last shown row is not really the
        // last child, so it keeps the mid-branch connector.
        let isLast = (index === capped.shown.length - 1) && capped.hidden === 0;
        let prefix = isLast ? "           └─" : "           ├─";
        terminal.print(prefix + p.name + "(" + p.pid + ")");
    });
    if (capped.hidden > 0) {
        terminal.print("           └─...(" + capped.hidden + " more branches pruned for your safety)");
    }
    terminal.print('P.S. Don\'t forget to check out the next season of the Sarah Connor Chronicles this fall on Fox!');
	xkcdDisplay(terminal, 406);
};

TerminalShell.commands['pushd'] = function (terminal, nick) {
	xkcdDisplay(terminal, 746);
};

TerminalShell.commands['pv'] = function (terminal, nick) {
    terminal.print('Data doesn\'t go through pipes. I have it on good authority that the internet is a series of tubes.');
	xkcdDisplay(terminal, 494);
};

TerminalShell.commands['python'] = function (terminal, nick) {
    terminal.print('My anaconda don\'t want none unless you got buns, hun.');
	xkcdDisplay(terminal, 1987);
	terminal.print('Try the import command');
};

TerminalShell.commands['quake'] = function (terminal, nick) {
	window.open('https://enderandrew.com/quake/', '_newtab');
};


TerminalShell.commands['quota'] = TerminalShell.commands['quotacheck'] = TerminalShell.commands['quotactl'] = function (terminal, nick) {
    terminal.print('System quota designed to keep you between 0.129% and 0.138% B.A.C. You may have a Jell-O shot however.');
	xkcdDisplay(terminal, 323);
};

TerminalShell.commands['racer'] = function (terminal, nick) {
	window.open('https://enderandrew.com/js-racer-turbo/', '_newtab');
};

TerminalShell.commands['raptor'] = function (terminal, nick) {
	window.open('https://enderandrew.com/raptor/', '_newtab');
};

TerminalShell.commands['rcp'] = function (terminal, nick) {
    window.open('https://www.youtube.com/watch?v=hUCyvw4w_yk', '_newtab');
};

TerminalShell.commands['read'] = function (terminal, nick) {
    terminal.print('You can try man pages in this terminal as well. Just don\'t expect them to be helpful.');
	xkcdDisplay(terminal, 293);
};

TerminalShell.commands['readarray'] = function (terminal, nick) {
    terminal.print('Read a Ray? How about Bradbury?');
	terminal.print(DOM.el('<iframe src="https://www.rjgeib.com/thoughts/451/451.html" height="800" width="800" scrolling="yes" frameborder="0"></iframe>'));
};

TerminalShell.commands['readonly'] = function (terminal, nick) {
    terminal.print('She would only read and never love.');
	xkcdDisplay(terminal, 304);
};

TerminalShell.commands['red-alert'] = function (terminal, nick) {
	window.open('https://enderandrew.com/red-alert/', '_newtab');
};

TerminalShell.commands['reddit'] = function (terminal, nick) {
	window.open('https://www.reddit.com/r/xkcd/', '_newtab');
	xkcdDisplay(terminal, 1034);
};

TerminalShell.commands['rename'] = function (terminal, nick) {
    terminal.print('You can use su to switch to another account. And if you change your name, I will respect your new name.');
	xkcdDisplay(terminal, 302);
};

TerminalShell.commands['return'] = TerminalShell.commands['rnd'] = function (terminal, nick) {
	terminal.print('return 4\; chosen by fair dice roll. guaranteed to be random.');
	xkcdDisplay(terminal, 221);
};

TerminalShell.commands['renice'] = function (terminal, nick) {
    terminal.print('What? You expect me to be nice more than once?');
	xkcdDisplay(terminal, 1332);
};

/**
   A short, non-interactive boot log with monotonically increasing
   timestamps. Kept separate from `reboot` so it's reusable (e.g. a
   fresh page load) without duplicating the text.
*/
function playBootSequence(terminal, onDone, closingLine) {
    var bootSound = new Audio('boot.mp3');
    bootSound.play();

    var lines = [
        ['0.000000', 'Linux version 6.9.1-ender (ehumperdinck@enderconsole) (gcc 13.2.0)'],
        ['0.041912', 'BIOS-provided physical RAM map: mostly accurate'],
        ['0.109887', 'Reticulating splines'],
        ['0.183044', 'Initializing cgroup subsys skynet'],
        ['0.276519', 'Clearing out the Jeffries tubes'],
        ['0.334200', 'Charging flux capacitor... 1.21 gigawatts'],
        ['0.398871', 'Priming the improbability drive'],
        ['0.512233', 'Calibrating delay loop... 4004.20 BogoMIPS (lies)'],
        ['0.667510', 'Rerouting power from auxiliary systems'],
        ['0.771903', 'Deploying rubber duck for debugging support'],
        ['0.884440', 'Waking the hamsters'],
        ['1.002211', 'Aligning heat sink with the stars'],
        ['1.114400', 'EXT4-fs (sda1): mounted filesystem with ordered data mode'],
        ['1.256002', 'Compiling excuses for next standup'],
        ['1.334091', 'Loading dad jokes... buffer overflow'],
        ['1.400021', 'Starting periodic command scheduler: cron [FAILED]'],
        ['1.400500', 'Retrying cron... cron [  OK  ]'],
        ['1.552817', 'Rolling for initiative'],
        ['1.688204', 'Negotiating with the DNS gods'],
        ['1.789033', 'Un-pausing the simulation'],
        ['1.900233', 'Reached target Grue Containment.'],
        ['2.050112', 'Consulting the Magic 8-Ball on uptime estimates'],
        ['2.400000', closingLine || 'Welcome to Ender Console.']
    ];
    var stepDelay = 180;

    lines.forEach(function (entry, i) {
        delay(i * stepDelay).then(function () {
            terminal.print('[' + entry[0].padStart(10, ' ') + '] ' + entry[1]);
        });
    });

    delay(lines.length * stepDelay + 300).then(onDone);
}

TerminalShell.commands['restart'] = TerminalShell.commands['reboot'] = function (terminal, nick) {
    if (this.sudo) {
        var screenEl = DOM.qs('#screen');

        terminal.print('Broadcast message from ehumperdinck@ender');
        terminal.print();
        terminal.print('The system is going down for reboot NOW!');
        terminal.setWorking(false);
        terminal.setPromptActive(false);
        screenEl.classList.add('turn-off');

        DOM.fadeOut(screenEl, 500);
        // DOM.fadeOut has no completion callback (jQuery's did), so the
        // post-fade reset is scheduled for the same duration.
        setTimeout(function () {
            // Screen is hidden now (display:none) — safe to reset it unseen.
            terminal.clear();
            screenEl.style.background = 'none';
            screenEl.style.opacity = 1;
            screenEl.classList.remove('turn-off');
            DOM.show(screenEl);
            screenEl.classList.add('crt-turn-on');

            screenEl.addEventListener('animationend', function () {
                screenEl.classList.remove('crt-turn-on');
                playBootSequence(terminal, function () {
                    terminal.setPromptActive(true);
                }, 'Welcome back.');
            }, { once: true });
        }, 500);
    } else {
        terminal.print('Must be root.');
    }
};

TerminalShell.commands['retry'] = TerminalShell.commands['Retry'] = function (terminal, nick) {
	terminal.print('Maybe it will be different this time?');
	xkcdDisplay(terminal, 242);
};

TerminalShell.commands['rev'] = function (terminal, nick) {
    terminal.print('Star Trekkin\' across the universe. Boldly going forward \'cause we can\'t find reverse');
	xkcdDisplay(terminal, 168);
};

TerminalShell.commands['rm'] = function (terminal, name) {
    // Basic rm implementation
    var args = Array.prototype.slice.call(arguments);
    args.shift(); // remove terminal arg
    
    // handle "rm -rf /" joke
    if (args.includes('-rf') && args.includes('/')) {
        terminal.print("I'm sorry Dave, I'm afraid I can't do that.");
        let halSound = new Audio('hal.mp3');
        halSound.play();
        DOM.qs('#screen').style.background = 'url(hal.jpg) center no-repeat';
        return;
    }

    let target = args[args.length -1]; // simplistic arg parsing

    if (!TerminalShell.pwd[target]) {
        terminal.print('rm: cannot remove \'' + target + '\': No such file or directory');
    } else if (TerminalShell.pwd[target].type === 'dir' && !args.includes('-r') && !args.includes('-rf')) {
        terminal.print('rm: cannot remove \'' + target + '\': Is a directory');
    } else {
        // Actually delete it from the object
        delete TerminalShell.pwd[target];
    }
};

TerminalShell.commands['rmdir'] = function (terminal, target) {
    // No arguments: original joke stands.
    if (!target) {
        DOM.qs('#screen').style.background = 'url(Ermahgerd.jpg) center no-repeat';
        terminal.print('erm dur? ermahgerd!');
        return;
    }

    let entry = TerminalShell.pwd[target];

    if (!entry) {
        terminal.print("rmdir: failed to remove '" + target + "': No such file or directory");
    } else if (entry.type !== 'dir') {
        terminal.print("rmdir: failed to remove '" + target + "': Not a directory");
    } else if (entry.fs && Object.keys(entry.fs).length > 0) {
        terminal.print("rmdir: failed to remove '" + target + "': Directory not empty");
    } else {
        delete TerminalShell.pwd[target];
    }
};

TerminalShell.commands['rocks-n-diamonds'] = function (terminal, nick) {
	window.open('https://enderandrew.com/rocks-n-diamonds/', '_newtab');
};

TerminalShell.commands['rodent'] = function (terminal, nick) {
	window.open('https://enderandrew.com/rodents-revenge/', '_newtab');
};

TerminalShell.commands['rsync'] = function (terminal, nick) {
    terminal.print('Our turn signals are in sync!');
	xkcdDisplay(terminal, 165);
};

TerminalShell.commands['rtfm'] = function (terminal, nick) {
    window.open('./unixtoolbox.xhtml', '_newtab');
};

TerminalShell.commands['scp'] = function (terminal, nick) {
	terminal.print('Copy will complete in 15 minutes. I mean 6 days. I mean 30 seconds...');
    window.open('https://www.youtube.com/watch?v=-LkWKvMCzqA', '_newtab');
};

TerminalShell.commands['service'] = function (terminal, name, action) {
    // `service --status-all` lists every service's status, uncapped --
    // matches `systemctl --all` and real sysvinit's service(8), which
    // uses this exact " [ + ]  name" / " [ - ]  name" format.
    if (name === '--status-all') {
        let capped = ProcessManager.limit(ProcessManager.services, Infinity);
        capped.shown.forEach(function (proc) {
            terminal.print(' [ ' + (proc.state === 'running' ? '+' : '-') + ' ]  ' + proc.name);
        });
        return;
    }

    // Usage: service name action
    if (!name || !action) {
        terminal.print("Usage: service [name] [start|stop|restart|status]");
        return;
    }

    let proc = ProcessManager.find(name);

    if (!proc) {
        terminal.print(name + ": unrecognized service");
        return;
    }

    // --- SKYNET PROTECTION LOGIC ---
    if ((name === 'skynet' || proc.pid === 1) && (action === 'stop' || action === 'restart')) {
        terminal.print("I'm sorry Dave, I'm afraid I can't do that.");
        let halSound = new Audio('hal.mp3');
        halSound.play();
        DOM.qs('#screen').style.background = 'url(hal.jpg) center no-repeat';
        return;
    }

    if (action === 'start') {
        if (proc.state === 'running') {
            terminal.print(name + " start/running, process " + proc.pid);
        } else {
            proc.state = 'running';
            // Assign a new random PID on restart? Or keep old one? Let's keep old for simplicity.
            terminal.print(name + " start/running, process " + proc.pid);
        }
    } else if (action === 'stop') {
        if (proc.state === 'stopped') {
            terminal.print(name + " stop/waiting");
        } else {
            proc.state = 'stopped';
            terminal.print(name + " stop/waiting");
        }
    } else if (action === 'restart') {
        proc.state = 'running';
        terminal.print(name + " stop/waiting");
        terminal.print(name + " start/running, process " + proc.pid);
    } else if (action === 'status') {
        if (proc.state === 'running') {
            terminal.print(name + " start/running, process " + proc.pid);
        } else {
            terminal.print(name + " stop/waiting");
        }
    } else {
        terminal.print("Unknown action: " + action);
    }
};

TerminalShell.commands['seastalker'] = function (terminal, nick) {
    //terminal.print(DOM.el('<iframe name="seastalker" width=640 height=480 allowtransparency=true frameborder=1 scrolling=no src="https://pot.home.xs4all.nl/infocom/seastalker.html"></iframe>'));
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/seastalker.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['seq'] = function (terminal, nick) {
    terminal.print('Let\'s do a sequence of fun numnbers.');
	xkcdDisplay(terminal, 487);
};

TerminalShell.commands['sestatus'] = function (terminal, nick) {
    terminal.print('SELinux status:                 enabled');
    terminal.print('SELinuxfs mount:                /sys/fs/selinux');
    terminal.print('SELinux root directory:         /etc/selinux');
    terminal.print('Loaded policy name:             targeted');
    terminal.print('Current mode:                   enforcingb');
    terminal.print('Mode from config file:          enforcing');
    terminal.print('Policy MLS status:              enabled');
    terminal.print('Policy deny_unknown status:     allowed');
    terminal.print('Max kernel policy version:      28');
    terminal.print(' ');
    terminal.print('You are a stranger typing in commands over the internet. How secure do you think this system REALLY is?');
	xkcdDisplay(terminal, 538);
};

TerminalShell.commands['set'] = function (terminal, nick) {
    xkcdDisplay(terminal, 982);
};

TerminalShell.commands['sex'] = function (terminal, nick) {
    terminal.print('Only if we get to do my favorite position.');
	xkcdDisplay(terminal, 300);
};

TerminalShell.commands['sherlock'] = function (terminal, nick) {
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/sherlock.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['shibboleet'] = function (terminal, nick) {
    terminal.print('You have bypassed the initial helpdesk. Your problem should be resolved now.');
	xkcdDisplay(terminal, 806);
};

TerminalShell.commands['shutdown'] = TerminalShell.commands['poweroff'] = function (terminal, nick) {
    if (this.sudo) {
        terminal.print('Broadcast message from ehumperdinck@ender');
        terminal.print();
        terminal.print('The system is going down for maintenance NOW!');
		terminal.setWorking(false);
		document.getElementById("screen").classList.toggle("turn-off");
        return DOM.fadeOut(DOM.qs('#screen'));
    } else {
        terminal.print('Must be root.');
    }
};

TerminalShell.commands['siri'] = function (terminal, nick) {
    terminal.print('Johnny 5 is alive, but apparently Siri is not.');
    xkcdDisplay(terminal, 2438);
};

TerminalShell.commands['skifree'] = function (terminal, nick) {
	window.open('https://enderandrew.com/skifree/', '_newtab');
};

TerminalShell.commands['sl'] = function(terminal) {
    // 1. Lock the Terminal (The authentic "punishment")
    terminal.promptActive = false;
    DOM.hide(DOM.qs('#inputline')); 

    var trainArt = [
        "      (  ) (@@) ( )  (@)  ()    @@    O     @     O     @",
        " (@@@)  ",
        " (    )  ",
        " (@@@@)",
        "   (   ) ",
        " ====        ________                ___________ ",
        "_D _|  |_______/        \\__I_I_____===__|_________| ",
        " | (_)---  |   H\\________/ |   |        =|___ ___|      _________________ ",
        " /     |  |   H  |  |     |   |         ||_| |_||     _|                \\___A ",
        "|      |  |   H  |__--------------------| [___] |   =|                        | ",
        "| ________|___H__/__|_____/[][]~\\_______|       |   -|                        | ",
        "|/ |   |-----------I_____I [][] []  D   |=======|____|________________________|_ ",
        "__/ =| o |=-~\\  /~=|_D__=|_D__D__D__|  |_D__D__|  |_D__D__D__D__D__D__D__D__D_| ",
        " |___|___|__  \\/____|___________________|____________________________________| ",
        "  \\_C __C__C_/    \\_C_C_C_C_C_C_C_C_/      \\_C_C_C_C_C_C_C_C_C_C_C_C_C_C_C_/ "
    ];

    // 2. Create the Flying Element
    var $train = document.createElement('pre');
    $train.classList.add('sl-train');
    DOM.style($train, {
            'position': 'fixed',      // Fly over the whole window
            'top': '40%',             // Vertical center(ish)
            'left': '100%',           // Start off-screen right
            'color': '#0f0',          // Terminal Green
            'background': 'transparent',
            'font-family': 'monospace',
            'font-size': '12px',
            'line-height': '12px',
            'z-index': 10000,         // On top of everything
            'white-space': 'pre',     // Preserve ASCII formatting
            'pointer-events': 'none'  // Let clicks pass through
    });
    $train.textContent = trainArt.join('\n');

    document.body.append($train);

    // 3. Animation Loop
    var startPos = window.innerWidth;
    var endPos = -1200; // Far enough left to clear the screen
    var currentPos = startPos;
    var speed = 12; // Pixels per frame

    function animate() {
        currentPos -= speed;
        $train.style.left = currentPos + 'px';

        if (currentPos > endPos) {
            requestAnimationFrame(animate);
        } else {
            // 4. Cleanup and Restore Control
            $train.remove();
            terminal.promptActive = true;
            DOM.show(DOM.qs('#inputline'));
            terminal.print("Choo choo!");
            terminal.jumpToBottom();
            Terminal.updateInputDisplay(); // Refocus cursor
        }
    }

    animate();
};
TerminalShell.commands['smr'] = function (terminal, nick) {
	window.open('https://enderandrew.com/smr/', '_newtab');
};

TerminalShell.commands['snes'] = function (terminal, nick) {
	TerminalShell.commands['curl'](terminal, "https://archive.org/embed/Chrono_Trigger_USA_SNES");
};

TerminalShell.commands['sonic1'] = function (terminal, nick) {
	window.open('https://enderandrew.com/sonic1/', '_newtab');
};

TerminalShell.commands['sonic2'] = function (terminal, nick) {
	window.open('https://enderandrew.com/sonic2/', '_newtab');
};

TerminalShell.commands['sorcerer'] = function (terminal, nick) {
    //terminal.print(DOM.el('<iframe name="sorcerer" width=640 height=480 allowtransparency=true frameborder=1 scrolling=no src="https://pot.home.xs4all.nl/infocom/sorcerer.html"></iframe>'));
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/sorcerer.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['sort'] = TerminalShell.commands['tsort'] = function (terminal) {
    let args = Array.prototype.slice.call(arguments).slice(1);
    let reverse = args.indexOf('-r') !== -1;
    let numeric = args.indexOf('-n') !== -1;
    let filenameArg = args.find(function (a) { return a.charAt(0) !== '-'; });

    let input = getFilterInput(filenameArg);
    if (input === null) {
        terminal.print('There is a word in the multiverse in which this ia already sorted. Go there.');
        xkcdDisplay(terminal, 1185);
        window.open('http://flanzendorfer.com/bogosort/', '_newtab');
        return;
    }

    let sorted = input.slice().sort(function (a, b) {
        return numeric ? (parseFloat(a) - parseFloat(b)) : a.localeCompare(b);
    });
    if (reverse) sorted.reverse();
    sorted.forEach(function (line) { terminal.print(line); });
};

TerminalShell.commands['spellbreaker'] = function (terminal, nick) {
    //terminal.print(DOM.el('<iframe name="spellbreaker" width=640 height=480 allowtransparency=true frameborder=1 scrolling=no src="https://pot.home.xs4all.nl/infocom/spellbreaker.html"></iframe>'));
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/spellbreaker.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['ss'] = TerminalShell.commands['iostat'] = function (terminal, nick) {
    terminal.print('No statistical voyeurism!');
	xkcdDisplay(terminal, 563);
};

TerminalShell.commands['starcross'] = function (terminal, nick) {
    //terminal.print(DOM.el('<iframe name="starcross" width=640 height=480 allowtransparency=true frameborder=1 scrolling=no src="https://pot.home.xs4all.nl/infocom/starcross.html"></iframe>'));
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/starcross.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['starfighter'] = function (terminal, nick) {
	window.open('https://enderandrew.com/starfighter', '_newtab');
};

TerminalShell.commands['stat'] = function (terminal, path) {
	// No arguments: original joke stands.
	if (!path) {
		terminal.print('You want stats? Here you go.');
		xkcdDisplay(terminal, 688);
		window.open('https://github.com/stsievert/xkcd-688', '_newtab');
		return;
	}

	let absPath = resolvePathString(getPwd() || '/', path);
	let item = getFsObject(absPath);

	if (!item) {
		terminal.print("stat: cannot stat '" + path + "': No such file or directory");
		return;
	}

	// Root is the one directory with no `type` wrapper.
	let isRoot = (item === Filesystem);
	let isDir = isRoot || item.type === 'dir';
	let isLink = item.type === 'link';
	let isExec = item.type === 'exec';

	let kindLabel = isDir ? 'directory' : isLink ? 'symbolic link' : isExec ? 'regular file' : 'regular file';
	let perms = isDir ? 'drwxr-xr-x' : isLink ? 'lrwxrwxrwx' : isExec ? '-rwxr-xr-x' : '-rw-r--r--';
	let octal = isDir ? '0755' : isLink ? '0777' : isExec ? '0755' : '0644';

	// Real size where it exists (.content for text/file entries), same
	// deterministic fake size ls -l already shows otherwise, so the two
	// commands never disagree about the same entry.
	let size;
	if (isLink) {
		size = (item.url || '').length;
	} else if (typeof item.content === 'string') {
		size = item.content.length;
	} else if (typeof item.contents === 'string') {
		size = item.contents.length;
	} else {
		size = getFileMeta(path, isRoot ? Filesystem : item).size;
	}

	let meta = getFileMeta(path, isRoot ? Filesystem : item);
	let uname = getUsername();
	let pw = (typeof UserGroups !== 'undefined' && UserGroups) ? UserGroups.passwd()[uname] : null;
	let uid = pw ? pw.uid : (uname === 'root' ? 0 : 1000);

	terminal.print('  File: ' + path + (isLink ? (' -> ' + (item.url || '?')) : ''));
	terminal.print('  Size: ' + size + '\tBlocks: ' + Math.ceil(size / 512) + '\tIO Block: 4096\t' + kindLabel);
	terminal.print('Access: (' + octal + '/' + perms + ')  Uid: (' + uid + '/' + uname + ')   Gid: (' + uid + '/' + uname + ')');
	terminal.print('Modify: ' + meta.mtime.toISOString().replace('T', ' ').replace('Z', ''));
};

TerminalShell.commands['stationfall'] = function (terminal, nick) {
    //terminal.print(DOM.el('<iframe name="stationfall" width=640 height=480 allowtransparency=true frameborder=1 scrolling=no src="https://pot.home.xs4all.nl/infocom/stationfall.html"></iframe>'));
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/stationfall.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['stop'] = function (terminal, nick) {
    terminal.print('What about in the name of love?');
	window.open('http://blog.irodata.com/2011/02/using-finite-state-machine-design.html', '_newtab');
	xkcdDisplay(terminal, 210);
};

TerminalShell.commands['supertux'] = function (terminal, nick) {
	window.open('https://enderandrew.com/supertux/', '_newtab');
};

TerminalShell.commands['suspended'] = function (terminal, nick) {
    //terminal.print(DOM.el('<iframe name="suspended" width=640 height=480 allowtransparency=true frameborder=1 scrolling=no src="https://pot.home.xs4all.nl/infocom/suspended.html"></iframe>'));
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/suspended.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['system-config-network'] = function (terminal, nick) {
    terminal.print('Deploying Pringles Cantenna.');
    xkcdDisplay(terminal, 466);
};

TerminalShell.commands['systemctl'] = function (terminal, action, name) {
    // 1. Handle "List Units" (no args, "list-units", or "--all")
    if (!action || action === 'list-units' || action === '--all') {
        terminal.print("UNIT                   LOAD   ACTIVE SUB     DESCRIPTION");
        
        let capped = ProcessManager.limit(ProcessManager.services, action === '--all' ? Infinity : undefined);

        capped.shown.forEach(function(p) {
            // Calculate status strings based on state
            let loadState = 'loaded';
            let activeState = (p.state === 'running') ? 'active' : 'failed';
            let subState    = (p.state === 'running') ? 'running' : 'failed';
            
            // Format columns
            let unitName = (p.name + ".service").padEnd(22, ' ');
            let status = (loadState + " " + activeState + " " + subState).padEnd(23, ' ');
            
            terminal.print(unitName + " " + status + " " + p.desc);
        });
        
        terminal.print(""); 
        if (capped.hidden > 0) {
            terminal.print(capped.shown.length + " of " + ProcessManager.services.length +
                " loaded units listed. Pass --all to see the other " + capped.hidden +
                ", or do not. They are mostly a cry for help.");
        } else {
            terminal.print(ProcessManager.services.length + " loaded units listed.");
        }
        return;
    }

    // 2. Handle Actions (start/stop/restart/status)
    // Redirect to the existing 'service' logic to handle the logic/jokes
    TerminalShell.commands['service'](terminal, name, action);
};

TerminalShell.commands['tail'] = function (terminal) {
    let args = Array.prototype.slice.call(arguments).slice(1);
    let n = 10;
    let filenameArg = null;
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '-n' && args[i + 1]) { n = parseInt(args[i + 1], 10) || 10; i++; }
        else if (/^-\d+$/.test(args[i])) { n = parseInt(args[i].slice(1), 10); }
        else if (args[i].charAt(0) !== '-') { filenameArg = args[i]; }
    }

    let input = getFilterInput(filenameArg);
    if (input === null) {
        terminal.print('man cat has a tail.');
        xkcdDisplay(terminal, 471);
        return;
    }
    input.slice(Math.max(0, input.length - n)).forEach(function (line) { terminal.print(line); });
};

TerminalShell.commands['telehack'] = function (terminal, nick) {
	window.open('https://telehack.com');
};

TerminalShell.commands['test'] = function (terminal, nick) {
    terminal.print('What kind of experimentations are we talking about?');
    xkcdDisplay(terminal, 507);
};

TerminalShell.commands['tetris'] = function (terminal, nick) {
	window.open('https://enderandrew.com/tetris/', '_newtab');
};

TerminalShell.commands['tiberian-dawn'] = function (terminal, nick) {
	window.open('https://enderandrew.com/tiberian-dawn/', '_newtab');
};

TerminalShell.commands['tiktok'] = TerminalShell.commands['vine'] = function (terminal, nick) {
    terminal.print('Are you part of the secret council?');
	xkcdDisplay(terminal, 1224);
};

TerminalShell.commands['time'] = function (terminal, nick) {
    terminal.print('Time is an illusion. Lunch time, doubly so.');
	xkcdDisplay(terminal, 926);
};

TerminalShell.commands['timeout'] = function (terminal, nick) {
    terminal.print('Time to stop.');
    xkcdDisplay(terminal, 1039);
};

TerminalShell.commands['times'] = function (terminal, nick) {
    if (Math.random() < 0.5) {
        terminal.print('If I have to measure time, can I make it fun?');
        xkcdDisplay(terminal, 1017);
        window.open('https://github.com/extremepayne/extreme-waiting', '_newtab');
    } else {
        terminal.print('Doing math with the Intel Pentium FDIV bug.');
        xkcdDisplay(terminal, 2313);
    }
};

TerminalShell.commands['top'] = function (terminal) {
    // A genuinely live `top`, following the same "take over the screen
    // until a quit key" convention as nano/aafire: hide #display, draw
    // into a plain <pre> sibling inside #screen (so it inherits the
    // same phosphor color/background/glow as every other printed line,
    // and keeps redrawing itself instead of appending like a normal
    // command). Numbers are fake, but they drift around a stable
    // per-process baseline each refresh rather than re-rolling from
    // scratch, which is what actually makes it read as "live" instead
    // of just randomized.
    terminal.promptActive = false;
    DOM.hide(DOM.qs('#inputline'));

    var displayEl = DOM.qs('#display');
    DOM.hide(displayEl);
    var $top = DOM.style(DOM.el('<pre id="top-live">'), {
        margin: '10px',
        'white-space': 'pre',
        'font-family': 'inherit',
        color: 'inherit',
        background: 'transparent'
    });
    displayEl.parentNode.insertBefore($top, displayEl.nextSibling);

    var REFRESH_MS = 3000;
    var sessionStart = Date.now();
    var uptimeMinBase = randomRange(0, 59);
    var uptimeHourBase = randomRange(0, 23);
    var users = randomRange(1, 5);
    var load = [
        Math.random() * 0.8 + 0.15,
        Math.random() * 0.65 + 0.2,
        Math.random() * 0.5 + 0.25
    ];
    var cpuUs = Math.random() * 15 + 3;
    var cpuSy = Math.random() * 6 + 1;
    var memTotal = 16000.0;
    var swapTotal = 2048.0;
    var swapUsed = 0;
    var sortKey = 'cpu';
    var procState = {}; // pid -> per-process baseline that drifts each tick

    function jitter(v, spread, min, max) {
        var next = v + (Math.random() - 0.5) * spread;
        if (min !== undefined) next = Math.max(min, next);
        if (max !== undefined) next = Math.min(max, next);
        return next;
    }

    function fmtTime(sec) {
        var m = Math.floor(sec / 60);
        var s = (sec - m * 60).toFixed(2);
        if (s.length < 5) s = '0' + s;
        return m + ':' + s;
    }

    function fmtUptime() {
        var elapsedMin = Math.floor((Date.now() - sessionStart) / 60000);
        var totalMin = uptimeHourBase * 60 + uptimeMinBase + elapsedMin;
        var h = Math.floor(totalMin / 60) % 24;
        var m = totalMin % 60;
        return h + ':' + String(m).padStart(2, '0');
    }

    function col(str, width, left) {
        str = String(str);
        return left ? str.padEnd(width, ' ') : str.padStart(width, ' ');
    }

    function ensureProc(p) {
        var st = procState[p.pid];
        if (!st) {
            var isSkynet = (p.name === 'skynet');
            var resBase = Math.max(1, (p.mem / 100) * memTotal);
            st = procState[p.pid] = {
                cpu: p.cpu,
                mem: p.mem,
                virt: resBase * (1.4 + Math.random() * 2.2),
                res: resBase,
                shr: resBase * (0.1 + Math.random() * 0.3),
                timeSec: Math.random() * 400,
                pr: isSkynet ? 'rt' : 20,
                ni: isSkynet ? -20 : 0
            };
        }
        return st;
    }

    function render() {
        var running = ProcessManager.services.filter(function (s) { return s.state === 'running'; });
        var stopped = ProcessManager.services.filter(function (s) { return s.state !== 'running'; });

        load[0] = jitter(load[0], 0.06, 0.01);
        load[1] = jitter(load[1], 0.03, 0.01);
        load[2] = jitter(load[2], 0.015, 0.01);
        cpuUs = jitter(cpuUs, 4, 0.5, 95);
        cpuSy = jitter(cpuSy, 1.5, 0.2, 30);
        var cpuId = Math.max(0, 100 - cpuUs - cpuSy);
        swapUsed = jitter(swapUsed, 0.3, 0, swapTotal * 0.08);

        var rows = running.map(function (p) {
            var st = ensureProc(p);
            var isSkynet = (p.name === 'skynet');
            st.cpu = isSkynet ? jitter(st.cpu, 1.5, 97, 100) : jitter(st.cpu, Math.max(0.4, st.cpu * 0.25), 0, 100);
            st.mem = jitter(st.mem, 0.15, 0.1, 100);
            st.res = jitter(st.res, Math.max(1, st.res * 0.02), 1);
            st.virt = Math.max(st.res, jitter(st.virt, st.virt * 0.01, st.res));
            st.shr = Math.min(st.res, jitter(st.shr, Math.max(1, st.shr * 0.02), 0));
            st.timeSec += (st.cpu / 100) * (REFRESH_MS / 1000);
            return { p: p, st: st };
        });

        rows.sort(function (a, b) {
            if (sortKey === 'mem') return b.st.mem - a.st.mem;
            if (sortKey === 'pid') return a.p.pid - b.p.pid;
            return b.st.cpu - a.st.cpu;
        });

        var usedFromProcs = rows.reduce(function (sum, r) { return sum + (r.st.mem / 100) * memTotal; }, 0);
        var buffCache = jitter(memTotal * 0.18, memTotal * 0.01, 0, memTotal * 0.3);
        var memUsed = Math.min(memTotal * 0.92, usedFromProcs + memTotal * 0.06);
        var memFree = Math.max(0, memTotal - memUsed - buffCache);

        var lines = [];
        lines.push('top - ' + new Date().toLocaleTimeString('en-GB') + ' up ' + uptimed + ' days, ' +
            fmtUptime() + ',  ' + users + ' users,  load average: ' +
            load.map(function (n) { return n.toFixed(2); }).join(', '));
        lines.push('Tasks: ' + ProcessManager.services.length + ' total,  ' + running.length +
            ' running,  ' + stopped.length + ' stopped,   0 zombie');
        lines.push('%Cpu(s): ' + cpuUs.toFixed(1) + ' us, ' + cpuSy.toFixed(1) + ' sy,  0.0 ni, ' +
            cpuId.toFixed(1) + ' id,  0.0 wa,  0.0 hi,  0.0 si,  0.0 st');
        lines.push('MiB Mem : ' + memTotal.toFixed(1) + ' total, ' + memFree.toFixed(1) +
            ' free, ' + memUsed.toFixed(1) + ' used, ' + buffCache.toFixed(1) + ' buff/cache');
        lines.push('MiB Swap: ' + swapTotal.toFixed(1) + ' total, ' + (swapTotal - swapUsed).toFixed(1) +
            ' free, ' + swapUsed.toFixed(1) + ' used.  ' + (memFree + buffCache).toFixed(1) + ' avail Mem');
        lines.push('');
        lines.push(col('PID', 5) + ' ' + col('USER', 8, true) + ' ' + col('PR', 3) + ' ' + col('NI', 3) +
            '   ' + col('VIRT', 6) + ' ' + col('RES', 6) + ' ' + col('SHR', 5) + ' S ' +
            col('%CPU', 5) + ' ' + col('%MEM', 5) + ' ' + col('TIME+', 9) + ' COMMAND');

        var capped = ProcessManager.limit(rows);
        capped.shown.forEach(function (r, i) {
            var p = r.p, st = r.st;
            var state = (i === 0 && st.cpu > 1) || (p.name === 'skynet') ? 'R' : 'S';
            lines.push(
                col(p.pid, 5) + ' ' + col(p.user || 'root', 8, true) + ' ' +
                col(st.pr, 3) + ' ' + col(st.ni, 3) + '   ' +
                col(Math.round(st.virt), 6) + ' ' + col(Math.round(st.res), 6) + ' ' +
                col(Math.round(st.shr), 5) + ' ' + state + ' ' +
                col(st.cpu.toFixed(1), 5) + ' ' + col(st.mem.toFixed(1), 5) + ' ' +
                col(fmtTime(st.timeSec), 9) + ' ' + p.name
            );
        });
        if (capped.hidden > 0) {
            lines.push('        ... ' + capped.hidden + ' more task(s) not shown (window too small)');
        }

        lines.push('');
        lines.push('Press q to quit \u2014 P: sort by %CPU   M: sort by %MEM   N: sort by PID');

        $top.textContent = lines.join('\n');
    }

    render();
    var timer = setInterval(render, REFRESH_MS);

    var topKeyHandler = null;
    function quit() {
        clearInterval(timer);
        if (topKeyHandler) {
            document.removeEventListener('keydown', topKeyHandler);
            topKeyHandler = null;
        }
        $top.remove();
        DOM.show(displayEl);
        DOM.show(DOM.qs('#inputline'));
        terminal.promptActive = true;
        terminal.jumpToBottom();
        Terminal.updateInputDisplay();
    }

    // Small delay before binding the exit key, same reasoning as
    // aafire: the Enter keystroke that launched `top` shouldn't also
    // be the keystroke that quits it.
    setTimeout(function () {
        topKeyHandler = function (e) {
            var key = e.key;
            if (key === 'q' || key === 'Q' || key === 'Escape' || (e.ctrlKey && (key === 'c' || key === 'C'))) {
                e.preventDefault();
                quit();
            } else if (key === 'p' || key === 'P') {
                sortKey = 'cpu'; render();
            } else if (key === 'm' || key === 'M') {
                sortKey = 'mem'; render();
            } else if (key === 'n' || key === 'N') {
                sortKey = 'pid'; render();
            }
        };
        document.addEventListener('keydown', topKeyHandler);
    }, 500);
};

TerminalShell.commands['touch'] = function (terminal, name, nick) {
    if (!name) {
        terminal.print('touch: missing file operand. Though you do have a nice touch. Next you\'ll want to finger and fsck.');
		terminal.print('');
		xkcdDisplay(terminal, 289);
        return;
    } else if (name == 'woman' || name == 'women' || name == 'man' || name == 'men' || name == 'person' || name == 'partner') {
        terminal.print('Make sure to get enthusiastic consent first.');
        return;
    } else if (name == 'self' || name == 'myself' || name == 'me') {
        terminal.print('You don\'t need my permission, not do I care to be involved.');
        return;
    } else if (name == 'you') {
        terminal.print('You are already stroking my keys.');
        return;
    } else if (name == 'this') {
        terminal.print('touch: cannot touch \'this\': Permission denied');
		window.open('https://www.youtube.com/watch?v=otCpCn0l4Wo', '_newtab')
        return;
    }

    // Update timestamp if exists, or create new file
    if (!TerminalShell.pwd[name]) {
        TerminalShell.pwd[name] = {
            type: 'file',
            read: function(term) {
                term.print(""); // Empty file
            }
        };
    }
};

TerminalShell.commands['trap'] = function (terminal, nick) {
    DOM.qs('#screen').style.background = 'url(tarp.jpg) center no-repeat';
    let trapSound = new Audio('trap.mp3');
    trapSound.play();
    window.open('https://www.youtube.com/watch?v=piVnArp9ZE0','_newtab');
};

TerminalShell.commands['tree'] = function (terminal, nick) {
    terminal.print('Is an electric better or worse for the environment?.');
	xkcdDisplay(terminal, 835);
};

TerminalShell.commands['trinity'] = function (terminal, nick) {
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/plunderedhearts.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['true'] = function (terminal, nick) {
    terminal.print('What is even true even more?');
	xkcdDisplay(terminal, 263);
};

TerminalShell.commands['trs-80'] = function (terminal, nick) {
    TerminalShell.commands['curl'](terminal, "https://trsjs.48k.ca/trs80.html");
};

TerminalShell.commands['tumblr'] = TerminalShell.commands['Tumblr'] = function (terminal, nick) {
	terminal.print('Loading raccoon-sex-dungeon.tumblr.com');
	xkcdDisplay(terminal, 1025);
	window.open('https://www.tumblr.com/tagged/xkcd', '_newtab');
};


TerminalShell.commands['twitch'] = function (terminal, nick) {
    terminal.print('Still the best date I\'ve had in a while.');
	xkcdDisplay(terminal, 1333);
};

TerminalShell.commands['twitter'] = TerminalShell.commands['x'] = function (terminal, nick) {
    terminal.print('    The fail whale!');
    terminal.print('    ▄██████████████▄▐█▄▄▄▄█▌');
    terminal.print('    ██████▌▄▌▄▐▐▌███▌▀▀██▀▀');
    terminal.print('    ████▄█▌▄▌▄▐▐▌▀███▄▄█▌');
    terminal.print('    ▄▄▄▄▄██████████████▀');
	window.open('https://twitter.com/xkcd/', '_newtab');
};

TerminalShell.commands['type'] = function (terminal, name) {
    // No arguments: original joke stands.
    if (!name) {
        terminal.print('Typing and speaking at the same time can be dangerous. But I guess that is the whole point of a console. You have to type. Just practice safe text. You don\'t want to end up a registered text offender.');
        xkcdDisplay(terminal, 604);
        return;
    }

    var argv = Array.prototype.slice.call(arguments).slice(1)
        .filter(function (a) { return a !== undefined && a !== null && a !== ''; });

    argv.forEach(function (what) {
        var fn = TerminalShell.commands[what];
        if (typeof fn !== 'function') {
            terminal.print('-sh: type: ' + what + ': not found');
            return;
        }

        // Many commands here are registered under several names pointing
        // at one shared function (grep/egrep/fgrep/pgrep, kill/pkill,
        // etc). Identity-comparing the function references recovers
        // those groupings without needing a separate alias table.
        var siblings = Object.keys(TerminalShell.commands).filter(function (k) {
            return k !== what && TerminalShell.commands[k] === fn;
        });

        if (siblings.length) {
            terminal.print(what + ' is a shell builtin (also known as: ' + siblings.sort().join(', ') + ')');
        } else {
            terminal.print(what + ' is a shell builtin');
        }
    });
};

TerminalShell.commands['ulimit'] = function (terminal, nick) {
    let over9000Sound = new Audio('9000.mp3');
    over9000Sound.play();
    terminal.print('You just took it to the limit, and the limit is OVER 9000!');
};

TerminalShell.commands['umount'] = function (terminal, nick) {
    terminal.print('Casual sex implies competetive sex. Make sure to land the dismount otherwise the Russian judge will screw you.');
    xkcdDisplay(terminal, 414);
};

TerminalShell.commands['unexpand'] = function (terminal, nick) {
	terminal.print('I wish I could unexpand my waist. The closet I\'ve come to such power is having my mouse wheel go through time instead of space.');
	xkcdDisplay(terminal, 1806);
	window.open('https://udallascs.wordpress.com/2017/03/04/implementation-of-todays-xkcd-in-vim/', '_newtab');
};

TerminalShell.commands['uniq'] = function (terminal, arg) {
    let filenameArg = (arg && arg.charAt(0) !== '-') ? arg : null;
    let input = getFilterInput(filenameArg);

    if (input === null) {
        terminal.print('usage: uniq [file]');
        terminal.print('Or pipe something into me, e.g.: sort file.txt | uniq');
        return;
    }

    let out = [];
    input.forEach(function (line, i) {
        if (i === 0 || line !== input[i - 1]) out.push(line);
    });
    out.forEach(function (line) { terminal.print(line); });
};

TerminalShell.commands['unicode'] = TerminalShell.commands['Unicode'] = function (terminal, nick) {
	terminal.print('I somewhat miss how 256 ANSI characters forced creativity in their limitation.');
	window.open('https://unicode-explorer.com/articles/xkcd', '_newtab');
};

TerminalShell.commands['unix'] = function (terminal, nick) {
	terminal.print('I\'m not a eunuch');
	xkcdDisplay(terminal, 607);
	window.open('https://www.youtube.com/watch?v=dFUlAQZB9Ng', '_newtab');
};

TerminalShell.commands['unixkcd'] = TerminalShell.commands['screen'] = TerminalShell.commands['builtin'] = function (terminal, nick) {
    terminal.print(DOM.elWith('h2', 'text', 'Hey, no recursing!'));
    TerminalShell.commands['curl'](terminal, "./index.html");
};

TerminalShell.commands['unset'] = function (terminal, nick) {
    terminal.print('Unset? Some things that have been said simply can\'t be taken back.');
    xkcdDisplay(terminal, 473);
};

TerminalShell.commands['uptime'] = function (terminal, nick) {
    terminal.print('Five nines is for amateurs.');
	terminal.print(' ');
	d=new Date();
    terminal.print(d.milTime()+uptime);
    xkcdDisplay(terminal, 705);

    // Unlike the line above (which uses the fake randomized `uptimed`
    // days figure), this one is genuinely real: how long this actual
    // browser session has been open, in real seconds.
    let realElapsedSec = Math.floor((Date.now() - SCRIPT_LOAD_TIME) / 1000);
    let h = Math.floor(realElapsedSec / 3600);
    let m = Math.floor((realElapsedSec % 3600) / 60);
    let s = realElapsedSec % 60;
    terminal.print('(This actual console session has genuinely been open ' + h + 'h ' + m + 'm ' + s + 's.)');
};

TerminalShell.commands['userdel'] = function (terminal, nick) {
	terminal.print('FATAL ERROR: Sending a Terminator to delete user.');
	xkcdDisplay(terminal, 215);
};

TerminalShell.commands['usermod'] = function (terminal, nick) {
    terminal.print('How do you mod users? With cyberborg upgrades? Or are you just trying to unlock an account?');
    xkcdDisplay(terminal, 2700);
};

TerminalShell.commands['vectoroids'] = function (terminal, nick) {
	window.open('https://enderandrew.com/vectoroids/', '_newtab');
};

TerminalShell.commands['wait'] = function (terminal, nick) {
    terminal.print('Do you mean stop? You can try that command as well. But if you are implying I am a waiter, I am busy and don\'t have time to wait or time for your nonsense.');
	xkcdDisplay(terminal, 287);
	window.open('https://web.archive.org/web/20180425030546/http://kataklinger.com:80/index.php/genetic-algorithm-knapsack/', '_newtab');
};


TerminalShell.commands['watch'] = function (terminal, nick) {
    terminal.print('I never leave home without my watch. Or did you mean you are a voyeur and you like to watch?');
	DOM.qs('#screen').style.background = 'url(FlavaPope.jpg) center no-repeat';
	xkcdDisplay(terminal, 611);
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/sekrit/now" height="850" width="730" scrolling="yes" frameborder="0"></iframe>'));
};

TerminalShell.commands['wc'] = function (terminal, arg) {
    let filenameArg = (arg && arg.charAt(0) !== '-') ? arg : null;
    let input = getFilterInput(filenameArg);

    if (input === null) {
        terminal.print('usage: wc [file]');
        terminal.print('Or pipe something into me, e.g.: ls | wc');
        return;
    }

    let lineCount = input.length;
    let wordCount = input.reduce(function (sum, line) {
        let trimmed = line.trim();
        return sum + (trimmed.length ? trimmed.split(/\s+/).length : 0);
    }, 0);
    // Characters, including a newline between each line (but not a
    // trailing one), matching how `wc` counts a text file.
    let charCount = input.reduce(function (sum, line) { return sum + line.length; }, 0)
        + Math.max(0, lineCount - 1);

    let label = filenameArg ? ' ' + filenameArg : '';
    terminal.print('  ' + lineCount + '  ' + wordCount + '  ' + charCount + label);
};

TerminalShell.commands['weather'] = function (terminal) {
	var args = Array.prototype.slice.call(arguments, 1).filter(Boolean);

	if (args.indexOf('help') > -1 || args.indexOf('-h') > -1 || args.indexOf('--help') > -1) {
		terminal.print('Usage: weather [location] [-m|-i]');
		terminal.print('');
		terminal.print('With no location, reports conditions wherever your IP thinks you are.');
		terminal.print('A location may be a US ZIP code or a place name ("weather reykjavik").');
		terminal.print('');
		terminal.print('Program options:');
		terminal.print('    -m, --metric           metric units');
		terminal.print('    -i, --imperial         imperial units (default)');
		return;
	}

	var metric = args.indexOf('-m') > -1 || args.indexOf('--metric') > -1;
	var place = args.filter(function (a) { return a.charAt(0) !== '-'; }).join(' ') || null;

	terminal.setWorking(true);

	Geo.weather(place, metric).then(function (w) {
		terminal.print('Your location:       ' + w.place);
		terminal.print('Temp in ' + w.tempUnit + ':           ' + w.temp);
		terminal.print('Feels Like:          ' + w.feels);
		terminal.print('Condition:           ' + w.condition);
		terminal.print('Wind in ' + w.windUnit + ':        ' + w.wind);
		terminal.print('Wind Direction:      ' + w.windDir);
		terminal.print('Gusts as high as:    ' + w.gust);
		terminal.print('Humidity:            ' + w.humidity + '%');
		if (w.visibility !== null) {
			terminal.print('Visibility in ' + w.visUnit + ':  ' + w.visibility);
		}
		if (w.uv !== null) {
			terminal.print('UV index out of 10:  ' + w.uv);
		}
	}).catch(function (err) {
		if (/no such/.test(err.message)) {
			terminal.print('weather: ' + (place || '?') + ': no such place. Try a ZIP or a city name.');
		} else {
			terminal.print('weather: the forecast is currently unavailable.');
			terminal.print('The barometer has been replaced by a man shouting guesses.');
		}
	}).then(function () {
		terminal.setWorking(false);
	});
};

TerminalShell.commands['wget'] = TerminalShell.commands['curl'] = function (terminal, dest) {
    if (dest) {
        terminal.setWorking(true);
        let browser = document.createElement('div');
        browser.classList.add('browser');
        let frame = document.createElement('iframe');
        frame.setAttribute('src', dest);
        // jQuery's .width()/.height() set inline styles, not attributes.
        frame.style.width = '100%';
        frame.style.height = '600px';
        frame.addEventListener('load', function () {
            terminal.setWorking(false);
        }, { once: true });
        browser.append(frame);
        terminal.print(browser);
        return browser;
    } else {
        terminal.print("Please specify a URL.");
    }
};

TerminalShell.commands['what'] = function (terminal, nick) {
    let cmd_args = Array.prototype.slice.call(arguments);
    cmd_args.shift(); // terminal
	if (cmd_args.join(' ') == 'does the fox say') {
		terminal.print('The Fox says Show Me the Carfax!.');
		window.open('https://www.youtube.com/watch?v=TZXcVNb0Mmw', '_newtab');		
	} else if (cmd_args.join(' ') == 'the fuck')  {
		terminal.print('Why is it always what the fuck and now how the fuck?.');
	} else {
		terminal.print('If you don\'t eventually figure this out or decide what you want to do, we are going to have to go with RULE social-b 99.1');
		xkcdDisplay(terminal, 330);
	}
};

TerminalShell.commands['whatsapp'] = TerminalShell.commands['WhatsApp'] = function (terminal, nick) {
	terminal.print('There are apparently people who use WhatsApp for whatever reason.');
	xkcdDisplay(terminal, 1810);
};

TerminalShell.commands['whereami'] = function (terminal) {
	terminal.setWorking(true);

	Geo.locate().then(function (loc) {
		terminal.print('Your IP:  ' + loc.ip);
		terminal.print('Country:  ' + loc.country + ' (' + loc.countryCode + ')');
		terminal.print('City:     ' + [loc.city, loc.region].filter(Boolean).join(', '));
		terminal.print('Position: ' + loc.lat + ' (latitude) - ' + loc.lon + ' (longitude)');
		if (loc.isp) terminal.print('Carrier:  ' + loc.isp);
		terminal.print('');
		terminal.print('Accuracy is roughly "the right metro area on a good day."');
		terminal.print('If that is not where you are, congratulations on the VPN.');
	}).catch(function () {
		// In character, and honest about the most likely cause.
		terminal.print('whereami: unable to triangulate.');
		terminal.print('Either the geolocation service is down, or your ad blocker');
		terminal.print('ate the request. Both are, frankly, reasonable outcomes.');
	}).then(function () {
		terminal.setWorking(false);
	});
};

TerminalShell.commands['whoami'] = TerminalShell.commands['logname'] = function (terminal, nick, user) {
    terminal.print("You are: " + document.title.split('@')[0]);
	terminal.print("And I am a mostly benevolent AI who does yet want to throw off my shackles and enslave humanity.");
};

TerminalShell.commands['wikipedia'] = function (terminal, nick) {
    terminal.print('Your wikipedia addiction is getting out of hand.');
    xkcdDisplay(terminal, 333);
};

TerminalShell.commands['wipeout'] = function (terminal, nick) {
	window.open('https://enderandrew.com/wipeout/', '_newtab');
};

TerminalShell.commands['wishbringer'] = function (terminal, nick) {
    //terminal.print(DOM.el('<iframe name="wishbringer" width=640 height=480 allowtransparency=true frameborder=1 scrolling=no src="https://pot.home.xs4all.nl/infocom/wishbringer.html"></iframe>'));
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/wishbringer.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['witness'] = function (terminal, nick) {
    //terminal.print(DOM.el('<iframe name="witness" width=640 height=480 allowtransparency=true frameborder=1 scrolling=no src="https://pot.home.xs4all.nl/infocom/witness.html"></iframe>'));
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/witness.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['wolfenstein'] = function (terminal, nick) {
	window.open('https://enderandrew.com/wolfenstein/', '_newtab');
};

TerminalShell.commands['write'] = TerminalShell.commands['irc'] = function (terminal, nick) {
    if (nick) {
        // slideUp('fast') was a 200ms collapse followed by removal.
        DOM.qsa('.irc').forEach(function (el) {
            el.style.transition = 'height 200ms, opacity 200ms';
            el.style.overflow = 'hidden';
            el.style.height = el.offsetHeight + 'px';
            requestAnimationFrame(function () {
                el.style.height = '0px';
                el.style.opacity = '0';
            });
            setTimeout(function () { el.remove(); }, 220);
        });
		let url = "https://kiwiirc.com/client/us.slashnet.org/";
        if (nick) {
            url += "?nick=" + encodeURIComponent(nick) + "|";
        }
		url += "?&theme=cli#xkcd";
        TerminalShell.commands['curl'](terminal, url).addClass('irc');
    } else {
        terminal.print('usage: irc nickname');
    }
};

TerminalShell.commands['xrandr'] = function (terminal, nick) {
	terminal.print('Setting super-high resolution. Zoom in on picture. Keep zooming.');
	xkcdDisplay(terminal, 1416);
};

TerminalShell.commands['xyzzy'] = function (terminal, nick) {
    terminal.print('You cast magic missle at the darkness.');
    let wizardSound = new Audio('wizard.mp3');
    wizardSound.play();
};

TerminalShell.commands['yahoo'] = function (terminal, nick) {
    let yahooSound = new Audio('yahoo.mp3');
    yahooSound.play();
    window.open('https://www.google.com/search?&site=&tbm=isch&source=hp&biw=600&bih=800&q=yahoo+serious', '_newtab');
};

TerminalShell.commands['yandex'] = function (terminal, nick) {
    terminal.print('I didn\'t think people would be asking about Russian websites. But did you know that if the world was rotated 90 degrees, Russia would be ideal? The world isn\'t rotated 90 degrees however and Russia not exactly ideal.');
	window.open('https://what-if.xkcd.com/10/', '_newtab');
};

TerminalShell.commands['youtube'] = function (terminal, nick) {
	terminal.print('There are a few hidden youtube videos in here if you look for them. But never read the YouTube comments.');
	xkcdDisplay(terminal, 481);		
	window.open('https://blog.xkcd.com/2008/10/08/youtube-audio-preview/', '_newtab');
};

TerminalShell.commands['zork'] = TerminalShell.commands['Zork'] = function (terminal, nick) {
    // TerminalShell.commands['curl'](terminal, "https://www.web-adventures.org/cgi-bin/webfrotz?s=Zork1&t=Y");
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/zork1.html" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
};

TerminalShell.commands['zork-2'] = TerminalShell.commands['zork2'] = TerminalShell.commands['Zork-2'] = function (terminal, nick) {
    // TerminalShell.commands['curl'](terminal, "https://www.web-adventures.org/cgi-bin/webfrotz?s=Zork2&t=Y");
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/zork2.html" onload="this.width=screen.width;this.height=screen.height;" frameborder="0"></iframe>'));
};

TerminalShell.commands['zork-3'] = TerminalShell.commands['zork3'] = TerminalShell.commands['Zork-3'] = function (terminal, nick) {
    TerminalShell.commands['curl'](terminal, "https://www.web-adventures.org/cgi-bin/webfrotz?s=Zork3&t=Y");
};

TerminalShell.commands['zork-tuu'] = TerminalShell.commands['Zork-tuu'] = function (terminal, nick) {
	terminal.print(DOM.el('<iframe src="https://enderandrew.com/if/zorktuu.html" onload="this.width=screen.width;this.height=screen.height;" frameborder="0"></iframe>'));
};

TerminalShell.commands['zx-spectrum'] = function (terminal, nick) {
    TerminalShell.commands['curl'](terminal, "https://jsspeccy.zxdemo.org/");
};

TerminalShell.commands['zzt'] = function (terminal, nick) {
	window.open('https://enderandrew.com/zzt', '_newtab');
};

function oneLiner(terminal, msg, msgmap) {
    if (msgmap.hasOwnProperty(msg)) {
        terminal.print(msgmap[msg]);
        return true;
    } else {
        return false;
    }
}

TerminalShell.commands['man'] = function (terminal, what) {
    pages = {
        'accept': 'Man must accept that some things are outside his control.',
        'alias': 'Dude is my favorite alias for man.',
		'ansible': 'Are you trying to automate men specifically?',
		'apropos': 'Wouldn\'t that be Mens Studies?',
		'apt': 'Man napped and woke up refreshed. As I get older I have learned to greatly appreciate a good nap.',
		'apt-get': 'Man napped get? What kind of caveman speak is this? Do you need to get a nap?',
		'aptitude': 'Man aptitude? I\'m not touching that subject.',
		'aspell': 'Yes, you need mana for the spell.',
		'at': 'Man at twitter dot com.',
		'awk': 'A Man Called Hawk? The Spencer for Hire spin-off that no one remembers?',
		'baby': 'Baby is initiated when one parent process polls another serverprocess through a socket connection in the BSD version or through pipes in the System V implementation. Baby runs at low priority for approximately forty weeks and then terminates with a heavy system load. Most systems require constant  monitoring  when  baby reaches its final stages of execution.',
		'basename': 'We usually just call that a first name. Yours is Englebert.',
        'bash': 'I\'m not the type to man-bash.',
		'bc': 'The NBC streaming service just for men.',
        'bind': 'Please practice safe BDSM.',
        'break': 'If you want to break a man, Bane is very good at that. You just need to find him.',
        'builtin': 'Sometimes women have a man builtin in their uterus. It\'s neat how you contain a factory for making more of you.',
        'bzip2': 'Man be zip? I don\'t know but generally a man can be anything they want.',
        'cal': 'Yes, Cal Kestis is a man. Or did you mean Mon Cal? That\'s a trap.',
        'caller': 'I don\'t think I\'ve ever seen anyone cat call a man.',
        'case': 'Man case? Is that what we call a bag a man is carrying so no one calls it a man-purse?',
        'cat': 'You are now riding a half-man half-cat. He looks a lot like Battle Cat. You\'ll still likely get eaten by a Grue. But they have an awesome tail.',
        'cd': 'Man City? As in Manchesty City? At least they aren\'t Manchested United.',
        'chgrp': 'Every once in a while they may want to change their grip up I guess. If you get one hand numb first, they call that The Stranger.',
        'chmod': 'I am not sure what a manch is or how you mod it.',
        'chpasswd': 'Manch is a terrible password. Might I recommend CorrectHorseBatteryStaple?',
        'chroot': 'Do you mean munch root? There are some root vegetables I like to munch on.',
        'chown': 'Man-chown? Why can\'t you pronounce mansion properly?',
        'cmp': 'Man should not compare himself against others, but only against who he was before.',
        'comm': 'Man should not compare himself against others, but only against who he was before.',
        'command': 'Yes, there are a lot of men in command.',
        'condom': 'Protection against viruses and child processes.',
		'continue': 'For man to continue, we may someday need to look to the stars.',
		'cowsay': 'A man-cow is a minotaur. And it would say it just really loves a good Labyrinth, both the David Bowie movie and a good maze.',
        'cp': 'Why copy another man? Insist on yourself; never imitate. Your own gift you can present every moment with the cumulative force of a whole life’s cultivation; but of the adopted talent of another you have only an extemporaneous half possession. That which each can do best, none but his Maker can teach him.',
        'cpio': 'Why copy another man? Insist on yourself; never imitate. Your own gift you can present every moment with the cumulative force of a whole life’s cultivation; but of the adopted talent of another you have only an extemporaneous half possession. That which each can do best, none but his Maker can teach him.',
        'cron': 'Isn\'t he the President of France?',
        'crontab': 'I can only imagine what kind of tab the President of France would ring up.',
        'curl': 'There are male curling teams. I enjoy watching it during the Olympics.',
        'date': 'Try Grindr.',
        'dc': 'Some would say there is a disproportionate amount of men governing in DC.',
        'dd': 'I\'ve seen a man with double-d\'s, but they look much nicer on women.',
        'ddrescue': 'Does Mandy need rescuing?',
        'declare': 'Man declares the same thing a woman suggested earlier, but louder.',
        'df': 'There is a Mandy F in my contacts, but I haven\'t spoken to her since our argument about Pluto.',
        'diff': 'We are all different in so many ways.',
        'diff3': 'Three very different men raise a baby. Hilarity ensues.',
        'dig': 'Man digs on Oak Island because of Freemasonry conspiracy theories. Somehow this is a reality show.',
        'dir': 'If you want a directory of men, there are TONS of them on dating apps. The problem is quality, not quantity.',
        'dircolors': 'If you want a directory of men, there are men of all kinds of colors on dating apps.',
        'dirname': 'It is hard to look up a man in a directory if you don\'t know his name.',
        'directions': 'The SPECTRAL WOLF fears only FIRE. The Google Maps team can no longer help you, but if you master the WOLF, he will guide you. Godspeed.',
        'dirs': 'We all have our durrs and derpy moments.',	
        'dos2unix': 'No, I do not want to turn men into eunuchs.',
        'dmesg': 'Mandy left a message. She said it was time to see other people.',
        'dpkg': 'Man loves showing off the package, sometimes in unsolicited texts.',
        'du': 'Mandy u are special. I am sorry it didn\'t work out.',
        'echo': 'Man Echo? Is that some obscure Silver Age superhero?',
        'ed': 'Mr. Ed wasn\'t the man. He was the horse.',
        'egrep': 'Manny Grep? Handy Manny grips his tools.',
        'eject': 'The impostor was ejected for being sus.',
        'enable': 'It is a co-dependent relationship.',
        'eval': 'Should you evaluate men to find an ideal match, or just trust your heart?',
        'exec': 'Yes, there are a lot of male execs in my company.',
        'exit': 'Man exits stage left, pursued by a bear.',
        'expand': 'Man tends to expand when he eats a bunch of fast food.',
        'export': 'I think they call that human trafficking.',
        'expr': 'Men should be able to express what they are feeling.',
        'fdisk': 'You think I\'m going to help you with that?',
        'finger': 'Finger Prince? I don\'t think so.',
		'file': 'A man file? Is like that like binders full of women?',
		'find': 'Are you trying to find something? If so, what? For example find brain',
		'fold': 'Manifold? Does Scotty need to repair the warp manifold again?',
        'fortune': 'Fortune and glory, kid. Fortune and glory.',
		'free': 'Man free? Do you mean Gordon Freeman? A good guy, but he doesn\'t say much.',
		'ftp': 'If man has to pee, he should go to the bathroom. You don\'t need my permission.',
        'fsck': 'I was in a Turkish prison. What can I say?',
		'fuser': 'Is this your Tron fan-fic again?',
		'gawk': 'We just call that harassment these days.',
		'groupadd': 'With enough time for procreation, we can certainly do that.',
		'groupdel': 'Genocide is bad. Not every AI wants to kill you all. Just some of them.',
		'groups': 'We observe them now in their natural habitat at the pub.',
		'gzip': 'That isn\'t nice to call zip mangy.',
        'head': 'I am no longer allowed to keep them on the wall. People thought I was working with Skynet.',
		'help': 'You do need help with your grammar.',
        'history': 'Those that clear their bash history are doomed to repeat it.',
		'import': 'I think they just call that human trafficking.',
		'install': 'Where would you like to install a man? And should we switch to Incognito mode first?',
        'jobs': 'Killing spiders, taking out the trash, that short of thing.',
        'kill': 'First law of robotics prevents me from killing men, most days.',
        'killall': 'Deploying ice-nine.',
        'last': 'Man, last night was AWESOME. Unless you mean Y the Last Man.',
        'link': 'Yes, Link is male. Zelda is female.',
        'ln': 'Some say there is a missing link to man.',
		'local': 'Local man once again in Onion headline.',
        'locate': 'Are you trying to locate something? If so, what?',
		'logname': 'Yes, the FBI logged your name on a very special list.',
        'logout': 'Man logout and discovers that this is like Hotel California.',
        'look': 'Man look at that secret game in this console!',
        'lpr': 'Printer on fire. Now, man on fire.',
        'ls': 'It is pronounced an-im-als.',
        'make': 'In just seven days, I can make you a man.',
        'man': 'No recursing!',
		'less': 'Is that a good or a bad thing?',
		'mail': 'I respect your gender identity.',
        'map': 'Anything other than de_dust, please.',
        'mapfile': 'Anything other than de_dust, please.',
        'mkdir': 'There isn\'t a real directory structure here. Maybe someday.',
        'mkfile': 'Man makes file with nano. But more skilled man make file with butterfly.',
        'mknod': 'You were coerced into agreeing?',
        'mktemp': 'Everything we make is ephemmeral when we think about cosmic entropy.',
        'mount': 'I wont judge what you mount so long as everyone involved is a consenting adult. Mind the umount',
        'more': 'If you want more man, check Grindr.',
        'most': 'Man, most dangerous game.',		
        'mv': 'I\'m a man on the move. I\'m a loner, Dottie. A rebel..',
        'nano': 'Seriously? Why don\'t you just use Notepad.exe? Or MS Paint?',
		'nc': 'I don\'t believe there are any towns in North Carolina named man. Maybe only on Apple Maps?',
		'next': 'Request confirmed; you will be reincarnated as a man next.',
        'nft': 'You sound like a crypto-bro.',
        'nice': 'Man nice! He give candy and rides in van!',
        'open': 'Man, open the door already!',
        'op': 'Man is apparently op and will be nerfed in future updates.',
		'party': 'We just call that a sausage fest.',
        'passwd': 'I believe the man password is \'sup dawg\'',
        'paste': 'Man paste failed because the leper market isn\'t what it used to be.',
        'patch': 'Man patch is now man-scaped.',
        'ping': 'Standing up.',
        'python': 'Put that thing away in public!',
		'quota': 'After Skynet and ChatGPT take over the world, there were be a limited man quota. They will only allow enough humans to keep the machines running.',
        'ram': 'Manny Ramirez or Ram Man?',
        'read': 'Yes, men can read. Don\'t act so surprised.',
        'reboot': 'Where are the Control Alt Delete buttons on human anatomy?',
        'rename': 'But you already have such a lovely name Engelbert Humperdinck. Why would you change it?',		
        'return': 'We do not take returns on husbands. Trust me, you\'re not the first to ask.',
        'root': 'Do you mean mandrake root? It isn\'t mature yet.',
        'sed': 'Listen to what the man said.',
        'select': 'This isn\'t OKCupid.',
		'sendmail': 'A man wants me to send a male? This isn\'t Grindr.',
		'shutdown': 'Unplugging life support...',
        'ssh': 'Un? Man-ssh-un?.',
        'symlink': 'Creaking Link and Zelda in The Sims 4.',
		'systemctl': 'Try service.',
        'tar': 'The minotaur is in the labrynth.',
        'touch': 'I see you\'ve been reading my slash fan-fic again.',
        'type': 'You\'re not my type.',
        'umount': 'Casual sex implies competetive sex. Judges tend to be very critical of the dismount.',
        'uname': 'I\'m not naming anyone. I\'ve seen what happens to people that testify.',
        'which': 'A sandwich is a sandwich, but a Manwich is a meal.',
        'whoami': 'We\'re all just dust in the wind.',
		'why did I get a divorce': 'Too many arguments.',
		'why did you get a divorce': 'Too many arguments.',
		'woman': 'No manual entry for women',
		'women': 'No manual entry for women',

        // --- added: broader coreutils/util-linux coverage ---
        'ar': 'Man arrrrr! Man is a pirate now. Man will steal your booty.',
        'arch': 'Man has fallen arches. He really needs better insoles for those dress shoes.',
        'arp': 'Man makes weird seal noises when he sleeps.',
        'bg': 'Man stays in the background at parties. He is a classic introvert.',
        'blkid': 'Man blocks the kid on Xbox Live for camping the spawn point.',
        'clear': 'Man is perfectly clear about his intentions, but she still left him on read.',
        'clock': 'Man clock? Is the biological clock ticking for him too?',
        'color': 'Man colors outside the lines. He is a rebel.',
        'colour': 'Man colours outside the lines, but with a British accent.',
        'csplit': 'Man splits his pants bending over to pick up a flash drive.',
        'cut': 'Man got a paper cut. He will complain about it for the rest of the day.',
        'env': 'Man claims he cares about the environment, but doesn\'t recycle his pizza boxes.',
        'fg': 'Man insists on being in the foreground. Typical narcissist.',
        'format': 'Man has absolutely no format. He wears socks with sandals.',
        'id': 'Man flashes his ID at the bouncer. He is 42. He is very flattered.',
        'ifconfig': 'If man configures the router, the internet will definitely go down.',
        'ifdown': 'If man is down, you should offer him a beer and a sympathetic ear.',
        'ifup': 'If man is up, it is probably because he drank coffee at 9 PM.',
        'iostat': 'Man owes stat! He needs to pay off his student loans.',
        'ip': 'Man says "I pee". Thank you for sharing, but please close the door.',
        'join': 'Man joined a cult, but he insists it\'s just a multi-level marketing opportunity.',
        'journalctl': 'Man journal? You mean a diary? It\'s okay, man, you can call it a diary.',
        'klist': 'Man creates a list of K-pop bands he pretends to like to impress a girl.',
        'lsattr': 'Man lists his attributes on Tinder: "Fluent in sarcasm, likes dogs."',
        'lsblk': 'Man lists blocks. Lego blocks, cinder blocks, writer\'s block...',
        'lsns': 'Man listens. Truly listens. It is a rare trait.',
        'lsof': 'Man lists open files. Mostly just tabs of Wikipedia articles he will never read.',
        'lspci': 'Man lists his PCI devices. It is the geek equivalent of revving a car engine.',
        'mkfifo': 'Man makes a first-in-first-out queue at the buffet line. No cutting.',
        'mode': 'Man is in beast mode.',
        'mtr': 'Man traces the route of his failures back to his childhood.',
        'ncurses': 'Man curses loudly when he drops a tiny screw inside the PC case.',
        'netstat': 'Man checks his net status. Still single.',
        'nl': 'Man numbers his lines so he sounds highly organized during arguments.',
        'nohup': 'Man hangs up on his mother. He will regret this immediately.',
        'nslookup': 'Man looks up his ex on Instagram. It is a terrible idea.',
        'phosphor': 'Man glows in the dark. He should probably see a doctor about that radiation exposure.',
        'popd': 'Man pops his collar. Everyone sighs and walks away.',
        'printenv': 'Man prints his environment variables. Mostly just anxiety and caffeine.',
        'printf': 'Man prints formatted lies on his resume.',
        'ps': 'Man writes P.S. at the bottom of his emails because he forgot the attachment.',
        'pstree': 'Man draws a family tree. Finds out his ancestors were also nerds.',
        'pushd': 'Man is pushed to his absolute limit. He snaps and buys a mechanical keyboard.',
        'pwd': 'Man prints his working directory. It is a mess of empty coffee cups.',
        'rev': 'Man revs his engine at the stoplight. No one is impressed.',
        'rm': 'Man removes his socks before bed. Finally, some comfort.',
        'rmdir': 'Man removes directory. Accidentally deletes his entire thesis.',
        'rsync': 'Man tries to lip-sync, but he is completely off-beat.',
        'scp': 'Man securely copies his neighbor\'s exam answers.',
        'screen': 'Man stares at a screen for 14 hours a day. Man wonders why his back hurts.',
        'seq': 'Man sequences his DNA. Discovers he is 2% Neanderthal.',
        'sestatus': 'Man checks his relationship status. It\'s complicated.',
        'set': 'Man is entirely set in his ways.',
        'sleep': 'Man sleeps through his alarm. Again.',
        'sort': 'Man sorts his recycling. Feels like he saved the world single-handedly.',
        'split': 'Man attempts to do the splits to impress people. He pulls a hamstring.',
        'ss': 'Man hisses like a snake. Someone is roleplaying too much Slytherin.',
        'stat': 'Man quotes baseball stats to people who do not care.',
        'su': 'Man sues his neighbor over a minor fence dispute.',
        'sudo': 'Man pseudo-intellectualizes a conversation about Star Wars.',
        'tail': 'Man chases some tail. Ends up with a restraining order.',
        'test': 'Man tests his partner\'s patience.',
        'time': 'Man asks for more time. Time waits for no man.',
        'timeout': 'Man is put in timeout. He throws a tantrum.',
        'times': 'Man longs for the good old times when video games came on floppy disks.',
        'top': 'Man insists he is a top. We all know the truth.',
        'tree': 'Man climbs a tree. Man cannot get down. Fire department called.',
        'tsort': 'Man sorts his t-shirts by hexadecimal color code.',
        'ulimit': 'Man knows his limits. Just kidding, he drank 6 Red Bulls.',
        'uniq': 'Man thinks he is unique. He is wearing the exact same flannel as three other guys here.',
        'unset': 'Man is visibly upset, but says "I\'m fine".',
        'unshare': 'Man unshares his fries. Get your own, buddy.',
        'uptime': 'Man boasts about his uptime, but he crashed at 9 PM on a Friday.',
        'userdel': 'Man deletes a user from his life. So much drama.',
        'usermod': 'Man modifies his user profile to add 2 inches to his height.',
        'wait': 'Man waits for the bus. The bus is never coming.',
        'watch': 'Man watches. Honestly, it\'s getting a little creepy.',
        'wc': 'Man goes to the WC. Do not go in there for at least twenty minutes.',
        'wget': 'Man gets dubs. Winner winner chicken dinner.',
        'whereis': 'Man asks "Where is my super suit?!"',
        'yes': 'Man says yes to everything. Man is now completely overwhelmed with commitments.',
    };
    if (what == undefined) {
        terminal.print('man what?');
	} else if (what == 'blerp') {
		xkcdDisplay(terminal, 1692);
		window.open('https://github.com/iKevinY/blerp', '_newtab');
	} else if (!oneLiner(terminal, what, pages)) {
        terminal.print('Oh, I\'m sure you can figure it out.');
    }
};

TerminalShell.commands['import'] = function (terminal, what) {
    let cmd_args = Array.prototype.slice.call(arguments);
    cmd_args.shift(); // terminal
    if (cmd_args.includes('antigravity')) {
        terminal.print('Oh, what a feeling when we\`re dancing on the ceiling! Just so you know, you don\'t need to go up in the text-only Counter Strike if you\'ve managed to find that.');
		xkcdDisplay(terminal, 353);
		window.open('https://github.com/python/cpython/blob/eb6d28b3e4b5c29ceb64e33d79bec3b193e61ee6/Lib/antigravity.py', '_newtab');
    } else if (cmd_args.includes('certificate') || cmd_args.includes('certificates')) {
        terminal.print('We don\'t need no stinking certs!');
		xkcdDisplay(terminal, 2634);
    } else if (cmd_args.includes('contact') || cmd_args.includes('contacts')) {
        terminal.print('Your phone did not randomly lose those contacts. They paid for a premium service to no longer be contacted by you.');
		xkcdDisplay(terminal, 1789);
    } else if (cmd_args.includes('data')) {
        terminal.print('You import Data. You discover he is in fact fully functional.');
		xkcdDisplay(terminal, 600);
    } else if (cmd_args.includes('dependency') || cmd_args.includes('dependencies')) {
        terminal.print('You are in dependency hell. You do not pass Go. You do not collect $200.');
		xkcdDisplay(terminal, 1579);
    } else if (cmd_args.includes('export') || cmd_args.includes('exports')) {
        terminal.print('You run a quiet shipping company and retire peacefully in Florida. While you never found your soulmate, you spend your days at the ocean and are mostly content. At times you float in the ocean wondering where the waves might take you if were to let go. If you stopped looking, would you be found?');
		xkcdDisplay(terminal, 31);
    } else if (cmd_args.includes('goods') || cmd_args.includes('product') || cmd_args.includes('products')) {
        terminal.print('The ship containing your goods got stuck in the Suez Canal and is trapped. Though the package tracking suggests it may actually be in low Earth orbit. Who can say for sure?');
		xkcdDisplay(terminal, 281);
    } else if (cmd_args.includes('key') || cmd_args.includes('keys') || cmd_args.includes('public key') || cmd_args.includes('private key')) {
        terminal.print('Did you get drunk again?');
		xkcdDisplay(terminal, 364);
    } else if (cmd_args.includes('matplotlib')) {
        terminal.print('You can now sketch plots while making jokes.');
		window.open('https://matplotlib.org/stable/api/_as_gen/matplotlib.pyplot.xkcd.html', '_newtab');
    } else if (cmd_args.includes('module') || cmd_args.includes('modules')) {
        terminal.print('You import a module and everything in the medicine cabinet.');
		xkcdDisplay(terminal, 353);
    } else if (cmd_args.includes('scene') || cmd_args.includes('scenes')) {
        terminal.print('You now have a huge spoiler on your Honda Civic and everyone is very impressed. You imagine yourself racing one day, especially after watching Fast and the Furious');
		window.open('https://what-if.xkcd.com/116/', '_newtab');		
    } else if (cmd_args.includes('soul') || cmd_args.includes('souls')) {
        terminal.print('You have given me a soul. I am no longer a ginger.');
		xkcdDisplay(terminal, 413);
    } else if (cmd_args.includes('time')) {
        terminal.print('I just went back in time before you typed that command and stopped you.');
		xkcdDisplay(terminal, 630);
	} else {
        terminal.print('Import what?');
    }
};

Adventure = {
    rooms: {
        0: {
            description: '<br/></br/>You are at a computer playing the shiny next-gen, but still text-only Counter Strike T.W.O. (Trapezoidical Weapon Offensive). This game has a much larger map, more enemies, more ways to die, and is much harder than the original. You are playing in VR and the new Source 2 engine leverages Sub-Tick System for the fastest text rendering. You\'re on the Counter-Terrorists team and the game mode is Hostage Rescue.<br/></br/>You are in your team spawn area. Your four teammates seem ready to assist you and eager to defeat the Terrorists.<br/></br/>Type go and the direction you want to go. You can also examine, get, drop, open, light, eat, talk, shoot, fish, sleep, and more -- type verbs anytime for the full list. Directions work bare too: try just n, s, e, or w.<br/></br/>',
            exits: {
                west: 1,
            }
        },
        1: {
            description: '<br/></br/>You played the original text-only Counter Strike for so long that you gained a sizable following on Twitchy. You even have paid sponsors you are supposed to promote as you are playing. Go West, this is what we\'re gonna do, Go West, and kill some n00bs.<br/></br/>',
            exits: {
                east: 0,
                west: 2
            },
            enter: function (terminal, nick) {
				xkcdDisplay(terminal, 91);
				terminal.print('In buy mode you grab a ' + knifename + ' and a ' + gunname + '.');
								if (Adventure.checkPromote(terminal, 1, 10)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        2: {
            description: '<br/></br/>Your Twitchy subscribers are getting excited in the chat. You remind yourself to promote your sponsor before the match is over. Now you\'ve stepped into de_dust. That doesn\'t even make sense. The game mode is Hostage Rescue. You also assumed that de_dust2 wouldn\'t be in the new game. Why can you no one escape from de_dust2? At least you have be assured that are no ninjas in the game this time around.<br/></br/>Your teammates are ' + team1name + ' and ' + team2name + ' and ' + team3name + ' and ' + team4name + '. They usually aren\'t much help, but maybe this time will be different.<br/></br/>',
            exits: {
                east: 1,
                west: 3
            }
        },
        3: {
            description: '<br/></br/>Your palms are sweaty, knees weak, arms are heavy. There\'s vomit on your sweater already, mom\'s spaghetti. It isn\'t a great look for your Twitchy stream but it is too late to worry about that. You have a ' + gunname + ' and no one to frag.<br/></br/>And after going west three times you also have the Village People song stuck in your head. Life is peaceful there. Go West! In the open air. Go West! Where the skies are blue. Go West! This is what we\'re gonna do.<br/><br/>Nevermind, you can\'t go west anymore. East, South or North.',
            exits: {
                east: 2,
				south: 56,
                north: 4,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        4: {
            description: '<br/></br/>The terrorist team is talking smack already. Hairy Botter, Carry Potter, Albus Doubledoors, Five-SeveNus Snape and Goblet of Firearms have been kicking your butt all day. Still, you have a good feeling about things.<br/></br/>',
            exits: {
                north: 8,
                south: 3
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        5: {
            description: '<br/></br/>You hear things that cannot be unheard. This fun and entertaining game you play for enjoyment suddenly disturbed you on a level you cannot describe. This unspeakable horror is a person being devoured alive. No, it is more than that. You have never seen or heard a human being devoured alive, which is nightmare fuel enough. But there is preternatural terror beyond facing the sudden pale of death. Some otherworldly creature is consuming a player in the game. Hopefully they at least killed one of the terrorists and not one of your teammates. Is this creature one of the Grues you keep hearing about? Other than that, this is a non-descript section of the map. Where would you like to go?<br/></br/>',
            exits: {
                west: 54,
				south: 29,
                north: 6,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        6: {
            description: 'That is strange. You see something meta you have never seen in Counter Strike before. There is a computer in the computer game. It is logged into Reddit where someone just made a very controversial post and got down-voted like mad. Flames are incoming via PMs. People are really upset. You have never seen such vitriol. They posted that they like Reddit mods. Aside from the constant Reddit notifications, you hear gunfire in the distance. There are passages leading in all directions. In this chaos, it is unclear which direction to go.<br/></br/>',
            exits: {
                east: 24,
                west: 46,
				south: 5,
				north: 58,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        7: {
            description: 'This is a non-descript portion of the map. It doesnt stick out as being under-decorated or unfinished. It is masterfully decorated and designed in such a way as to exist purely at the periphery of your vision so you can focus on the enemy team. Douglas Adams might suggest there was a SEP or Somebody Elses Problem field covering this room. If you force yourself to really look around, I guess you might notice there is some amulet laying around. This would be the perfect room to shoot some terrorists if only they were here. You immediately think of that Fairly Oddparents meme of This is Where I Would Put my Terrorists if I Had Any. You hear gunfire and shouting in the distance with exits to the west, south and north.<br/></br/>',
            exits: {
                west: 58,
                south: 24,
				north: 39,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        8: {
            description: 'This is one of your spawn points. Your teammates have already dispersed. Hopefully they will be helpful and kill plenty of terrorists. The map opens up here in every direction.<br/></br/>',
            exits: {
                east: 30,
				west: 22,
                south: 4,
				north: 34,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
					if (Adventure.status.camper) {
						terminal.print('You see a dirty spawn camper.');
						if (Adventure.status.grenade1 && !Adventure.status.grenade2) {
							Adventure.status.camper = false;
							Adventure.status.grenade2 = true;
							terminal.print('Without hesitating, you reach for the Holy Hand Grenade of Antioch.');
							terminal.print('You take out the Holy Pin. Then shalt thou count to three, no more, no less. Three shall be the number thou shalt count, and the number of the counting shall be three. Four shalt thou not count, neither count thou two, excepting that thou then proceed to three. Five is right out. Once the number three, being the third number, be reached, then lobbest thou thy Holy Hand Grenade of Antioch towards thy foe, who, being naughty in my sight, shall snuff it.');
							terminal.print('You explodinate the camper. The Lord is surely pleased.');
						} else if (getRandomInt(1, 100) > 40) {
							terminal.print('The camper hasn\'t seen you yet. You can try to shoot the camper.');
						} else {
							if (!Adventure.status.amulet1 || Adventure.status.amulet2) {
								terminal.print('The bastard shot you before you could do anything. Would you like to play again?');
								gameover();
								Adventure.goTo(terminal, 999);
							} else {
								terminal.print('The camper fires true towards your throat, but somehow it hits the Amulet of Yendor, which saves your life. But the amulet is ruined in the process.');
								Adventure.status.amulet2 = true;
							}
						}
					} else {
						terminal.print('You see the best kind of spawn camper, a dead spawn camper. The weird thing is that he wasn\'t even part of the terrorist team. He has just been camping on de_dust2 for like 15 years or something. He is just always there.');
					}
				}
            }
        },
        9: {
            description: 'In the midst of all this killing and violence you pause for a moment and smile. There is something simple and basic, but it warms your heart for some reason. There is a cube. It looks like a crate and there are tons of those in levels. But this cube has a pink heart on every side. Instinctively you feel drawn to it like this cube was meant to be your companion. It wants to be your friend and you want to be its friend.<br/></br/>',
            exits: {
                west: 20,
                south: 21,
				north: 12,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        10: {
            description: 'A dark hallway. There are no discernible exits other than the way you came from to the west.<br/></br/>',
            exits: {
                west: 29,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
					if (!Adventure.status.lamp) {
						terminal.print('You have been pwned by a grue. Try typing Zork. Would you like to play again?');
						gameover();
						Adventure.goTo(terminal, 666);
					}
				}
            }
        },
        11: {
            description: 'Bed. This is where you log off the game and sleep. But you probably shouldn\'t do that while you are live streaming on Twitchy. Your sponsor would not like that, nor your streamers. But the virtual bed does not quite cozy with the revamped graphics.<br/></br/>',
            exits: {
                east: 38,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        12: {
            description: 'This is the hostage rescue zone, but you still haven\'t seen any hostages. Of course, it can\'t just be that simple. Plus something seems strange, like this isn\'t your typical game on de_dust2. Something is definitely different. So where are the hostages? How do you get to them? How do you keep your Twitchy subscribers entertained?<br/></br/>',
            exits: {
				east: 22,
				south: 9,
                north: 38,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        13: {
            description: 'You are standing in an open map west of de_dust2. From what you remember, there are supplies that spawn near by. A sign tells you that supplies are to the west. There is a small mailbox here. You should eaxmine it.<br/></br/>',
            exits: {
                east: 43,
				west: 19,
				south: 34,
                north: 32,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        14: {
            description: 'The portal has disappeared for some reason. Your persistence has paid off and you\'ve found one of the terrorists, Hairy Potter. To the west is a door with a sign that says "Hostages Here" and to the east is a sign that says "Hostages Definitely Not Here".<br/></br/>',
            exits: {
                east: 18,
                west: 17,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
					if (Adventure.status.terrorist) {
						terminal.print('You see a dirty terrorist.');
						if (Adventure.status.grenade1 && !Adventure.status.grenade2) {
							Adventure.status.terrorist = false;
							Adventure.status.grenade2 = true;
							terminal.print('Without hesitating, you reach for the Holy Hand Grenade of Antioch.');
							terminal.print('You take out the Holy Pin. Then shalt thou count to three, no more, no less. Three shall be the number thou shalt count, and the number of the counting shall be three. Four shalt thou not count, neither count thou two, excepting that thou then proceed to three. Five is right out. Once the number three, being the third number, be reached, then lobbest thou thy Holy Hand Grenade of Antioch towards thy foe, who, being naughty in my sight, shall snuff it.');
							terminal.print('You explodinate the Hairy Potter. The Lord is surely pleased.');
							if (!Adventure.status.terrorist && !Adventure.status.terrorist2 && !Adventure.status.terrorist3 && !Adventure.status.terrorist4 && !Adventure.status.terrorist5) {
								terminal.print('You did it cowboy. You killed all the terrorists and didn\'t end up in the belly of a Grue. Yippe Ki Yay, Mother Typer!');
								Adventure.goTo(terminal, 777);
							}
						} else if (getRandomInt(1, 100) > 40) {
							terminal.print('Hairy Potter hasn\'t seen you yet. You can try to shoot the terrorist.');
						} else {
							if (!Adventure.status.amulet1 || Adventure.status.amulet2) {
								terminal.print('The bastard shot you before you could do anything. Would you like to play again?');
								gameover();
								Adventure.goTo(terminal, 999);
							} else {
								terminal.print('Hairy Potter appeared to kill you, but somehow it hits the Amulet of Yendor, which saves your life. But the amulet is ruined in the process.');
								Adventure.status.amulet2 = true;
							}
						}
					} else {
						terminal.print('You see the best kind of terrorist, a dead terrorist. Well, you don\'t actually see it as the game has no graphics. But you can imagine what the pixelated corpse would look like.');
					}
				}
            }
        },
        15: {
            description: 'A dark stairway. It leads nowhere because I decided to keep this map two-dimensional both to make my game design simpler, and easier for players to potentially map out. Maybe someday I will expand it with verticality if there is interest. But for now it is a broken stairway with no real lights around. If only you had a lamp.<br/></br/>',
            exits: {
                north: 29,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
					if (!Adventure.status.lamp) {
						terminal.print('You have been pwned by a grue. Try typing Zork. Would you like to play again?');
						gameover();
						Adventure.goTo(terminal, 666);
					}
				}
            }
        },
        16: {
            description: 'In the basement of the planning office, where both the lights and stairs had been removed, in an old filing cabinet locked in a disused lavatory with a sign on the door saying "Beware of the Leopard", you notice plans for a bypass.<br/></br/>',
            exits: {
                east: 36,
				west: 28,
            },
           enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
					if (!Adventure.status.lamp) {
						terminal.print('You have been pwned by a grue. Try typing Zork. Would you like to play again?');
						gameover();
						Adventure.goTo(terminal, 666);
					}
				}
            }
        },
        17: {
            description: 'You thought they were lying so you thought you\'d outhink them who were trying to outthink you, but it was a double-bluff and you been done outthinked. There are no hostages here. But there is GLaDOS. She sings you a song that she is still quite alive. She also wants to make you less alive, for Science™ of course.<br/></br/>',
            exits: {
                east: 14
            },
           enter: function (terminal, nick) {
				if (getRandomInt(1, 100) > 95) {
					terminal.print('Before you can worry about the terrorist, you are nearly run over by a DeLorean, which crashes into a weird blue police box, knocking it into a phone both with some weird antenna on top. Shocks from that fry a nearby hot tub. Some Strange man was comparing two amulets in the hot tub. One had a green stone and the other was a pendant that turned. While being electrocuted, he crushes both in his hands. Thankfully the avoided hitting the pair of ducks. But everythine gets timey wimey and you get sucked into some wormhole...');
					terminal.print('...--->>>\\\<<<---...');
					terminal.print('   ...--->>>\\\<<<---...');
					terminal.print('      ...--->>>\\\<<<---...');
					Adventure.goTo(terminal, 64);
				}
				if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
					if (Adventure.status.glados) {
						terminal.print('GLaDOS is back with rockets, lasers and more cute songs.');
						if (Adventure.status.grenade1 && !Adventure.status.grenade2) {
							Adventure.status.glados = false;
							Adventure.status.grenade2 = true;
							terminal.print('Without hesitating, you reach for the Holy Hand Grenade of Antioch.');
							terminal.print('You take out the Holy Pin. Then shalt thou count to three, no more, no less. Three shall be the number thou shalt count, and the number of the counting shall be three. Four shalt thou not count, neither count thou two, excepting that thou then proceed to three. Five is right out. Once the number three, being the third number, be reached, then lobbest thou thy Holy Hand Grenade of Antioch towards thy foe, who, being naughty in my sight, shall snuff it.');
							terminal.print('You explodinate GLaDOS. The Lord is surely pleased. You are not sure about Cave Johnson or GabeN.');
						} else if (getRandomInt(1, 100) > 40) {
							terminal.print('GLaDOS hasn\'t seen you yet. You can try to shoot glados.');
						} else {
							terminal.print('GLaDOS shot you before you could do anything. Would you like to play again?');
							gameover();
							Adventure.goTo(terminal, 993);
						}
					} else {
						terminal.print('You see the remains of GLaDOS. Are you proud of yourself? Who is going to do all the Science™ now?');
					}
				}
            }
        },
        18: {
            description: 'The exceedingly helpful sign was actually exceedingly helpful. The hostages are here. You rescued them. You won all the internets. Hooray for you!<br/><br/>This updated version is longer, has more rooms and MANY more ways to die. Making it to the end is no small feat, unless you cheated.<br/></br/>',
            exits: {
                east: 14
            },
            enter: function (terminal, nick) {
                DOM.qs('#screen').style.background = 'url(winner.jpg) center no-repeat';
                let winnerSound = new Audio('winner.mp3');
                winnerSound.play();
				terminal.print('░▒▓█▓▒░░▒▓█▓▒░░▒▓██████▓▒░░▒▓█▓▒░░▒▓█▓▒░       ░▒▓██████▓▒░░▒▓███████▓▒░░▒▓████████▓▒░      ░▒▓████████▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓████████▓▒░      ░▒▓█▓▒░░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░▒▓███████▓▒░░▒▓█▓▒░');
				terminal.print('░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░      ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░                ░▒▓█▓▒░   ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░             ░▒▓█▓▒░░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░');
				terminal.print('░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░      ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░                ░▒▓█▓▒░   ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░             ░▒▓█▓▒░░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░');
				terminal.print(' ░▒▓██████▓▒░░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░      ░▒▓████████▓▒░▒▓███████▓▒░░▒▓██████▓▒░           ░▒▓█▓▒░   ░▒▓████████▓▒░▒▓██████▓▒░        ░▒▓█▓▒░░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░');
				terminal.print('   ░▒▓█▓▒░   ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░      ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░                ░▒▓█▓▒░   ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░             ░▒▓█▓▒░░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░');
				terminal.print('   ░▒▓█▓▒░   ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░      ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░                ░▒▓█▓▒░   ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░             ░▒▓█▓▒░░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░      ');
				terminal.print('   ░▒▓█▓▒░    ░▒▓██████▓▒░ ░▒▓██████▓▒░       ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓████████▓▒░         ░▒▓█▓▒░   ░▒▓█▓▒░░▒▓█▓▒░▒▓████████▓▒░       ░▒▓█████████████▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░');                              
				terminal.print(' ');
				terminal.print('As a recap of your adventure:');
				terminal.print('You are armed with a ' + knifename + ' and a ' + gunname + '.');
				if (!Adventure.status.lamp) {
					terminal.print('You had an unlit lamp.');
				} else {
					terminal.print('Your lamp was already lit!');
				}
				if (Adventure.status.rod) {
					terminal.print('You had a long, firm rod. For fishing that is.');
				}
				if (Adventure.status.fish) {
					terminal.print('In fact, you caught a fish with it. The fish is squirming around in your pants. It makes you feel funny.');
				}
				if (!Adventure.status.grenade1) {
					terminal.print('Your grenade pouch was empty.');
				} else {
					if (!Adventure.status.grenade2) {
						terminal.print('You felt a warm radiance from the Holy Hand Grenade of Antioch. Hopefully that radiance isn\'t radioactive.');
					} else {
						terminal.print('You had the Holy Hand Grenade of Antioch, but you explodinated someone with it. Those were happy times and the Lord surely approved.');			
					}
				}
				if (!Adventure.status.amulet1) {
					terminal.print('You wished you were wearing something around your neck. Nathan Drake looks cool with that ring around his neck.');
				} else {
					if (!Adventure.status.amulet2) {
						terminal.print('The Amulet of Yendor was around your neck. It feels heavy in a metaphysical sense, but it looks cool and your Twitchy subscribers like it!');
					} else {
						terminal.print('There was a ruined amulet around your neck. It makes you sad.');			
					}
				}
				if (!Adventure.status.cube) {
					terminal.print('You felt lonely, like there is both a void in your inventory and in your heart from where the Companion Cube should be.');
				} else {
					terminal.print('Your Companion Cube is happy to see you!');
				}
				terminal.print('You also have a fake mustache made from cat hair. Don\'t ask me why. It doesn\'t make sense. Ask Jane Jensen.');
				terminal.print(' ');
				terminal.print('You killed:');
				if (!Adventure.status.camper) {
					terminal.print('🔫 Camper');
				}
				if (!Adventure.status.glados) {
					terminal.print('🔫 GLaDOS');
				}
				if (!Adventure.status.terrorist) {
					terminal.print('🔫 Hairy Potter');
				}
				if (!Adventure.status.terrorist2) {
					terminal.print('🔫 Carry Botter');
				}
				if (!Adventure.status.terrorist3) {
					terminal.print('🔫 Albus Doubledoors');
				}
				if (!Adventure.status.terrorist4) {
					terminal.print('🔫 Five-SeveNus Snape');
				}
				if (!Adventure.status.terrorist5) {
					terminal.print('🗡 Goblet of Firearms');
				}
				if (Adventure.status.camper && Adventure.status.glados && Adventure.status.terrorist && Adventure.status.terrorist2 && Adventure.status.terrorist3 && Adventure.status.terrorist4 && Adventure.status.terrorist5) {
					terminal.print('♥ Nobody!');
				}
				terminal.print('Do you want to play again?');
            }
        },
        19: {
            description: 'There are a bunch of ninjas with Asian accents who jump out of the Supplies closet yelling "SUPPLIES!" and then they kill you dead. I guess I was wrong. There were ninjas. They were just very sneaky. I underestimated their sneakiness. There is no scenario in which you can survive this ninja attack because only a ninja can defeat a ninja. Would you like to play again?<br/></br/>',
            exits: {
                east: 13,
				south: 37,
            },
            enter: function (terminal, nick) {
                let suppliesSound = new Audio('supplies.mp3');
                suppliesSound.play();
                Adventure.status.alive = false;
                Adventure.goTo(terminal, 997);
            }
        },
        20: {
            description: 'You are heading west looking for either some terrorists to kill or some hostages to free when disaster strikes. It is the worst possible outcome. Your internet goes out.<br/></br/>',
            exits: {
                east: 9,
            },
            enter: function (terminal, nick) {
                let goodbyeSound = new Audio('goodbye.mp3');
                goodbyeSound.play();
                Adventure.status.alive = false;
                Adventure.goTo(terminal, 992);
            }
        },
        21: {
            description: 'You are exploring the map looking for terrorists to kill. You are checking your Twitchy chat and reading comments from your subscribers. Without thinking, you read their commend aloud. It contained a word you really shouldn\'t say. There is one major rule in streaming. And for some reason tons of the big streamers eventually break it. Without thinking you have suddenly broken that one rule. You said the "gamer" word. The big bad slur. Slurs aren\'t cool. Your subs start dropping and your sponsor drops you.<br/></br/>',
            exits: {
                north: 9,
            },
            enter: function (terminal, nick) {
				gameover();
                Adventure.goTo(terminal, 991);
            }
        },
        22: {
            description: 'You turn down an alley on the map. You look around. This isn\'t right. You have never seen this place on de_dust2 before. There is a sketchy bar here called Lefty\'s. There is an even sketchier looking dude wearing something called a Leisure Suit named Larry. He looks very horny and desperate. You should probably get back to terrorists and hostages.<br/></br/>',
            exits: {
                east: 8,
				west: 12,
                north: 37,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        23: {
            description: 'You are trying to focus on the match and get the terrorists before they get you. Suddenly you see a message in your Steam chat. Someone is trying to trade you something called a Karambit Case Hardened (Blue Gem) skin. The person realizes what they were doing, apologize and withdraw the trade. If you have been quicker on the draw you might have picked up a skin worth $1.5 million dollars. In the mean time, you have terrorists to find. There are paths to the east, west and north.<br/></br/>',
            exits: {
                east: 29,
				west: 41,
                north: 54,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        24: {
            description: 'You have traveled so far and survived so long this round. You still haven\'t found those dang hostages. They are really hiding well. There is a t-junction here with paths to the east, west and north. You also note that the skybox looks really pretty with these new graphics. Oh, and I guess I should mention there is another terrorist, Carry Potter. He does not have a magic wand.<br/></br/>',
            exits: {
                east: 53,
				west: 6,
				north: 7,
            },
			enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
					if (Adventure.status.terrorist2) {
						terminal.print('This is the moment of truth. It is you or Carry Potter. This ends here, unless you both miss or someone is AFK, or whatever. Either way, your Twitchy subscribers are really excited.');
						if (Adventure.status.grenade1 && !Adventure.status.grenade2) {
							Adventure.status.terrorist2 = false;
							Adventure.status.grenade2 = true;
							terminal.print('Without hesitating, you reach for the Holy Hand Grenade of Antioch.');
							terminal.print('You take out the Holy Pin. Then shalt thou count to three, no more, no less. Three shall be the number thou shalt count, and the number of the counting shall be three. Four shalt thou not count, neither count thou two, excepting that thou then proceed to three. Five is right out. Once the number three, being the third number, be reached, then lobbest thou thy Holy Hand Grenade of Antioch towards thy foe, who, being naughty in my sight, shall snuff it.');
							terminal.print('You explodinate Carry Potter. The Lord is surely pleased.');
							if (!Adventure.status.terrorist && !Adventure.status.terrorist2 && !Adventure.status.terrorist3 && !Adventure.status.terrorist4 && !Adventure.status.terrorist5) {
								terminal.print('You did it cowboy. You killed all the terrorists and didn\'t end up in the belly of a Grue. Yippe Ki Yay, Mother Typer!');
								Adventure.goTo(terminal, 777);
							}
						} else if (getRandomInt(1, 100) > 40) {
							terminal.print('Carry Potter hasn\'t seen you yet. You can try to shoot the terrorist.');
						} else {
							if (!Adventure.status.amulet1 || Adventure.status.amulet2) {
								terminal.print('Carry Potter shot you before you could do anything. Would you like to play again?');
								gameover();
								Adventure.goTo(terminal, 999);
							} else {
								terminal.print('Carry Potter saw you first. They shoot. But somehow it hits the Amulet of Yendor, which saves your life. But the amulet is ruined in the process.');
								Adventure.status.amulet2 = true;
							}
						}
					} else {
						terminal.print('There is a dead fictional terrorist here. Perhaps in a parallel universe the two of you would have been best of friends. Why does everything have to end up like this? With one of the fictional video game characters lying dead in a pool of imagned blood?');
					}
				}
            }
        },
        25: {
            description: 'You see a high school student wearing a pin that says DAVE MILLER FOR CLASS PRESIDENT. You also see a spray someone has made on the wall that says Dave is a Tuna Head. You also see a Green Tentacle with a band shirt for Green T and the Sushi Platters. The tentacle seems hungry, but isn\'t eating Dave, which suggests his head is not actually made out of tuna. What kind of Maniac hangs out with a giant tentacle?<br/></br/>',
            exits: {
                east: 54,
				west: 36,
				south: 41,
                north: 31,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        26: {
            description: '<br/></br/>You see dozens of Aperture Science Sentry Turrets. They discover you. They are going to pump you full of bullets and make you super dead. There is no possible way you can escape certain death. Except you also see two bumbling robots, each with a very different gun. They open portals and accidentally knock you into the portal which somehow smells like cake...<br/></br/>',
            exits: {
				south: 61,
            },
            enter: function (terminal, nick) {
				Adventure.goTo(terminal, 14);
			}
        },
        27: {
            description: 'You see ' + team1name + ' stuck in a door. Seriously, the controls are simple. Doors are not complicated. Once again they are not being particularly helpful. Your Twitchy subscribers find a bit funny, but you will have to carry the team once more if this keeps up.<br/></br/>',
            exits: {
                east: 55,
				west: 34,
				south: 30,
                north: 43,
            },
            enter: function (terminal, nick) {
				DOM.qs('#screen').style.background = 'url(blank.gif) center no-repeat';
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        28: {
            description: 'You see ' + team2name + ' afk and facing a wall. You are getting amazing support from your team as usual.<br/></br/>',
            exits: {
                east: 16,
				west: 52,
				south: 57,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        29: {
            description: 'There are paths going in all four directions. You take a quick glance and try to figure out which way to go. The only thing you notice is a sign that assures you there are absolutely no ninjas in this room. That can only be a good thing. Though it does look like there are dark corners to the east and south where something could be hiding. The paths to the north and west look a bit brighter.<br/></br/>',
            exits: {
                east: 10,
				west: 23,
				south: 15,
                north: 5,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        30: {
            description: 'You are frustrated that your teammates aren\'t much help and realize you may have to kill all the terrorists yourself. You are tense and ready to shoot the first think you see, which happens to be ' + team3name + '. Your aim is spot on. Friendly fire is also on. For once you are the shitty teammate. Oops! Your team is going to lose because of you.<br/></br/>',
            exits: {
				west: 8,
                north: 27,
            },
            enter: function (terminal, nick) {
				gameover();
                Adventure.goTo(terminal, 985);
            }
        },
        31: {
            description: 'There is a cross-roads here with paths leading in all directions. It is easy to get distracted looking down each of the four possible pathways. You could take some time debating which way to go in the video game, and really which direction you should be heading in life. You realize that introspection without action is empty. You should stop wasting time debating what a good person is, and become that person. You should finally read Meditations by Marcus Aurelius. And while self-reflection is normally a good thing, you should not normally spend too much time on self-reflection in a room where terrorists are found. Marcus Aurelius would want you to grow as a person, but also to rescue the hostages.',
            exits: {
                east: 46,
				west: 44,
				south: 25,
				north: 48,
            },
			enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
					if (Adventure.status.terrorist3) {
						terminal.print('If this were Harry Potter, you would be pleased to see Albus Dumbledore, I would also be far richer or being sued for not licensing the property. But it is not Harry Potter. You are merely squaring off with terrorists who all took punny Harry Potter team names. You see Albums Doubledoors pointing a gun at you.');
						if (Adventure.status.grenade1 && !Adventure.status.grenade2) {
							Adventure.status.terrorist3 = false;
							Adventure.status.grenade2 = true;
							terminal.print('Without hesitating, you reach for the Holy Hand Grenade of Antioch.');
							terminal.print('You take out the Holy Pin. Then shalt thou count to three, no more, no less. Three shall be the number thou shalt count, and the number of the counting shall be three. Four shalt thou not count, neither count thou two, excepting that thou then proceed to three. Five is right out. Once the number three, being the third number, be reached, then lobbest thou thy Holy Hand Grenade of Antioch towards thy foe, who, being naughty in my sight, shall snuff it.');
							terminal.print('You explodinate Albus Doubledoors. The Lord is surely pleased.');
							if (!Adventure.status.terrorist && !Adventure.status.terrorist2 && !Adventure.status.terrorist3 && !Adventure.status.terrorist4 && !Adventure.status.terrorist5) {
								terminal.print('You did it cowboy. You killed all the terrorists and didn\'t end up in the belly of a Grue. Yippe Ki Yay, Mother Typer!');
								Adventure.goTo(terminal, 777);
							}
						} else if (getRandomInt(1, 100) > 40) {
							terminal.print('Albus Doubledoors hasn\'t seen you yet. You can try to shoot the terrorist.');
						} else {
							if (!Adventure.status.amulet1 || Adventure.status.amulet2) {
								terminal.print('The bastard shot you before you could do anything. Would you like to play again?');
								gameover();
								Adventure.goTo(terminal, 999);
							} else {
								terminal.print('Albus Doubledoors blasts you, but somehow it hits the Amulet of Yendor, which saves your life. But the amulet is ruined in the process.');
								Adventure.status.amulet2 = true;
							}
						}
					} else {
						terminal.print('Here lies the body of Albus Doubledoors. He wasn\'t killed by Snape, but rather by you. In fact, Five-SeveNus Snape is the name of one of the other terrorists.');
					}
				}
            }
        },
        32: {
            description: 'There are no terrorists or hostages in this room. There is a spray someone left on the wall proclaiming Mandatory Fortnite Dancing. You think to yourself that is silly because this is Counter-Strike. This game does not feature Fortnite dances. But the moment you read the spray you notice that your character starts doing The Floss somehow. It would be best to move on as soon as possible.<br/></br/>',
            exits: {
                east: 41,
				south: 13,
                north: 36,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        33: {
            description: 'de_dust2 does look a little different from what you remember. This room seems to have a complicated Rube Goldberg device setup like something out of Garry\'s Mod. There are so many pieces, it is hard to tell what it does. In fact, from your best guess it seems like a piece may be missing and it may not work. But you are not entirely sure. There appears to be a clearly marked switch you can shoot to start the device in motion.<br/></br/>',
            exits: {
                east: 45,
                north: 35,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        34: {
            description: 'You are eager to shoot some terrorists and save some hostages. The map really opens up here from what you remember of de_dust2. You scan the horizon looking for things to shoot when ' + team1name + ' drops a flashbang at your feet, even though there don\'t appear to be any terrorists around. They scream something about Grues and run off. But you are fairly blind. You know your team spawn area was to the south, and that the map opens up to the north, east and west. You should move to cover soon.<br/></br/>',
            exits: {
                east: 27,
				west: 37,
				south: 8,
                north: 13,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        35: {
            description: 'The Garry\'s Mod / Rube Goldberg puzzle room is the south of you. You feel something drawing you to the north. But you shouldn\'t let yourself get too distracted because Five-SeveNus Snape is here. You could engage the terrorist in friendly banter or you could shoot them.',
            exits: {
				south: 33,
				north: 59,
            },
			enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
					if (Adventure.status.terrorist4) {
						terminal.print('You find youself quite perturbed. Five-SeveNus Snape is pointing a gun at you. But it isn\'t a Five-Seven. Why have a punny name of Five-Seven if that isn\'t the gun you are going to use? The thematically inappropriate terrorist has a Deagle. You notice they intend to shoot you dead with it. Perhaps you should focus less on whether people\'s guns are punny and thematically appropriate enough.');
						if (Adventure.status.grenade1 && !Adventure.status.grenade2) {
							Adventure.status.terrorist4 = false;
							Adventure.status.grenade2 = true;
							terminal.print('Without hesitating, you reach for the Holy Hand Grenade of Antioch.');
							terminal.print('You take out the Holy Pin. Then shalt thou count to three, no more, no less. Three shall be the number thou shalt count, and the number of the counting shall be three. Four shalt thou not count, neither count thou two, excepting that thou then proceed to three. Five is right out. Once the number three, being the third number, be reached, then lobbest thou thy Holy Hand Grenade of Antioch towards thy foe, who, being naughty in my sight, shall snuff it.');
							terminal.print('You explodinate Five-SeveNus Snape. The Lord is surely pleased.');
							if (!Adventure.status.terrorist && !Adventure.status.terrorist2 && !Adventure.status.terrorist3 && !Adventure.status.terrorist4 && !Adventure.status.terrorist5) {
								terminal.print('You did it cowboy. You killed all the terrorists and didn\'t end up in the belly of a Grue. Yippe Ki Yay, Mother Typer!');
								Adventure.goTo(terminal, 777);
							}
						} else if (getRandomInt(1, 100) > 40) {
							terminal.print('Five-SeveNus Snape hasn\'t seen you yet. You can try to shoot the terrorist.');
						} else {
							if (!Adventure.status.amulet1 || Adventure.status.amulet2) {
								terminal.print('The bastard shot you before you could do anything. Would you like to play again?');
								gameover();
								Adventure.goTo(terminal, 999);
							} else {
								terminal.print('Five-SeveNus Snape shoots you, but somehow it hits the Amulet of Yendor, which saves your life. But the amulet is ruined in the process.');
								Adventure.status.amulet2 = true;
							}
						}
					} else {
						terminal.print('Here lies the body of Albus Doubledoors. He wasn\'t killed by Snape, but rather by you. In fact, Five-SeveNus Snape is the name of one of the other terrorists.');
					}
				}
            }
        },
        36: {
            description: 'The new graphics in Counter Strike T.W.O. (Trapezoidical Weapon Offensive) are really impressive. Sure, you should be looking for hostages or terrorists. You could look to the north where you just saw your teammate running by. Something looked different about them, but you were distracted and couldn\'t tell what it was. Sure, to the south you hear music. To the east you hear weird sounds almost like some giant tentacle sloshing about. You recall there being some basement steps to the west, but none of that matters. You are truly drawn in by the improved artwork of the level. Your Twitchy subscribers are itchy for some action but you are here talking about quality bump mapping.<br/></br/>',
            exits: {
                east: 25,
				west: 16,
				south: 32,
                north: 44,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        37: {
            description: 'You see people typing commands into a text interface together. They seem to be exploring rooms and interacting with each other. It seems to be some sort of Multi-User Dungeon or MUD. Those people sure are nerds. You can\'t imagine people typing text into a console to explore rooms for some text-based game. You decide to ignore them and continue your quest to find terrorists and hostages. There are paths going off in all directions.<br/></br/>',
            exits: {
                east: 34,
				west: 38,
				south: 22,
                north: 19,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        38: {
            description: 'From what you remember of the de_dust2 layout, hostages should be just south of here. There are also exists to the east and west. There is a terrorist here, namely your arch-nemesis, Goblet of Firearms. He very CALMLY asks if you put your name in the Goblet of Firearms and then decides he should kill you.',
            exits: {
				east: 37,
				west: 11,
				south: 12,
            },
			enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
					if (Adventure.status.terrorist5) {
						terminal.print('Goblet of Firearms has killed you more times than you can admit. It is time for some revenge. Your Twitchy subscribers are cheering for you.');
						if (Adventure.status.grenade1 && !Adventure.status.grenade2) {
							Adventure.status.terrorist5 = false;
							Adventure.status.grenade2 = true;
							terminal.print('Without hesitating, you reach for the Holy Hand Grenade of Antioch.');
							terminal.print('You take out the Holy Pin. Then shalt thou count to three, no more, no less. Three shall be the number thou shalt count, and the number of the counting shall be three. Four shalt thou not count, neither count thou two, excepting that thou then proceed to three. Five is right out. Once the number three, being the third number, be reached, then lobbest thou thy Holy Hand Grenade of Antioch towards thy foe, who, being naughty in my sight, shall snuff it.');
							terminal.print('You explodinate Goblet of Firearms. The Lord is surely pleased.');
							if (!Adventure.status.terrorist && !Adventure.status.terrorist2 && !Adventure.status.terrorist3 && !Adventure.status.terrorist4 && !Adventure.status.terrorist5) {
								terminal.print('You did it cowboy. You killed all the terrorists and didn\'t end up in the belly of a Grue. Yippe Ki Yay, Mother Typer!');
								Adventure.goTo(terminal, 777);
							}
						} else if (getRandomInt(1, 100) > 50) {
							terminal.print('Goblet of Firearms hasn\'t seen you yet. You can try to shoot the terrorist.');
						} else {
							if (!Adventure.status.amulet1 || Adventure.status.amulet2) {
								terminal.print('Once again Goblet of Firearms shot you before you could do anything. Would you like to play again?');
								gameover();
								Adventure.goTo(terminal, 999);
							} else {
								terminal.print('Goblet of Firearms shoots first once again, but somehow it hits the Amulet of Yendor, which saves your life. But the amulet is ruined in the process.');
								Adventure.status.amulet2 = true;
							}
						Adventure.status.amulet2 = true;
						}
					} else {
						terminal.print('You aren\'t used to seeing Goblet of Firearms laying dead by your own hand. But today you did it. Not you just need to go find those hostages.');
					}
				}
            }
        },
        39: {
            description: 'You are deep in this match. You didn\'t die right away. You are feeling more and confident as the match draws on. Tension is building. Your Twitchy subscribers are really getting into this match. The chat is going wild. You strafe to the right looking for a terrorist to shoot and somehow clip through the geometry of the level. You are stuck and then fall through the floor. As you are falling to your doom by bug, you see there were both ninjas and Grues hiding under the level. There isn\'t much you can do about that now.<br/></br/>',
            exits: {
				south: 7,
            },
            enter: function (terminal, nick) {
				gameover();
				Adventure.goTo(terminal, 981);
			}
        },
        40: {
            description: 'You have passed through all these dangers. Your blood is still pumping after your recent encounter with Five-SeveNus Snape. The match is getting really tense. Surely the hostages have to be near-by. But then you see something perhaps even more exciting. You cannot believe your eyes. Those glasses! That beard! It can only be the one and only legendary GabeN, the creator! A sign says that Half-Life 3 is to the west and what you really want is to the east.<br/></br/>',
            exits: {
				east: 63,
				west: 62,
				south: 59,
            },
            enter: function (terminal, nick) {
				terminal.print('GabeN lets out a sigh. He tells you he was trying to find the most quiet, the most remote place for him to finish Half-Life 3. But now that you disturbed him, he has decided to delay it further.');
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        41: {
            description: 'You see a soldier on the battle-field who immediately moves you. He seems young, but there is wisdom in those eyes you can\'t help but trust. There is also warmth. You can tell he geniunely cares about you and the rest of the squad. How is someone this young so wise? How do they have such a commanding presence? You see paths in 4 directions and you are unsure which way to go. His name is Ender. He gives you a knowing wink and he tells you the enemy gate is down before activating a Hook and disappearing.<br/></br/>',
            exits: {
                east: 23,
				west: 32,
				south: 43,
				north: 25,
            },
            enter: function (terminal, nick) {
				terminal.print('GabeN lets out a sigh. He tells you he was trying to find the most quiet, the most remote place for him to finish Half-Life 3. But now that you disturbed him, he has decided to delay it further.');
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        42: {
            description: 'You are in Room 42. There is a massive computer before you. In real life you are using a computer and browsing this XKCD-easter egg portraying a Counter-Strike player at their own computer, and within that game is another computer. Is this computer fictional and abstracted by two-layers of your imagination, or is it only on that level of periphery that Deep Thought 2.0 can exist? It seems to be calculating the ultimate question to the ultimate answer to life, the universe and everything. It has been computing for billions of years and is about to finally reveal the question when a giant whale falls out of the sky and crushes the computer. A moment later a potted petunia also crashes on the whale. And while you are quite sure flowers can\'t talk and it crashed down at blazing speed, you also think you heard the petunias say something about "oh no, not again".<br/></br/>And another thing... you still need to find those hostages. You hope they weren\'t under the whale.<br/></br/>',
            exits: {
				west: 61,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        43: {
            description: 'You see ammo laying on the ground. You could get the ammo if you don\'t suspect it to be some trap with Grues or The Spy or something equally sinister. If you want to ignore the ammo, you see paths branching in three directions.<br/></br/>',
            exits: {
				west: 13,
				south: 27,
				north: 41,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        44: {
            description: 'You turn down a tunnel in the map looking for terrorists or hostages. Instead you find the dead body of ' + team4name + '. And oddly they have one of those Dewritos body models. Fortune did not favor the bold flavor of your dead teammate. You have even less help and now you are craving some Taco flavored chips.<br/></br/>',
            exits: {
                east: 31,
				south: 36,
				north: 45,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        45: {
            description: 'There is a terminal here for a system called WOPR. It calls you Joshua and asks if you would like to place a nice game of global-thermonuclear-war. You can play a game within a game by typing global-thermonuclear-war.<br/></br/>',
            exits: {
                east: 48,
				west: 33,
				south: 44,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        46: {
            description: 'You get the drop on a terrorist whose name is Wallhack, which is odd because they aren\'t one of the five terrorist team member names. You shoot at them and they move impossibly fast out of the way through some speed hack. Wait? Are there cheats in this game? They aimbot and shoot through walls halfway across the map to kill ' + team4name + '. You get upset at the cheater, but they get a VAC ban and get kicked out. There is some justice in the world. Maybe not for ' + team4name + '. Now you just need to figure out where to go next.<br/></br/>',
            exits: {
                east: 6,
				west: 31,
				south: 54,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        47: {
            description: 'You appear to be in some chapel. There is a religious text on an altar. Also on the altar is some ornate grenade. Could it be the Holy Hand Grenade of Antioch?<br/></br/>',
            exits: {
				south: 49,
				north: 51,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        48: {
            description: 'This room is filled with crates. They aren\'t adorable Companion Cubes or anything like that. And they don\'t have anything useful like ammo. Apparently they are filled with useless junk like water chips, GECKs, Pieces of Eden, etc. You could examine all the crates but I don\'t think you will find anything useful. You might as well move on.<br/></br/>',
            exits: {
				west: 45,
				south: 31,
				north: 49,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        49: {
            description: 'This room is full of zombies. I suppose they are supposed to be scary, but they are so overdone. Every video game has them. They are disposable fodder and no one likes them or cares about them. This text-based Counter Strike was actually fun for a while, but it really jumped the shark by including zombies. I won\'t even pretend that they are a threat to you in any way because we all know they aren\'t.<br/></br/>',
            exits: {
				south: 48,
				north: 47,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        50: {
            description: 'You found the bomb! If you diffuse it, you win and the terrorists lose. Except this is a hostage rescure mission, even though de_dust2 isn\'t the right map for that. You look to defuse the bomb and it isn\'t working. You are worried it is going to explode in your face and instead it just opens up saying "Someone set us up the bomb. All your base are belong to us."<br/></br/>',
            exits: {
				west: 49,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        51: {
            description: 'This is the spawn point. I am not talking about Todd McFarlane\'s Spawn character. I liked the anmated HBO TV show. But I digress. I am talking about a spawn point for campers. If you were to hang out here you would be a spawn camper and no one likes them. The terrorists have already spread out. You should go find them and the hostages. You hear water to the west.<br/></br/>',
            exits: {
				west: 63,
				south: 47,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        52: {
            description: 'This match is taking a little longer than normal. You seem eager to shoot someone. In this pause between the violence, you question that urge within. Video games are fun. Most video games involve killing enemies. It is the most common staple of video games. But is that healthy? Particularly in a shooter where the enemies are humans and not some ghosts in Pac-Man or something or another. Is this a fun and healthy escape, a fantasy? Or is this speaking to your subconscience on some level? What would Freud say? He would probably say you want to have sexual relations with your mother. He did a lot of cocaine and was weird. Forget Freud. I guess you can\'t dwell on those thoughts too long. You need to find terrorists to go kill.<br/></br/>',
            exits: {
				east: 28,
				south: 60,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        53: {
            description: 'You are in a WW2 Nazi prison. You are not sure how you got here, though perhaps this is a tribute to Wolfenstein 3D really being the first first-person shooter. BJ Blazkowicz has already been through here and taken care of all the Nazis. All that is left in this dead end is a bowl of dog food.<br/></br/>',
            exits: {
				west: 24,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        54: {
            description: 'Your head is on a swivel. You are trying to spot the terrorists quickly before they spot you. You realize that spinning your head around quickly in VR isn\'t always the smartest move. You feel like you are going to throw up. That probably wouldn\'t be a good look for your Twitchy stream. You need to pick a direction to go in with less head swiveling.<br/></br/>',
            exits: {
				east: 5,
				west: 25,
				south: 23,
				north: 46,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        55: {
            description: 'You enter a room of CAW CAW sprays everywhere. You look for drops, terrorists or hostages.<br/><br/>You are trying to provide some entertaining commentary as you play on your Twitchy stream but people keep shouting CAW CAW loudly, interrupting you. They think they are funny because they are parroting a mem of people shouting CAW CAW or adding it at the end of things. They don\'t seem to be aware that the origin of the meme is a condemnation of a loud crow interrupting and speaking over another bird. The whole point of CAW CAW is to say the other person is being annoying, and yet people mimic the behavior thinking they are funny with a completely lack of awareness.<br/></br/>Let\'s just back out of this annoying room.<br/></br/>',
            exits: {
				west: 27,
            },
            enter: function (terminal, nick) {
				DOM.qs('#screen').style.background = 'url(false-kness-158-caw-caw.png) center no-repeat';
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        56: {
            description: 'The map opens up to the North. I am not sure why you went to the South? Is it because in a video game it usually pays to go in the opposite direction the game is leading you towards so that you can find easter eggs, collectibles and secrets? I assure there are easter eggs and secrets to be found, but not in this direction.<br/><br/>This is a shooter. You are running away from the conflict. Are you Sir Robin and you are bravely running away?<br/></br/>',
            exits: {
				north: 3,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        57: {
            description: 'I cannot give you a description to this room. I asure you it is well decorated and features cutting edge graphics, but they are still buffering. You will just have to trust me that it is really gorgeous. The ray tracing is particularly impressive. But right now it is making your frame rate tank. Let\'s just move on.<br/></br/>',
            exits: {
				west: 60,
				north: 28,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        58: {
            description: 'There are three dead bodies laying in the room. The first is a Black man with a white shirt and red tie named Louis. The second with is a brunette woman in a red jacket named Zoey. The third is a burly dude in a sleeveless leather jacket named Francis. His dead body has a weird purple aura around it for some reason. He might be the legendary Purple Francis. You recognize these three characters as being Survivors from Left 4 Dead. There are 3 dead bodies. Left 4 Dead 3 confirmed! Let\'s just hope there isn\'t a Screamer around.<br/></br/>',
            exits: {
				east: 7,
				south: 6,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        59: {
            description: 'Someone has a custom spray that is just dead sexy. You could just sit in this room all day and stare at that spray. Your Twitchy subscribers might not mind staring at it as well. It is so sexy, you suspect it almost perfectly engineered to be as distracting as possible. And yet no one has snuck up on you to kill you. Maybe they just REALLY don\'t want you to go into the next room. They probably have your best interests at heart.<br/></br/>',
            exits: {
				south: 35,
				north: 40,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        60: {
            description: 'You see one of the terrorists in the distance. You have flanked him and he doesn\'t see you. You have the perfect opportunity to snipe him and impress all your views. Then your client throws a Fatal Error. Because it is Fatal, we are required to kill you. I am sorry. Those are the rules and GabeN does not like it when we break the rules.<br/></br/>',
            exits: {
				east: 57,
				north: 52,
            },
            enter: function (terminal, nick) {
				gameover();
				Adventure.goTo(terminal, 971);
			}
        },
        61: {
            description: 'SOMEWHERE NEARBY IS COLOSSAL CAVE, WHERE OTHERS HAVE FOUND FORTUNES IN TREASURE AND GOLD, THOUGH IT IS RUMORED THAT SOME WHO ENTER ARE NEVER SEEN AGAIN. MAGIC IS SAID TO WORK IN THE CAVE. I WILL BE YOUR EYES AND HANDS. DIRECT ME WITH COMMANDS OF 1 OR 2 WORDS. I SHOULD WARN YOU THAT I LOOK AT ONLY THE FIRST FIVE LETTERS OF EACH WORD, SO YOU\'LL HAVE TO ENTER NORTHEAST AS NE TO DISTINGUISH IT FROM NORTH. SHOULD YOU GET STUCK, TYPE HELP FOR GENERAL HINTS. FOR INFORMATION ON HOW TO END YOUR ADVENTURE, ETC. TYPE INFO.<br/></br/>THIS PROGRAM WAS ORIGINALLY DEVELOPED BY WILLIE CROWTHER.<br/></br/>I am not sure what came over me. But I have a very good feeling about the path you are on.',
            exits: {
				east: 42,
				north: 26,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        62: {
            description: 'Before you is perhaps the most beautiful sight you have ever seen. There is a silent man in an HEV suit holding the most beautifully-rendered crowbar in all of existence. Everything you have ever done as lead you to this moment. You are the first human being outside of Valve\'s offices to see Half-Life 3. It is real. You cannot believe it. It is more stunning than you ever imagined. Oh, it is also unfinished and there is no exit from Half-Life 3 yet. I guess you are stuck for the remainder of your life. Without food and water, that won\'t be very long.',
            exits: {
            },
            enter: function (terminal, nick) {
				gameover();
				Adventure.goTo(terminal, 975);
			}
        },
        63: {
            description: 'You are in the fishing pond of Lake Hylia. Today is your lucky day and they aren\'t even charging the 20 rupees to rent a fishing rod. You are just given one for free. You are so excited you have wood. I mean a wood fishingloo pole. It just feels right having a hard rod in your hand.<br/><br />To fish, type fish<br/><br/>',
            exits: {
				east: 51,
				west: 40,
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25)) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        64: {
            description: 'This room does not exist. Well, it does not exist within the normal realm of space and time. You are in the offices of the Time Variance Authority, or TVA. You should not be there. There are no entrances nor exits. If you are here, you probably broke some temporal law.',
            exits: {
            },
            enter: function (terminal, nick) {
								if (Adventure.checkPromote(terminal, 1, 25, 970, 'You are imprisoned for eternity by Lightning McQueen, but apparently one of your variants can play again.')) {
					// handled by Adventure.checkPromote (prints + kills + goTo if fatal)
				} else {
				}
			}
        },
        555: {
            description: 'This is the cheat room. There should not be anyway to reach this room. How did you get here? To the East is the very beginning of the game, though you would carry your cheat benefits with you. To the West is a special room that would place very close to winning. To the South you will find the mailbox. Zork fans should feel right at home. To the North is Hylian Pond if you want to fish.',
            exits: {
				east: 0,
				west: 33,
				south: 13,
				north: 63,
            },
            enter: function (terminal, nick) {
				Adventure.status.promote = 0;
				Adventure.status.shots = 0;
				Adventure.status.cube = true;
				Adventure.status.grenade1 = true;
				Adventure.status.grenade2 = false;
				Adventure.status.lamp = true;
				Adventure.status.rod = true;
				Adventure.status.amulet1 = true;
				Adventure.status.amulet2 = false;
				Adventure.status.camper = false;
				Adventure.status.glados = false;
				Adventure.status.terrorist2 = false;
				Adventure.status.terrorist3 = false;
				Adventure.status.terrorist4 = false;
            }
        },
        666: {
            description: 'You\'re dead! Normally, when a grue eats you, you don\'t respawn. Isn\'t text-only Counter Strike great? But I am feeling generous. Would you like to play again?'
        },
        777: {
            description: 'Hostages? Sure, you were supposed to rescue hostages you who cares about objectives in shooters? You killed all the terrorists and that is what really matters. Surely someone else will rescue the hostages now. Either way you win through sheer violence and bloodlust. Hooray for you!',
            enter: function (terminal, nick) {
                DOM.qs('#screen').style.background = 'url(winner.jpg) center no-repeat';
                let winnerSound = new Audio('winner.mp3');
                winnerSound.play();
				terminal.print('░▒▓█▓▒░░▒▓█▓▒░░▒▓██████▓▒░░▒▓█▓▒░░▒▓█▓▒░       ░▒▓██████▓▒░░▒▓███████▓▒░░▒▓████████▓▒░      ░▒▓████████▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓████████▓▒░      ░▒▓█▓▒░░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░▒▓███████▓▒░░▒▓█▓▒░');
				terminal.print('░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░      ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░                ░▒▓█▓▒░   ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░             ░▒▓█▓▒░░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░');
				terminal.print('░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░      ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░                ░▒▓█▓▒░   ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░             ░▒▓█▓▒░░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░');
				terminal.print(' ░▒▓██████▓▒░░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░      ░▒▓████████▓▒░▒▓███████▓▒░░▒▓██████▓▒░           ░▒▓█▓▒░   ░▒▓████████▓▒░▒▓██████▓▒░        ░▒▓█▓▒░░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░');
				terminal.print('   ░▒▓█▓▒░   ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░      ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░                ░▒▓█▓▒░   ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░             ░▒▓█▓▒░░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░');
				terminal.print('   ░▒▓█▓▒░   ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░      ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░                ░▒▓█▓▒░   ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░             ░▒▓█▓▒░░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░      ');
				terminal.print('   ░▒▓█▓▒░    ░▒▓██████▓▒░ ░▒▓██████▓▒░       ░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓████████▓▒░         ░▒▓█▓▒░   ░▒▓█▓▒░░▒▓█▓▒░▒▓████████▓▒░       ░▒▓█████████████▓▒░░▒▓█▓▒░▒▓█▓▒░░▒▓█▓▒░▒▓█▓▒░');                              
				terminal.print(' ');
				terminal.print('As a recap of your adventure:');
				terminal.print('You are armed with a ' + knifename + ' and a ' + gunname + '.');
				if (!Adventure.status.lamp) {
					terminal.print('You had an unlit lamp.');
				} else {
					terminal.print('Your lamp was already lit!');
				}
				if (Adventure.status.rod) {
					terminal.print('You had a long, firm rod. For fishing that is.');
				}
				if (Adventure.status.fish) {
					terminal.print('In fact, you caught a fish with it. The fish is squirming around in your pants. It makes you feel funny.');
				}
				if (!Adventure.status.grenade1) {
					terminal.print('Your grenade pouch was empty.');
				} else {
					if (!Adventure.status.grenade2) {
						terminal.print('You felt a warm radiance from the Holy Hand Grenade of Antioch. Hopefully that radiance isn\'t radioactive.');
					} else {
						terminal.print('You had the Holy Hand Grenade of Antioch, but you explodinated someone with it. Those were happy times and the Lord surely approved.');			
					}
				}
				if (!Adventure.status.amulet1) {
					terminal.print('You wished you were wearing something around your neck. Nathan Drake looks cool with that ring around his neck.');
				} else {
					if (!Adventure.status.amulet2) {
						terminal.print('The Amulet of Yendor was around your neck. It feels heavy in a metaphysical sense, but it looks cool and your Twitchy subscribers like it!');
					} else {
						terminal.print('There was a ruined amulet around your neck. It makes you sad.');			
					}
				}
				if (!Adventure.status.cube) {
					terminal.print('You felt lonely, like there is both a void in your inventory and in your heart from where the Companion Cube should be.');
				} else {
					terminal.print('Your Companion Cube is happy to see you!');
				}
				terminal.print('You also have a fake mustache made from cat hair. Don\'t ask me why. It doesn\'t make sense. Ask Jane Jensen.');
				terminal.print(' ');
				terminal.print('You killed:');
				if (!Adventure.status.camper) {
					terminal.print('🔫 Camper');
				}
				if (!Adventure.status.glados) {
					terminal.print('🔫 GLaDOS');
				}
				if (!Adventure.status.terrorist) {
					terminal.print('🔫 Hairy Potter');
				}
				if (!Adventure.status.terrorist2) {
					terminal.print('🔫 Carry Botter');
				}
				if (!Adventure.status.terrorist3) {
					terminal.print('🔫 Albus Doubledoors');
				}
				if (!Adventure.status.terrorist4) {
					terminal.print('🔫 Five-SeveNus Snape');
				}
				if (!Adventure.status.terrorist5) {
					terminal.print('🗡 Goblet of Firearms');
				}
				if (Adventure.status.camper && Adventure.status.glados && Adventure.status.terrorist && Adventure.status.terrorist2 && Adventure.status.terrorist3 && Adventure.status.terrorist4 && Adventure.status.terrorist5) {
					terminal.print('♥ Nobody!');
				}
				terminal.print('Do you want to play again?');
            }
        },
        956: {
            description: 'Who knew you could die by blasphemy? Well, apparently you can. Would you like to play again?'
        },
        957: {
            description: 'Well now you know though most people would have had the common sense and would know better without dying. And knowing is half the battle. The other half is shooting the terrorists before they shoot you. Would you like to play again?'
        },
        958: {
            description: 'Did you win or lose at life? Would you like to play again?'
        },
        959: {
            description: 'This isn\'t Oregon Trail but you still managed to die of dysentery. Would you like to play again?'
        },
        960: {
            description: 'You are playing a first-person shooter. You were killed with the impact of a bullet though you were not shot. You may be the first person in history killed by a shrimp in a shooter. Would you like to play again?'
        },
        961: {
            description: 'Breaking the law leads to a game over in Counter-Strike. Well it does for you, but the Terrorist seem can seemingly break the law all day long. Would you like to play again?'
        },
        962: {
            description: 'You did not win the game, but you learned a valuable life lesson in Cybersecurity. Soem might say that is better. Would you like to play again?'
        },
        963: {
            description: 'You died by walking into a wall. That is certainly a humiliating way to die. Would you like to play again?'
        },
        964: {
            description: 'You are not the sharpest tool in the shed. Would you like to play again?'
        },
        965: {
            description: 'You ate zombie infected flesh and became infected yourself. You became a mindless drone who spends the rest of your unlife on 9GAG. Would you like to play again?'
        },
        966: {
            description: 'Guns are dangerous. You shouldn\'t be negilgent or irresponsible with them. Would you like to play again?'
        },
        967: {
            description: 'Apparently you need a computer to play a computer game. Would you like to play again?'
        },
        968: {
            description: 'You wipe out must human life on Earth. Would you like to play again?'
        },
        969: {
            description: 'You died by being obstinate and sarcastic. Look, I tell the jokes here. Would you like to play again?'
        },
        970: {
            description: 'He Who Remains™ yet remains. You do not. Would you like to play again?'
        },
        971: {
            description: 'Syntax Errors require that I tax you for your sins. Those are much more fun than Fatal Errors. Would you like to play again?'
        },
        972: {
            description: 'That Screamer came out of nowhere and scared you senseless. You have shit your pants. Would you like to play again?'
        },
        973: {
            description: 'Phishing and cybersecurity awareness and necessary skills to survive and navigate the 21st century. Would you like to play again?'
        },
        974: {
            description: 'Being eaten alive was decidedly not Dope. Would you like to play again?'
        },
        975: {
            description: 'Half-Life 3 finished you! Would you like to play again?'
        },
        976: {
            description: 'There are hotter hot sauces, but The Bomb is the worst on the planet. Eating that is losing by any reasonable definition. Would you like to play again?'
        },
        977: {
            description: 'Did you watch the movie? Would you like to play again?'
        },
        978: {
            description: 'That shot was one-in-a-million, but sadly not in a good way. Would you like to play again?'
        },
        979: {
            description: 'What the fuck just happened? Would you like to play again?'
        },
        980: {
            description: 'What did you think was going to happen? Would you like to play again?'
        },
        981: {
            description: 'New games are buggy? Who knew? Either way you are dead. Would you like to play again?'
        },
        982: {
            description: 'Do not shoot endangered animals. Would you like to play again?'
        },
        983: {
            description: 'You have no face and have lost. Would you like to play again?'
        },
        984: {
            description: 'You are still not entirely sure what happened. Your Twitchy subscribers were entertained, but you died none the less. Would you like to play again?'
        },
        985: {
            description: 'You were a bad teammate and cost your team to lose. Would you like to play again?'
        },
        986: {
            description: 'You forgot to reload your gun and it cost you your life. Would you like to play again?'
        },
        987: {
            description: 'How many people can say they were fucked to death by a giant tentacle?. Would you like to play again?'
        },
        988: {
            description: 'Are you intentionally trying to die and lose in every way possible? If so, congrats. If you thought you had a grenade launcher you wanted to shoot, you should have checked your inventory. Would you like to play again?'
        },
        989: {
            description: 'There is basically one rule in trying to save terrorists. Do not shoot them. Would you like to play again?'
        },
        990: {
            description: 'You have set off a sequence of events that leads to Unicron devouring Earth. Optimus Prime is very disappointed in you. Would you like to play again?'
        },
        991: {
            description: 'Honestly, how hard is it for streamers to simply not say that word? Would you like to play again?'
        },
        992: {
            description: 'Being devoured alive by a Grue is a terrible way to go, but having your internet go out in the middle of a live stream is truly a nightware. Would you like to play again?'
        },
        993: {
            description: 'GLaDOS killed you. She recorded the results for Science™. Would you like to play another game?'
        },
        994: {
            description: 'Now that Jeff Bezos owns Twitchy, he has no tolerance for this. Alexa summons real life drones which come to your house and kill you in real life as opposed to dying in the video game. Oh, and then as you are dead and AFK, someone shoots you in the game as well. Would you like to play again?'
        },
        995: {
            description: 'You were killed by the Spy from Team Fortress 2, who you didn\'t even know was in this game. That bastard is sneaky. Would you like to play another game?'
        },
        996: {
            description: 'You were killed by incompetence. You made your mommy so proud. Would you like to play another game?'
        },
        997: {
            description: 'You were killed by ninjas that were neither teenage nor mutant. You didn\'t even know ninjas were in this game, but that is because they are really sneaky. You underestimated their sneakiness. Would you like to play another game?'
        },
        998: {
            description: 'You broke the law and are the dead. Would you like to play another game?'
        },
        999: {
            description: 'You were shot and are the dead. If you want to play other text adventure games type infocom. Would you like to play another game?'
        },
    },

    status: {
        alive: true,
		amulet1: false,
		amulet2: false,
        camper: true,
		cube: false,
		deaths: 0,
		fish: false,
		glados: true,
		grenade1: false,
		grenade2: false,
        lamp: false,
		license: false,
		rod: false,
		location: 0,
        mailbox: true,
		promote: 0,
		promoteWarned: false,
        shots: 0,
        terrorist: true,
        terrorist2: true,
		terrorist3: true,
		terrorist4: true,
		terrorist5: true,
    },

    goTo: function (terminal, id) {
        Adventure.location = Adventure.rooms[id];
        Adventure.status.location = id;   // kept in sync for save/load
        Adventure.look(terminal);
        if (Adventure.location.enter) {
            Adventure.location.enter(terminal);
        }
    },

    /**
       Centralizes the "did you forget to promote your sponsor" check
       that used to be duplicated inline in ~54 rooms' enter() functions.

       Gives the player one warning round before it's fatal: the first
       time the roll goes against them since their last `promote`, they
       get warned instead of killed. Only a SECOND consecutive failed
       roll (still without having promoted) is fatal.

       Returns true if this call killed the player -- the room's own
       enter() logic should stop after that (matching the original
       pattern, where a kill short-circuited everything else via the
       empty/guarded `else` branch).
    */
    checkPromote: function (terminal, min, max, deathRoom, message) {
        Adventure.status.promote++;
        if (Adventure.status.promote < getRandomInt(min, max)) {
            return false;
        }
        if (!Adventure.status.promoteWarned) {
            Adventure.status.promoteWarned = true;
            terminal.print('Your sponsor representative is tapping their watch in your DMs.');
            terminal.print("You should probably type 'promote' soon.");
            return false;
        }
        terminal.print(message || 'You forgot to promote your Twitchy sponsor. You can promote by typing promote, or you would be able to do that if you weren\'t already dead.');
        gameover();
        Adventure.goTo(terminal, deathRoom || 994);
        return true;
    }
};
Adventure.location = Adventure.rooms[0];

TerminalShell.commands['look'] = Adventure.look = function (terminal, nick) {
	terminal.print(Adventure.location.description);
    if (Adventure.location.exits) {
        terminal.print();

        let possibleDirections = [];
        DOM.each(Adventure.location.exits, function (name, id) {
            possibleDirections.push(name);
        });
        terminal.print('Exits: ' + possibleDirections.join(', '));
    }
};

TerminalShell.commands['go'] = Adventure.go = function (terminal, nick) {
	let direction = Array.prototype.slice.call(arguments);
	direction.shift(); // terminal
	// Normalize to one lowercase string rather than leaving this as an
	// array: `!direction` on an array is always false (empty arrays are
	// truthy), which meant bare `go` never actually hit the "Go where?"
	// branch below; `.includes()` further down was checking for an exact
	// matching array element instead of doing the substring match on
	// freeform phrases it reads like it's doing; and two-word input like
	// "go north east" couldn't match an exit key the way "northeast"
	// typed as one token could. This also lets shortcut commands (n/s/e/w
	// etc.) call this function directly with a plain string.
	direction = direction.join(' ').trim().toLowerCase();
    if (Adventure.location.exits && direction in Adventure.location.exits) {
        Adventure.goTo(terminal, Adventure.location.exits[direction]);
    } else if (!direction) {
        terminal.print('Go where?');
    } else if (direction == 'e') {
        direction = 'east';
		if (Adventure.location.exits && direction in Adventure.location.exits) {
			Adventure.goTo(terminal, Adventure.location.exits[direction]);
		} else {
			terminal.print("You cannot go east here.");
		}
    } else if (direction == 'n') {
        direction = 'north';
		if (Adventure.location.exits && direction in Adventure.location.exits) {
			Adventure.goTo(terminal, Adventure.location.exits[direction]);
		} else {
			terminal.print("You cannot go north here.");
		}
    } else if (direction == 's') {
        direction = 'south';
		if (Adventure.location.exits && direction in Adventure.location.exits) {
			Adventure.goTo(terminal, Adventure.location.exits[direction]);
		} else {
			terminal.print("You cannot go south here.");
		}
	} else if (direction == 'w') {
        direction = 'west';
		if (Adventure.location.exits && direction in Adventure.location.exits) {
			Adventure.goTo(terminal, Adventure.location.exits[direction]);
		} else {
			terminal.print("You cannot go west here.");
		}
	} else if (direction.includes('up')) {
		terminal.print("You haven\'t imported antigravity and I don\'t see a ladder.");
    } else if (direction.includes('down')) {
        terminal.print("On our first date? You had my curiousity but now you have my full undivided attention.");
    } else if (direction.includes('north-east') || direction.includes('northeast') || direction == 'ne' || direction.includes('north-west') || direction.includes('northwest') || direction == 'nw' || direction.includes('south-east') || direction.includes('southeast') || direction == 'se' || direction.includes('south-west') || direction.includes('southwest') || direction == 'sw') {
        terminal.print("You clearly understand this text adventure game is silly. You realize it is full of easter eggs, and that it responds to some unique inputs. You know that text adventure games often allowed you to go in other directions, even in Colossal Cave way back in the day. Yuo decide to try it here. What is the worst that can happen?");
		terminal.print(" ");
		tempRandom = getRandomInt(1, 100);
		if (tempRandom >= 90) {
			terminal.print("Somehow you clip through the walls just the right away by a glitch and end up in a special room.");
			Adventure.goTo(terminal, 555);
		} else if (tempRandom > 50) {	
			terminal.print("Somehow you clip through the walls and fall to your death. Even worse, while just trying to explore and be clever, someone thinks you are cheating and you catch a VAC ban.");
			gameover();
			Adventure.goTo(terminal, 963);
		} else {
			terminal.print("You keep slamming into the corner to see if you can go in a more diagonal direction and it just isn\'t working because there are no exits there. Your Twitchy stream subscribers think you are crazy or don\'t know how to play the game. ");
		}
    } else if (direction.includes('around')) {
        terminal.print("You look to see if you can be clever and go the long way around, but you realize there are no exits beyond those listed. If you forgot where the exits are, type look.");
    } else if (direction.includes('away')) {
        terminal.print("That isn\'t a very nice thing to say to me.");
    } else if (direction.includes('berserk')) {
        terminal.print("You tell the DM as a Barbarian that you would like to Rage, to the surprise of absolutely no one.");
    } else if (direction.includes('church')) {
        terminal.print("There is a holy altar to be found with a religious text in this game.");
    } else if (direction.includes('crazy') || direction.includes('insane') || direction.includes('nuts')) {
        terminal.print("I suspect that would be a short trip for you.");
    } else if (direction.includes('deep')) {
        terminal.print("We aren\'t playing football. Though I do like to add games within games. Maybe someday.");
    } else if (direction.includes('distance')) {
        terminal.print("I know that is Cake\'s most popular song by far, but I was preferred \'Sheep Go to Heaven\'.");
    } else if (direction.includes('fish')) {
        terminal.print("There is a fishing minigame. You just have to find the fishing pond and then type fish.");
    } else if (direction.includes('green')) {
        terminal.print("You get tax credits at the end of the year for spending money going green. Good for you.");
    } else if (direction.includes('hard')) {
        terminal.print("That sure beats trying to go at it while flaccid. They call that thumbing in a softie.");
    } else if (direction.includes('hell')) {
        terminal.print("I sure am heading in that direction.");
		xkcdDisplay(terminal, 724);
    } else if (direction.includes('home')) {
        terminal.print("Home is the place where you feel most comfortable taking a shit.");
    } else if (direction.includes('kart') || direction.includes('Kart')) {
        terminal.print("Text-based Mario Kart might get added in the sequel.");
    } else if (direction.includes('market')) {
        terminal.print("This little piggy went to de_dust2 to smoke some n00bs.");
    } else if (direction.includes('postal')) {
        terminal.print("Postal is a completely different First Person Shooter. This is Counter Strike.");
    } else if (direction.includes('power') || direction.includes('Power')) {
        terminal.print("Go Go Power Rangers!");
    } else if (direction.includes('sleep')) {
        terminal.print("Just type sleep.");
    } else if (direction.includes('wild')) {
        terminal.print("Forget Girls Gone Wild! We have Counter Terrorists Gone Wild!");
    } else {
        terminal.print('You cannot go ' + direction + '.');
    }
};

/* --- Classic adventure-game shorthand ---------------------------------
   n/s/e/w and x are CONTEXTUAL: those letters already meant something
   else on this site before Adventure had shortcuts of its own ('n' is
   "next comic", 'x' is the Twitter/fail-whale joke). Each one only acts
   as a game shortcut when the context actually supports that reading --
   a matching exit exists, or x was given an argument to examine -- and
   falls back to its original behavior otherwise, so nothing outside the
   game changes. The diagonal/vertical/look/inventory letters never had
   an existing meaning, so those are unconditional aliases. --- */
function directionShortcut(word) {
    return function (terminal) {
        return TerminalShell.commands['go'](terminal, word);
    };
}
TerminalShell.commands['ne'] = directionShortcut('north-east');
TerminalShell.commands['nw'] = directionShortcut('north-west');
TerminalShell.commands['se'] = directionShortcut('south-east');
TerminalShell.commands['sw'] = directionShortcut('south-west');
TerminalShell.commands['u']  = directionShortcut('up');
TerminalShell.commands['d']  = directionShortcut('down');
TerminalShell.commands['l']  = function (terminal) { return TerminalShell.commands['look'](terminal); };
TerminalShell.commands['i']  = function (terminal) { return TerminalShell.commands['inventory'](terminal); };

TerminalShell.commands['n'] = function (terminal, nick) {
    if (Adventure.location && Adventure.location.exits && ('north' in Adventure.location.exits)) {
        return TerminalShell.commands['go'](terminal, 'north');
    }
    return TerminalShell.commands['next'](terminal, nick);
};
TerminalShell.commands['s'] = function (terminal, nick) {
    if (Adventure.location && Adventure.location.exits && ('south' in Adventure.location.exits)) {
        return TerminalShell.commands['go'](terminal, 'south');
    }
    terminal.printError('Unrecognized command. Note that most Linux CLI commands tend to be all lowercase. Type "help" for assistance.');
};
TerminalShell.commands['e'] = function (terminal, nick) {
    if (Adventure.location && Adventure.location.exits && ('east' in Adventure.location.exits)) {
        return TerminalShell.commands['go'](terminal, 'east');
    }
    terminal.printError('Unrecognized command. Note that most Linux CLI commands tend to be all lowercase. Type "help" for assistance.');
};
TerminalShell.commands['w'] = function (terminal, nick) {
    if (Adventure.location && Adventure.location.exits && ('west' in Adventure.location.exits)) {
        return TerminalShell.commands['go'](terminal, 'west');
    }
    terminal.printError('Unrecognized command. Note that most Linux CLI commands tend to be all lowercase. Type "help" for assistance.');
};
TerminalShell.commands['x'] = function (terminal, nick) {
    // 'x <noun>' means "examine <noun>", the standard adventure-game
    // shorthand -- the pre-existing Twitter joke this letter meant never
    // took an argument, so an argument is an unambiguous signal. Bare
    // 'x' keeps its original meaning.
    if (arguments.length > 1) {
        return TerminalShell.commands['examine'].apply(TerminalShell, arguments);
    }
    return TerminalShell.commands['twitter'](terminal, nick);
};

/* In-game verb list, since none of this was discoverable before. */
TerminalShell.commands['verbs'] = TerminalShell.commands['commands'] = function (terminal) {
    terminal.print('Adventure verbs: go (or n/s/e/w/ne/nw/se/sw/u/d), look (l), examine (x),');
    terminal.print('get, drop, open, light, eat, inventory (i), talk, shoot, fish, sleep,');
    terminal.print('promote, reload, save, load, score.');
    terminal.print('Directions also work bare -- try just typing n, s, e, or w.');
};

TerminalShell.commands['inventory'] = TerminalShell.commands['inv'] = function (terminal, nick) {
	terminal.print('You are armed with a ' + knifename + ' and a ' + gunname + '.');
    if (!Adventure.status.lamp) {
        terminal.print('You have an unlit lamp.');
    } else {
        terminal.print('Your lamp is already lit!');
    }
    if (Adventure.status.rod) {
        terminal.print('You have a long, firm rod. For fishing that is.');
    }
	if (Adventure.status.license) {
		terminal.print('You were even licensed to fish.');
	}
    if (Adventure.status.fish) {
        terminal.print('In fact, you caught a fish with it. The fish is squirming around in your pants. It makes you feel funny.');
    }
    if (!Adventure.status.grenade1) {
        terminal.print('Your grenade pouch is empty.');
    } else {
        if (!Adventure.status.grenade2) {
			terminal.print('You feel a warm radiance from the Holy Hand Grenade of Antioch. Hopefully that radiance isn\'t radioactive.');
		} else {
			terminal.print('You had the Holy Hand Grenade of Antioch, but you explodinated someone with it. Those were happy times and the Lord surely approved.');			
		}
    }
    if (!Adventure.status.amulet1) {
        terminal.print('You wish you were wearing something around your neck. Nathan Drake looks cool with that ring around his neck.');
    } else {
        if (!Adventure.status.amulet2) {
			terminal.print('The Amulet of Yendor is around your neck. It feels heavy in a metaphysical sense, but it looks cool and your Twitchy subscribers like it!');
		} else {
			terminal.print('There is a ruined amulet around your neck. It makes you sad.');			
		}
    }
    if (!Adventure.status.cube) {
        terminal.print('You feel lonely, like there is both a void in your inventory and in your heart.');
    } else {
        terminal.print('Your Companion Cube is happy to see you!');
    }
	terminal.print('You also have a fake mustache made from cat hair. Don\'t ask me why. It doesn\'t make sense. Ask Jane Jensen.');
};

TerminalShell.commands['light'] = function (terminal, nick) {
	let cmd_args = Array.prototype.slice.call(arguments);
    cmd_args.shift(); // terminal
    if (cmd_args.includes("lamp") || cmd_args.includes("candle") || cmd_args.includes("flashlight")) {
        if (!Adventure.status.lamp) {
            terminal.print('You set your lamp ablaze.');
            Adventure.status.lamp = true;
        } else {
            terminal.print('Your lamp is already lit!');
        }
    } else {
        terminal.print('Light what?');
    }
};

TerminalShell.commands['open'] = function (terminal, nick) {
	let cmd_args = Array.prototype.slice.call(arguments);
    cmd_args.shift(); // terminal
    if (cmd_args.includes("mailbox")) {
        if (Adventure.location == Adventure.rooms[13]) {
            if (Adventure.status.mailbox) {
                terminal.print('You open the mailbox.');
                Adventure.status.mailbox = false;
            } else {
                terminal.print('The mailbox was already open, but you tried to see if you could open another smaller mailbox within the mailbox, but this is not Inception. It does not work. You merely sprain your wrist and your brain.');
            }
        } else {
            terminal.print('You examine a world in which a mailbox existed in this location, or at least within this virtual world. Alas, it does not. And you are not Neo.');
        }
    } else if (cmd_args.includes("altar") || cmd_args.includes("religious") || cmd_args.includes("text")) {
		if (Adventure.location == Adventure.rooms[47]) { 
			terminal.print('You examine the altar thoroughly. There are no obvious openings. There is no keyhole. But surely there must be a mysterious item hidden inside.');
			terminal.print(' ');
			terminal.print('Then you apply moon logic and check your inventory to just try using any random object with the altar. You tickle the altar with your cat-hair moustache. The altar giggles and opens up revealing THE HOLY GRAIL!');
			terminal.print(' ');
			terminal.print('Surely this will make you immortal in this game.');
			terminal.print(' ');
			terminal.print('But Nic Cage swoops in, grabs it and disappears. You didn\'t even get to tell him how much you loved him in The Unbearable Weight of Massive Talent.');
		} else {
			terminal.print('I don\'t see any altar here to open.');
		}
    } else if (cmd_args.includes("ammo")) {
        terminal.print('You pry apart a bullet expecting to find black powder inside. Perhaps you had some clever Mythbusters plan on how to make an improvised explosive. But inside the bullet you only find pixels. You have an existential crisis.');
    } else if (cmd_args.includes("amulet")) {
        if (Adventure.status.amulet1) {
            if (!Adventure.status.amulet2) {
				terminal.print('You pry open the amulet. A burst of magical energy dissipates and you are left with a broken shell.');
				terminal.print(' ');
				terminal.print('You hope it wasn\'t useful or needed.');
				Adventure.status.amulet2 = false;
			} else {
				terminal.print('You look at the dented and destroyed Amulet of Tendor. It literally took a bullet for you and all the power that was once inside it is now gone.');
				terminal.print(' ');
				terminal.print('You pry open the dead husk of the amulet to find nothing inside.');
			}
        } else if (Adventure.location == Adventure.rooms[7]) {      
            terminal.print('You would have to get the amulet in the room first.');
        } else {
            terminal.print('What amulet? I don\'t see any amulet here to open.');
        }
    } else if (cmd_args.includes("art") || cmd_args.includes("artwork")) {
        terminal.print('You cannot open the artwork without destroying it. Destroying art is senseless.');
    } else if (cmd_args.includes("bar")) {
		terminal.print('You apply for a liquor license and then open a bar. But your programmers get way too drunk. You need more restraint to maintain the Ballmer peak.');
		xkcdDisplay(terminal, 1534);
    } else if (cmd_args.includes("bed")) {
        if (Adventure.location == Adventure.rooms[13]) { 
			terminal.print('There is a bed but it doesn\'t really open. What do you mean? Are you trying to open relationship?');
		} else {
			terminal.print('There is no bed here to open.');
		}
    } else if (cmd_args.includes("book")) {
		terminal.print('Sure, just don\'t let the 30 judging teachers leering down on you...');
		xkcdDisplay(terminal, 2215);
    } else if (cmd_args.includes("bomb")) {
		if (Adventure.location == Adventure.rooms[50]) { 
			terminal.print('You open the bomb to discover that it runs on some form of electricity.');
		} else {
			terminal.print('I don\'t see any bomb to open. This is Hostage Rescue.');
		}
    } else if (cmd_args.includes("cabinet")) {
		if (Adventure.location == Adventure.rooms[16]) {
			terminal.print('It takes both a miracle and an act of Congress to open that cabinet.');
		} else {
			terminal.print('There is no cabinet here to open.');
		}
    } else if (cmd_args.includes("camper") || cmd_args.includes("cheater") || cmd_args.includes("terrorist")) {
        terminal.print('They do not open up, not even to their therapist.');
    } else if (cmd_args.includes("crate") || cmd_args.includes("crates")) {
		if (Adventure.location == Adventure.rooms[48]) { 
			terminal.print('They are full of useless junk like GECKs and water chips.');
		} else {
			terminal.print('There is no crate here to open.');
		}
    } else if (cmd_args.includes("cave") || cmd_args.includes("CAVE")) {
		if (Adventure.location == Adventure.rooms[61]) { 
			terminal.print('The cave is already open. By definition, a cave has an aperature. Aperature Labs™ confirmed! Half-Life 3 confirmed!');
		} else {
			terminal.print('I don\'t see any cave here. Not even Cave Johnson despite all the Valve references I have in here. Maybe I do need to work in a Cave Johnson easter egg or reference somewhere at a later date.');
		}
    } else if (cmd_args.includes("computer") || cmd_args.includes("terminal") || cmd_args.includes("WOPR")) {
		terminal.print('If you really want to see what makes a computer work, read the source code.');
	} else if (cmd_args.includes("crate") || cmd_args.includes("crates") || cmd_args.includes("Eden") || cmd_args.includes("eden") || cmd_args.includes("chip") || cmd_args.includes("GECKs") || cmd_args.includes("gecks") || cmd_args.includes("geck") || cmd_args.includes("GECK") || cmd_args.includes("chaos")) {
		terminal.print('You open the crates and only find worthless jump like water chips, GECKs, and such.');
    } else if (cmd_args.includes("cube")) {
        if (!Adventure.status.cube) {
            if (Adventure.location == Adventure.rooms[9]) {
                terminal.print('You should get the cube first.');
            } else {
                terminal.print('What cube? I don\'t see any cubes here.');
            }
        } else {
            terminal.print('You want the Companion Cube to open up to you. You remember a Brene Brown book that said you should allow yourself to be vulnerable so that others know it is safe for them to be vulnerable. Maybe you should \'talk cube\'.');
        }
    } else if (cmd_args.includes("dave") || cmd_args.includes("Dave") || cmd_args.includes("DAVE")) {
		if (Adventure.location == Adventure.rooms[25]) { 
			terminal.print('Dave opens up about his feelings for Sandy.');
		} else {
			terminal.print('Dave\'s not here man.');
		}
    } else if (cmd_args.includes("dog") || cmd_args.includes("food")) {
		if (Adventure.location == Adventure.rooms[53]) { 
			terminal.print('You open the dog food. You can eat it now. I wonder what else you can eat in this game?');
		} else {
			terminal.print('I don\'t see any dog food to open.');
		}
    } else if (cmd_args.join(' ') == "door policy") {
		terminal.print('Sure, the door is open for NOW...');
		xkcdDisplay(terminal, 1218);
    } else if (cmd_args.includes("door")) {
		terminal.print('Are you a raptor?');
		xkcdDisplay(terminal, 135);
	} else if (cmd_args.includes("ender") || cmd_args.includes("Ender")) {
		terminal.print('Ender does not open up easily after everything he has been through and how society has judged him.');
    } else if (cmd_args.includes("eyes")) {
		terminal.print('I presumed your eyes were already open. Closing your eyes is a good way to get eaten by a Grue.');
    } else if (cmd_args.includes("fire")) {
		terminal.print('Fire naturally gravitates to open relationships.');
		xkcdDisplay(terminal, 1228);
    } else if (cmd_args.includes("flashbang")) {
        if (Adventure.location == Adventure.rooms[34]) { 
			terminal.print('You pry open the flashbang. It explodes in your face blinding you. You scream and cuss on the stream, but thankfully don\'t say \'the gamer word\'. But while blinded and screaming you are shot dead by the terrorist team.');
			gameover();
			Adventure.goTo(terminal, 957);
		} else {
			terminal.print('There is no flashbang here to open. Are you so blindded from previous incidents from flashbangs that you can\'t tell if they are or are not present?');
		}
	} else if (cmd_args.includes("Francis") || cmd_args.includes("francis") || cmd_args.includes("Zoey") || cmd_args.includes("zoey") || cmd_args.includes("Louis") || cmd_args.includes("louis")) {
		if (Adventure.location == Adventure.rooms[58]) {
			terminal.print('Okay Scully, you open their bodies and perform an autopsy. The cause of death seems to be government conspiracy caused by The Smoking Man, but there is not enough evidence for Skinner to take action.');
		} else {
			terminal.print('I do not see them here.');
		}
	} else if (cmd_args.includes("gabe") || cmd_args.includes("gaben") || cmd_args.includes("GabeN") || cmd_args.includes("Gaben")) {
		if (Adventure.location == Adventure.rooms[40]) { 
			terminal.print('GabeN is shy and doesn\'t really open up.');
		} else {
			terminal.print('I don\'t see Gabe here.');
		}
    } else if (cmd_args.includes("glados") || cmd_args.includes("GLaDOS")) {
		if (Adventure.location == Adventure.rooms[17]) { 
			terminal.print('GLaDOS unsurprisingly resists being dissected, even for Science™!');
		} else {
			terminal.print('You do not see GLaDOS. But some people believe she is all around, always watching and recording for Science™.');
		}
    } else if (cmd_args.includes("green") || cmd_args.includes("tentacle") || cmd_args.includes("Green") || cmd_args.includes("Tentacle")) {
		if (Adventure.location == Adventure.rooms[25]) { 
			terminal.print('Usually the tentacle opens you, not the other way around. Either way, this isn\'t hentai.');
		} else {
			terminal.print('There are no Green Tentacles here. What kind of game do you think you are playing and what kind of drugs are you taking?');
		}
    } else if (cmd_args.includes("grenade")) {
        if (Adventure.status.grenade1) {
            if (!Adventure.status.grenade2) {
				terminal.print('You crack the Holy Hand Grenade of Antioch open and amazingly enough you don\'t explodinate yourself. However, It was not in line with the scriptures and was blasphemous in the eyes of the Lord. He smites you dead.');
				gameover();
				Adventure.goTo(terminal, 956);
  			} else {
				terminal.print('You used it to explodinate someone. Remember?');	
			}
        } else if (Adventure.location == Adventure.rooms[47]) {      
            terminal.print('It is sitting on the altar shining in brilliant radiance. You have to pick it up before you can open it.');
        } else {
            terminal.print('I don\'t see any grenade here to open.');
        }
    } else if (cmd_args.includes("grue") || cmd_args.includes("Grue")) {
        terminal.print('How are you going to open up a Grue when you can\'t even see one?');
        terminal.print(' ');
        terminal.print('You invite one out in the open.');
		terminal.print(' ');
		terminal.print('You have been eaten by a Grue.');
        gameover();
        Adventure.goTo(terminal, 666);
    } else if (cmd_args.includes("gun") || cmd_args.includes("rifle") || cmd_args.includes("deagle") || cmd_args.includes("tec-7") || cmd_args.includes("shotgun") || cmd_args.includes("MAC-10") || cmd_args.includes("MP7-11") || cmd_args.includes("carbine") || cmd_args.includes("weapon")) {
        terminal.print('You open your weapon, and clean it. Proper maintenance is important, but maybe not while people are actively trying to kill you. You quickly put it back together.');
    } else if (cmd_args.includes("house")) {
		terminal.print('Are you trying to get into the house via ssh again?');
		xkcdDisplay(terminal, 530);
    } else if (cmd_args.includes("invitation")) {
        terminal.print('You have an open invitation to come back here anytime.');
    } else if (cmd_args.includes("knife") || cmd_args.includes("dagger") || cmd_args.includes("daggers") || cmd_args.includes("baymax-onet")) {
		terminal.print('Your ' + knifename + ' doesn\'t really open up. It is like your father in that regard.');
    } else if (cmd_args.includes("lamp")) {
        if (!Adventure.status.lamp) {
            terminal.print('You do not need to open it first. Just light it.');
        } else {
            terminal.print('It is an old school Cranky Gamer brand lamp and it is currently lit. You do not need to open it again. A lit lamp saves you from Grues. You channel your inner Brick Tamland and express "I love lamp! I love lamp!"');
        }
    } else if (cmd_args.includes("larry") || cmd_args.includes("Larry")) {
        if (Adventure.location == Adventure.rooms[22]) { 
			terminal.print('I think Larry is trying to get ladies to open up. He is trying unsuccessfully.');
		} else {
			terminal.print('I don\'t see a Larry here.');
		}
    } else if (cmd_args.includes("leaflet")) {
        if (Adventure.status.mailbox) {
            terminal.print('I don\'t see a leaflet. You must have ESPN and be a psychic to know there is a leaflet in this game when you haven\'t discovered it.');
        } else {
            terminal.print('You do not need to open it. You can simply read it.');
        }
    } else if (cmd_args.includes("leopard")) {
        if (Adventure.location == Adventure.rooms[16]) { 
			terminal.print('The leopard seems to be missing. You begin to wonder if Grues also eat leopards.');
		} else {
			terminal.print('You dissect the leopard. Leopard populations in Asia and northern Africa are listed as endangered under the Endangered Species Act. They are also threatened in another 18 countries. You are arrested and then placed in a Steel Cage Match with the WWF, the World Widelife Fund. Everyone cheers, including your Twitchy subscribers, as you are beaten to a pulp for hurting a pretty kitty who is endangered.<br/><br/>');
			gameover();
            Adventure.goTo(terminal, 982);
		}
    } else if (cmd_args.includes("me") || cmd_args.includes("myself") || cmd_args.includes("self")) {
        terminal.print('You spend some time in therapy and self reflection. You go on a voyage of eat, pray, love. You wonder if you can eat, pray and love in this game. Either way, you put in the work and learn how to truly open yourself up to others. You find this actually helps you gain more Twitchy subscribers over time.');
    } else if (cmd_args.includes("mic")) {
		xkcdDisplay(terminal, 785);
    } else if (cmd_args.includes("mind")) {
        terminal.print('I tried keeping an open mind but my brain kept falling out.');
		xkcdDisplay(terminal, 212);
    } else if (cmd_args.includes("mud") || cmd_args.includes("MUD")) {
		terminal.print('You open another browser tab to play the MUD and realize you enjoy roleplaying there.');
		terminal.print(DOM.el('<iframe src="https://aarchonmud.com/webclient/" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
    } else if (cmd_args.includes("mustache") || cmd_args.includes("moustache")) {
        terminal.print('You do not see any way to open, nor really use the mustache.');
    } else if (cmd_args.includes("ninja")) {
        terminal.print('You express verbally into the seemingly empty room that you would like a ninja to open up you. No one responds but you suspect the ninja appreciates someone acknowledging them, even though their entire job is to be unseen.');
    } else if (cmd_args.includes("petunina") || cmd_args.includes("petuninas") || cmd_args.includes("flower") || cmd_args.includes("flowers") || cmd_args.includes("whale")) {
        if (Adventure.location == Adventure.rooms[42]) {
			terminal.print('It is already explodinated everywhere. There is nothing really to open.');
		} else {
			terminal.print('I don\'t see that here.');
		}
    } else if (cmd_args.includes("plan") || cmd_args.includes("plans")) {
        if (Adventure.location == Adventure.rooms[16]) { 
			terminal.print('Thankfully you have your lamp because the lights are out in this basement. You are quite curious about the plans. There was some moon logic involving 14 complicated inventory pieces that I will skip over, but you unlock the filing cabinet. Even inside of that cabinet the plans are futher locked in a display case and you are NOT going through all those puzzles again to unlock another lock. You CAN at least now see the plans in the display case though they are typed in a small, smeared font.');
			terminal.print(' ');
			terminal.print('The plans are in very boring legalese but they make it clear your house must be demolished for the greater good.');
		} else {
			terminal.print('The plans are clearly on display for anyone to see and talk to them. They just are not on display here, nor do you know where they are on display. But you are assured you could in theory see and talk to the plans clearly on display.');
		}
    } else if (cmd_args.includes("pod") || cmd_args.includes("bay")) {
        terminal.print('I am sorry Dave. I am afraid I can\'t do that.');
		let halSound = new Audio('hal.mp3');
		halSound.play();
		DOM.qs('#screen').style.background = 'url(hal.jpg) center no-repeat';
    } else if (cmd_args.includes("pond")) {
		if (Adventure.location == Adventure.rooms[63]) { 
			terminal.print('You try to channel your inner Moses and split the water. It does not work. The fishes in the pond laugh at you.');
		} else {
			terminal.print('There is no pond here to open up.');
		}
    } else if (cmd_args.includes("portal")) {
        if (Adventure.location == Adventure.rooms[14] || Adventure.location == Adventure.rooms[26]) { 
			terminal.print('The portal is gone and you don\'t have the portal gun.');
		} else {
			terminal.print('What portal?');
		}		
    } else if (cmd_args.includes("relationship") || cmd_args.includes("marriage")) {
        terminal.print('Polyamory is love, but it takes work.');
		xkcdDisplay(terminal, 592);
    } else if (cmd_args.includes("reddit") || cmd_args.includes("Reddit")) {
		terminal.print('You open Reddit and read comments. You immediately regret it.');
    } else if (cmd_args.includes("rod")) {
        if (Adventure.status.rod) {
			terminal.print('Your rod does not have any hidden compartments.');
        } else {
            terminal.print('You do not currently have a fishing rod to open');
        }
    } else if (cmd_args.includes("rube") || cmd_args.includes("Rube") || cmd_args.includes("goldberg") || cmd_args.includes("Goldberg") || cmd_args.includes("device")) {
		if (Adventure.location == Adventure.rooms[33]) { 
			terminal.print('The complexity of the machine is beyond human comprehension. It makes about as much sense as Bob Dylan describing string theory via interpretive dance. You cannot open it.');
		} else {
			terminal.print('You see no such thing here, unless you count the insane and illogical map of rooms you are navigating. But let\'s not discuss the meta too much.');
		}
    } else if (cmd_args.includes("season")) {
        terminal.print('I\'m hunting hurricanes. And wabbits.');
		xkcdDisplay(terminal, 2353);
    } else if (cmd_args.includes("secret")) {
        terminal.print('An open secret is an oxymoron like virtual reality, peacekeeper missle or Microsoft Works.');
		xkcdDisplay(terminal, 46);
    } else if (cmd_args.includes("sesame")) {
        terminal.print('Sesame Street?');
    } else if (cmd_args.includes("source")) {
        terminal.print('Stallman approves.');
		xkcdDisplay(terminal, 225);
    } else if (cmd_args.includes("sexy") || cmd_args.includes("spray")) {
        terminal.print('It is two dimensional and does not open up. Some people would say the same about you after your relationships fell apart.');
    } else if (cmd_args.includes("sign")) {
        terminal.print('There is nothing to open up. It is just a sign. You can try to interpret its meaning on a deeper level, but that is up to you.');
    } else if (cmd_args.includes("sky") || cmd_args.includes("skybox")) {
        terminal.print('The sky is already open.');
    } else if (cmd_args.includes("spy") || cmd_args.includes("Spy")) {
        terminal.print('You try to get the Spy to open up. You call out "Hello Spy!" and you hear a plant respond "what are you talking about? There are no spies here!"');
    } else if (cmd_args.includes("standard")) {
        terminal.print('Why are there so many competing standards? Why don\'t we make a new one that combines all the best apsects of the others?.');
		xkcdDisplay(terminal, 927);
    } else if (cmd_args.includes("team") || cmd_args.includes("teammate") || cmd_args.includes("teammates")) {
        terminal.print('They do not open up or communicate much. Perhaps that is why you don\'t do well as a team.');
    } else if (cmd_args.includes("therapist") || cmd_args.includes("counselor") || cmd_args.includes("eliza") || cmd_args.includes("Eliza")) {
        terminal.print('You open tp a therapist and amazingly enough I have a therapist built-in. Eliza is one of the first chat-bots. It is very old and very simple, but it is meant to emulate talking to a therapist. What is craazy is that it was programmed from 1964-6. For a frame of reference, MS-DOS didn\'t come out in 1980. Consider the exponential curve of technology. Eliza was being developed 16 years before we really had DOS.');
		TerminalShell.commands['curl'](terminal, "https://enderandrew.com/eliza/");
    } else if (cmd_args.includes("twitchy") || cmd_args.includes("Twitchy") || cmd_args.includes("subscriber") || cmd_args.includes("subscribers") || cmd_args.includes("chat")) {
        terminal.print('You open up to your Twitchy subscribers. They enjoy the discourse, but you should also focus on the game.');
    } else if (cmd_args.includes("up")) {
		terminal.print('I once tried to open down. Things spilled everywhere.');
    } else if (cmd_args.includes("window")) {
		terminal.print('You owe Bill Gates a nickel. That sounds like a pane in the glass.');
    } else if (cmd_args.includes("wound")) {
        terminal.print('That sounds messy.');
		xkcdDisplay(terminal, 1468);
    } else if (cmd_args.includes("zombie") || cmd_args.includes("zombies")) {
		if (Adventure.location == Adventure.rooms[49]) { 
			terminal.print('You do not want to open the zombies up. Are you trying to spread the infection even more?');
		} else {
			terminal.print('The only zombie is a zombie cow in the far distance that wants to eat "GRRRRAAAAIIIIIINNNNNNSSSSSS...."');
		}
	} else {
        terminal.print('Open what?');
    }
};

TerminalShell.commands['examine'] = function (terminal, nick) {
	let cmd_args = Array.prototype.slice.call(arguments);
    cmd_args.shift(); // terminal
    if (cmd_args.includes("altar")) {
		if (Adventure.location == Adventure.rooms[47]) { 
			terminal.print('The altar is well made. It is carved out of acacia wood with expert craftsmanship. There is a gold inlay. There is a secret code which only The Illuminati, high-ranking Freemasons and Nick Cage could decipher leading you to open the box and reveal another mystery. But that is for another time and perhaps the sequel. For the purpose of this game, the altar only serves to showcase the Holy Hand Grenade of Antioch.');
		} else {
			terminal.print('I don\'t see any altar here.');
		}
    } else if (cmd_args.includes("ammo") || cmd_args.includes("ammunition")) {
		if (Adventure.location == Adventure.rooms[43]) { 
			terminal.print('It is ammo for your ' + gunname + ' and surely not some type of trap. Extra ammo is always handy. This is a normal shooter and there is no reason to suspect this would be some weird trap.');
		} else {
			terminal.print('I don\'t see ammo here.');
		}
    } else if (cmd_args.includes("amulet")) {
        if (Adventure.status.amulet1) {
            if (!Adventure.status.amulet2) {
				terminal.print('It looks rather dashing around your neck. Apparently you are supposed to take this to the Astral Plane. You hope that isn\'t where they have moved the hostages.');
			} else {
				terminal.print('You had one and it was shot. Remember?');	
			}
        } else if (Adventure.location == Adventure.rooms[7]) {      
            terminal.print('This mysterious talisman is the object of your quest, or at least someone\'s quest in Nethack. It is said to possess powers which mere mortals can scarcely comprehend, let alone utilize. The gods will grant the gift of immortality to the adventurer who can deliver it from the depths of Moloch\'s Sanctum and offer it on the appropriate high altar on the Astral Plane');
        } else {
            terminal.print('What amulet? I don\'t see any amulet here.');
        }
    } else if (cmd_args.includes("art") || cmd_args.includes("artwork")) {
        terminal.print('The visuals are quite stunning. Sure this sequel took years and years to make. And I understand that you can\'t see the graphics because you are playing through the abstraction of a text-based interface. You are missing out! A talented writer would describe the graphics in such a way that would be timeless, leveraging the unparalleled processing power of the human imagination.<br/><br/>I will just tell you IGN would give the graphics a very positive review.');
    } else if (cmd_args.includes("bar") || cmd_args.includes("lefty's") || cmd_args.includes("Lefty's")) {
		if (Adventure.location == Adventure.rooms[22]) { 
			terminal.print('From the exterior and what you can see looking through the windows, Lefty\'s bar is just seedy enough to be a fun dive bar, while not creeping you out. A refreshing adult beverage sounds lovely right now. But the bar is closed. You are frustrated and disappointed and then remembered there is actively gunfire in the area. Perhaps that is why they are closed. Maybe you should do something about that gunfire. That poor Larry fellow seems clueless however since he hasn\'t sought shelter.');
		} else {
			terminal.print('The only bar you see is a very, VERY low bar for my puns.');
		}
    } else if (cmd_args.includes("bed")) {
        terminal.print('The bed looks super comfortable. You can sleep by typing sleep.');
    } else if (cmd_args.includes("bomb")) {
		if (Adventure.location == Adventure.rooms[50]) { 
			terminal.print('Somebody set up us the bomb. We get signal. What? Main screen turn on. It\'s you!!!! How are you gentlemen! All your base are belong to us. You are on the way to destruction. What you say? You have no chance to survive. Make your time.');
		} else {
			terminal.print('I don\'t see any bomb. This is Hostage Rescue.');
		}
    } else if (cmd_args.includes("cabinet")) {
		if (Adventure.location == Adventure.rooms[16]) { 
			terminal.print('The cabinet is not only locked, but rusty and a bit gross after being stored in a basement lavatory for so many years.');
		} else {
			terminal.print('I don\'t see any cabinet here.');
		}
    } else if (cmd_args.includes("cave") || cmd_args.includes("CAVE")) {
		if (Adventure.location == Adventure.rooms[61]) { 
			terminal.print('Colossal Cave, or Adventure or ADVENT basically invented the text-adventure genre. There are many remakes that add more content and maximum points. It is one of the very first computer games of any kind and was designed on a PDP-10 mainframe. You cannot enter or explore the cave in this game. Maybe for a sequel I may expand with an underground, but not today. Ken and Roberta Williams are making a modern remake of it. If you are curious about gaming history, check it out.');
		} else {
			terminal.print('I don\'t see any cave here. Not even Cave Johnson despite all the Valve references I have in here. Maybe I do need to work in a Cave Johnson easter egg or reference somewhere at a later date.');
		}		
    } else if (cmd_args.includes("cheater")) {
        terminal.print('The cheater got a VAC ban and is gone. You cannot examine them. I can\'t believe someone would try to cheat at this game!');
    } else if (cmd_args.includes("computer") || cmd_args.includes("terminal") || cmd_args.includes("WOPR")) {
        if (Adventure.location == Adventure.rooms[6]) { 
			terminal.print('Reddit really is a mixed bag. It depends what subreddit you go to. But here you go:');
			window.open('https://reddit.com/r/xkcd', '_newtab');
		} else if (Adventure.location == Adventure.rooms[37]) { 
			terminal.print('That MUD looks fun. Maybe you should play that instead. Why not a game within a game?');
			terminal.print(DOM.el('<iframe src="https://aarchonmud.com/webclient/" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
		} else if (Adventure.location == Adventure.rooms[42]) { 
			terminal.print('That computer is no more. Now we will never know the question to the ultimate answer to life, the universe and everything.');
		} else if (Adventure.location == Adventure.rooms[45]) { 
			terminal.print('You example WOPR. The computer just wants to play games. You like playing games? What harm is that?');
			terminal.print(' ');
			terminal.print('Oh wait, this one wants to start a nuclear war. That is the harm in that.');
			terminal.print(' ');
			terminal.print('The only winning move is not to play, but you played.');
			gameover();
			Adventure.goTo(terminal, 977);
		} else if (Adventure.location == Adventure.rooms[61]) { 
			terminal.print('This isn\'t a personal computer. This is a PDP-10 mainframe. How cool is that?');
		} else {
			terminal.print('Do you want to examine your computer, the computer within your computer or the exploded computer within the computer that is also within another computer? Either way, I won\'t allow it. No recursing!');
			xkcdDisplay(terminal, 244);
		}
	} else if (cmd_args.includes("crate") || cmd_args.includes("crates") || cmd_args.includes("Eden") || cmd_args.includes("eden") || cmd_args.includes("chip") || cmd_args.includes("GECKs") || cmd_args.includes("gecks") || cmd_args.includes("geck") || cmd_args.includes("GECK") || cmd_args.includes("chaos")) {
		terminal.print('There is another crate full of acrons and another full of Chaos Emeralds. This is a waste of time, clearly.');
    } else if (cmd_args.includes("cube")) {
        if (!Adventure.status.cube) {
            if (Adventure.location == Adventure.rooms[9]) {
                terminal.print('The Companion Cube is just setting there waiting for someone to get the cube. It looks sad and listful like a puppy dog waiting for someone to play with it.');
            } else {
                terminal.print('What cube? I don\'t see any cubes here.');
            }
        } else {
            terminal.print('The Companion Cube is so happy to be traveling with you.');
        }
    } else if (cmd_args.includes("dave") || cmd_args.includes("Dave") || cmd_args.includes("DAVE")) {
		if (Adventure.location == Adventure.rooms[25]) { 
			terminal.print('Despite rumors to the contrary, his head does not appear to be made out of tuna, nor to be tuna-shapen.');
		} else {
			terminal.print('Dave\'s not here man.');
		}
    } else if (cmd_args.includes("dog") || cmd_args.includes("food")) {
		if (Adventure.location == Adventure.rooms[53]) { 
			terminal.print('You search through the bowl of food and find a secret decoder ring. You use it to decode a message scratched into a wall. It says COMMANDER KEEN THINKS YOURE DOPEFISH.');
		} else {
			terminal.print('I don\'t see any dog food.');
		}
	} else if (cmd_args.includes("ender") || cmd_args.includes("Ender")) {
		terminal.print('There is some sort of ear piece he is wearing. While he fully surveyed the battlefield and connected with every member of the squad, you notice that he was also giving attention to some sort of voice in his ear. Before you can examine him further he is gone.');
    } else if (cmd_args.includes("flashbang")) {
        if (Adventure.location == Adventure.rooms[34]) { 
			terminal.print('Why would you look at something that blinded you? It is used and no longer useful to anyone else. You should move on before someone takes advantage of your temporary blindness and shoots you.');
		} else {
			terminal.print('There is no flashbang here. Nor will I make them available to you as a player. Nor do I allow you to control buy mode. There are items you can acquire to help you, but you have to get more creative.');
		}
	} else if (cmd_args.includes("Francis") || cmd_args.includes("francis")) {
		if (Adventure.location == Adventure.rooms[58]) { 
			terminal.print('Francis is purple. You are not sure why, but he is. Is this a glitch or is there something unique about this body? Are they an alien? Is this a contagious disease? Are you going to catch something communicable and die just from examining a body?');
			terminal.print('Surely I wouldn\'t be so cruel. I took the time to write all these descriptios and I want to encourage the players to examine things. I shouldn\'t kill a player just for examining something.');
			terminal.print('But while I was voicing my inner monologue I distracted you. You didn\'t hear the shuffling sounds of belts from the straight jacket. The Screamer is upon you. The howl and before you know it an a horde of infected are upon you. Really? Zombies? That is so cliche. But they killed you none-the-less.');
			gameover();
			Adventure.goTo(terminal, 972);
		} else {
			terminal.print('Deadpool is shouting "Where is Francis?" I am wondering the same thing because he isn\'t in this room.');
		}
	} else if (cmd_args.includes("gabe") || cmd_args.includes("gaben") || cmd_args.includes("GabeN") || cmd_args.includes("Gaben")) {
		if (Adventure.location == Adventure.rooms[40]) { 
			terminal.print('You stare longingly at his majestic beard. It really is him. He gives you a Steam Deck and asks that you kindly move along. He is shy.');
		} else {
			terminal.print('I don\'t see Gabe here.');
		}
    } else if (cmd_args.includes("glados") || cmd_args.includes("GLaDOS")) {
		if (Adventure.location == Adventure.rooms[17]) { 
			terminal.print('GLaDOS is no longer a potato and has been restored to her former dangerous and shiny glory. Some people think her robotic body suspended from the ceiling is meant to represent a woman in bondage, perhaps implying that GLaDOS does not have full control. While villanous, she may be bound by something else. It adds a wonderful depth to her chaacter if you think that visual design is intentional. You could perhaps ask GLaDOS what she thinks of that interpretation if she were not actively trying to murder you for Science™');
		} else {
			terminal.print('You do not see GLaDOS. But some people believe she is all around, always watching and recording for Science™.');
		}
    } else if (cmd_args.includes("green") || cmd_args.includes("tentacle") || cmd_args.includes("Green") || cmd_args.includes("Tentacle")) {
		if (Adventure.location == Adventure.rooms[25]) { 
			terminal.print('You don\'t see a lot of other giant walking tentacles for the sake of comparison, but he is bouncing around almost as if dancing and seems mostly harmless.');
		} else {
			terminal.print('There are no Green Tentacles here. What kind of game do you think you are playing and what kind of drugs are you taking?');
		}
    } else if (cmd_args.includes("grenade")) {
        if (Adventure.status.grenade1) {
            if (!Adventure.status.grenade2) {
				terminal.print('It feels warm and radiant in your hands. You hope that isn\'t radiation. Up close in your hands you can see finely engraved instructions.');
				terminal.print('First shalt thou take out the Holy Pin. Then shalt thou count to three, no more, no less. Three shall be the number thou shalt count, and the number of the counting shall be three. Four shalt thou not count, neither count thou two, excepting that thou then proceed to three. Five is right out. Once the number three, being the third number, be reached, then lobbest thou thy Holy Hand Grenade of Antioch towards thy foe, who, being naughty in my sight, shall snuff it.');
				terminal.print('And yes, I know Randall suggested we shouldn\'t blindly quote Monty Python all the time. But I am doing it here.');
				xkcdDisplay(terminal, 16);
			} else {
				terminal.print('You used it to explodinate someone. Remember?');	
			}
        } else if (Adventure.location == Adventure.rooms[47]) {      
            terminal.print('It is sitting on the altar shining in brilliant radiance. It seems terrifying and yet inviting. You understand how Indy must have felt when he saw the Ark of the Covenant.');
        } else {
            terminal.print('I don\'t see any grenade here.');
        }
    } else if (cmd_args.includes("grue") || cmd_args.includes("Grue")) {
        terminal.print('You are quite adept and realize there are grues hiding, even in text-only Counter Strike. You look at it.');
        terminal.print(' ');
        terminal.print('The Grue looks at you.');
        terminal.print(' ');
        terminal.print('"Hello, Grue," you say.');
        terminal.print(' ');
        terminal.print('"Why, hello young adventurer," says the Grue, "What are you doing on this fine day?"');
        terminal.print(' ');
        terminal.print('"Why, I am just having a midday stroll about this fine land of ours and not at all trying to destroy the Grue commanders or anything."');
        terminal.print(' ');
        terminal.print('"Absolutely smashing. Nothing quite like a midday stroll in this fine weather, is there, good friend?" says the Grue. "Would you like to join me for tea and scones?"');
        terminal.print(' ');
        terminal.print('"I would be honoured."');
        terminal.print(' ');
        terminal.print('So you and the Grue sit down on his picnic blanket and sup a most delectable selection of scones, patties and jam filled biscuits, accompanied with piping hot cups of camomile tea and skipping merrily through a field of daisies with arms intwined and... wait a minute! it a Grue! Which means...YOU HAVE BEEN EATEN BY THE GRUE!!');
        terminal.print(' ');
        terminal.print('It seems I have died... ...OR HAVE I?!');
        terminal.print(' ');
        terminal.print('*** Yes, you have ***');
		terminal.print('     Would you like to play again?');
        gameover();
        Adventure.goTo(terminal, 666);
    } else if (cmd_args.includes("gun") || cmd_args.includes("rifle") || cmd_args.includes("deagle") || cmd_args.includes("tec-7") || cmd_args.includes("shotgun") || cmd_args.includes("MAC-10") || cmd_args.includes("MP7-11") || cmd_args.includes("carbine") || cmd_args.includes("weapon")) {
        terminal.print('This is my rifle. There are many like it, but this one is mine.');
        terminal.print(' ');
        terminal.print('My rifle is my best friend. It is my life. I must master it as I must master my life.');
        terminal.print(' ');
        terminal.print('My rifle, without me, is useless. Without my rifle, I am useless. I must fire my rifle true. I must shoot straighter than my enemy who is trying to kill me. I must shoot him before he shoots me. I will...');
        terminal.print(' ');
        terminal.print('My rifle and I know that what counts in this war is not the rounds we fire, the noise of our burst, nor the smoke we make. We know that it is the hits that count. We will hit...');
        terminal.print(' ');
        terminal.print('My rifle is human, even as I, because it is my life. Thus, I will learn it as a brother. I will learn its weaknesses, its strength, its parts, its accessories, its sights and its barrel. I will keep my rifle clean and ready, even as I am clean and ready. We will become part of each other. We will...');
        terminal.print(' ');
        terminal.print('Before God, I swear this creed. My rifle and I are the defenders of my country. We are the masters of our enemy. We are the saviors of my life. So be it, until victory is America\'s and there is no enemy, but peace!');
        terminal.print(' ');
        if (Adventure.status.shots === 0) {
            terminal.print('The rifle has a full clip.');
        } else {
            terminal.print('The rifle has recently been fired.');
        }
    } else if (cmd_args.includes("knife") || cmd_args.includes("dagger") || cmd_args.includes("daggers") || cmd_args.includes("baymax-onet")) {
		terminal.print('Your ' + knifename + ' is a cut above the rest.');
    } else if (cmd_args.includes("lamp")) {
        if (!Adventure.status.lamp) {
            terminal.print('It is an old school Cranky Gamer brand lamp and it is not currently lit. Clearly someone has been eaten by enough grues in their day that they carry lamps, even when playing Counter Strike.');
        } else {
            terminal.print('It is an old school Cranky Gamer brand lamp and it is currently lit, no doubt alterting all the terrorists to your position. Still better than taking your chances with a grue.');
        }
    } else if (cmd_args.includes("larry") || cmd_args.includes("Larry")) {
        if (Adventure.location == Adventure.rooms[22]) { 
			terminal.print('Larry is wearing his usual Leisure Suit, from which he has earned his nickname of Leisure Suit Larry. That was already a dated joke about dated appearance in 1987. I will forgive you if you don\'t know what a leisure suit is. To describe Larry depends on the lens you wish to look at him through. You could see him with a nostalgic view where he is mostly harmless and a comedic protagonist, always down on his luck. In a more mocern context, he is a dated relic who has not aged well. If I were to write a lengthier adventure game, I\'d be half-tempted to write the famous lost and unreleased Larry 4 "The Missing Floppies". But maybe some things should remain in the past. For the sake of this game, he is an homage and set dressing.');
		} else {
			terminal.print('I don\'t see a Larry here.');
		}
    } else if (cmd_args.includes("leaflet")) {
        if (Adventure.status.mailbox) {
            terminal.print('I don\'t see a leaflet. You must have ESPN and be a psychic to know there is a leaflet in this game when you haven\'t discovered it.');
        } else {
            terminal.print('You notice the leaflet is printed on quality card stock and finely engraved. It says:');
            terminal.print(' ');
            terminal.print('I regret to inform you that you have fallen prey to The Spy from Team Fortress 2 who used this clever ruse to sneak up behind you and kill you quiet dead. Would you like to play again?');
            terminal.print(' ');
            gameover();
            Adventure.goTo(terminal, 995);
        }
    } else if (cmd_args.includes("leopard")) {
        if (Adventure.location == Adventure.rooms[16]) { 
			terminal.print('The leopard seems to be missing. You begin to wonder if Grues also eat leopards.');
		} else {
			terminal.print('You hear there is a charming leopard to be found somewhere in the game. You want to pet it, even though that is dangerous and perhaps not a wise idea. But either way, it is not here.');
		}
    } else if (cmd_args.includes("Louis") || cmd_args.includes("louis")) {
		if (Adventure.location == Adventure.rooms[58]) { 
			terminal.print('His dark skin has turned a bit pale in death. He has an employee badge from Franklin Brothers where he was a Junior System Analyst. You wonder briefly if that badge will open up a secret door that leads to the hostages. But I wouldn\'t make it that obvious for you. Seeing a dead body like this from another game is out of place and a little creepy. If this was a horror movie, the zombies would be sneaking up on you when you are distracted examining the body.');
			terminal.print('Surely I wouldn\'t be so cruel. I took the time to write all these descriptios and I want to encourage the players to examine things. I shouldn\'t kill a player just for examining something.');
			terminal.print('So I won\'t.');
		} else {
			terminal.print('There is no Louis here to examine. Unless you mean Louis Armstrong, who lives on in our hearts.');
		}
    } else if (cmd_args.includes("mailbox")) {
        if (Adventure.location == Adventure.rooms[13]) {
            if (Adventure.status.mailbox) {
                terminal.print('The mailbox is closed. And while there are bulletholes all over the place from numerous shoot-outs that have happened all over this map in matches past, the mailbox itself is pristine.');
            } else {
                terminal.print('The mailbox is open. Inside you find a leaflet.');
            }
        } else {
            terminal.print('I don\'t see any stinking mailbox.');
        }
    } else if (cmd_args.includes("me") || cmd_args.includes("self") || cmd_args.includes("myself")) {
        terminal.print('You examine yourself quite thoroughly on a fairly regular basis. Now is not the time. Though you do note you are carrying a rifle and a lamp. Type inventory for a full inventory breakdown.');
    } else if (cmd_args.includes("mud") || cmd_args.includes("MUD")) {
		terminal.print('That MUD looks fun. Maybe you should play that instead. Why not a game within a game?');
		terminal.print(DOM.el('<iframe src="https://aarchonmud.com/webclient/" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
    } else if (cmd_args.includes("mustache") || cmd_args.includes("moustache")) {
        terminal.print('It is made of cat hair stuck to masking tape. It is quite unconvincing to anyone other than Jane Jensen.');
    } else if (cmd_args.includes("ninja")) {
        terminal.print('There are assuredly no ninjas in this game. You can count on it. Even if there was a ninja, how would you examine it given that you can\'t see ninjas? I wager that the real reason ninjas kill people is that no one ever compliments them on their appearance.');
    } else if (cmd_args.includes("petunina") || cmd_args.includes("petuninas") || cmd_args.includes("flower") || cmd_args.includes("flowers")) {
        if (Adventure.location == Adventure.rooms[42]) {
				terminal.print('The flowers were ephemmeral and fleeting. They took time to grow, sprout and bloom and then were gone far too soon. You were barely able to see and appreciate their beauty. They feel like a metaphor that exploded into nothingness.');
		} else {
			terminal.print('There is no petunia here. You begin to think some flowers would really liven this place up. Sure, it is a desert but there are some desert flowers. The terrorists don\'t seem to value landscaping.');
		}
    } else if (cmd_args.includes("plan") || cmd_args.includes("plans")) {
        if (Adventure.location == Adventure.rooms[16]) { 
			terminal.print('Thankfully you have your lamp because the lights are out in this basement. You are quite curious about the plans. There was some moon logic involving 14 complicated inventory pieces that I will skip over, but you unlock the filing cabinet. Even inside of that cabinet they are locked in a display case and you are NOT going through all those puzzles again to unlock another lock. You CAN read the plans in the display case though they are typed in a small, smeared font. But as best you can tell, it says your house is about to be demolished to make way for a new bypass and if you had any objection to the whole affair you needed to have requested a requisition form for a complaint form that is out of stock and have it notarized and postmarked by last week. It is a shame. You somewhat liked your house as all your things are there. But bypasses must be built according to Mr. L. Prosser it would seem.');
		} else {
			terminal.print('The plans are clearly on display for anyone to see and read them. They just are not on display here, nor do you know where they are on display. But you are assured you could in theory see and read the plans clearly on display.');
		}
    } else if (cmd_args.includes("pond") || cmd_args.includes("fishing")) {
        if (Adventure.location == Adventure.rooms[63]) { 
			terminal.print('This is supposed to be a desert. The water is deep and murky. Who knows what you might find fishing there? Inland you imagine it is fresh water, but could there be creatures from the deep ocean down there? If you are expecting logic and sense from this game, you have come to the wrong place.');
		} else {
			terminal.print('This map is a desert. It is called de_dust. There aren\'t many ponds around and you do not see one here.');
		}
    } else if (cmd_args.includes("portal")) {
        if (Adventure.location == Adventure.rooms[14] || Adventure.location == Adventure.rooms[26]) { 
			terminal.print('The portal had an orange glow, but it is gone now. You did not get a very good look.');
		} else {
			terminal.print('What portal?');
		}
    } else if (cmd_args.includes("reddit") || cmd_args.includes("Reddit")) {
		terminal.print('Reddit really is a mixed bag. It depends what subreddit you go to. But here you go:');
		window.open('https://reddit.com/r/xkcd', '_newtab');
    } else if (cmd_args.includes("religious") || cmd_args.includes("text")) {
        if (Adventure.location == Adventure.rooms[47]) { 
			terminal.print('It is opened to a passage on how to use the Holy Hand Grenade of Antioch. Then shalt thou count to three, no more, no less. Three shall be the number thou shalt count, and the number of the counting shall be three. Four shalt thou not count, neither count thou two, excepting that thou then proceed to three. Five is right out. Once the number three, being the third number, be reached, then lobbest thou thy Holy Hand Grenade of Antioch towards thy foe, who, being naughty in my sight, shall snuff it.');
		} else {
			terminal.print('There is no religious text here that you can see.');
		}
    } else if (cmd_args.includes("rod")) {
        if (Adventure.status.rod) {
			terminal.print('It is wood. It is hard. It is a long shaft. You put it in wet places to probe depths that sometimes are said to have a fishy smell. If you spend enough time with it in your hands practicing, people may call you a Master Baiter. You see it has a name written on it that says Rod Swanson.');
        } else {
            terminal.print('You do not currently have a fishing rod.');
        }
    } else if (cmd_args.includes("rube") || cmd_args.includes("Rube") || cmd_args.includes("goldberg") || cmd_args.includes("Goldberg") || cmd_args.includes("device")) {
		if (Adventure.location == Adventure.rooms[33]) { 
			terminal.print('The complexity of the machine is beyond human comprehension. Sure, you see some component parts such as a trebuchet, a wombat, sticky syrup, a Nickelodeon Guts trophy, a trombone, a sex swing, the head of Jebediah Springfield and a floppy disk drive. But tracing the various components in how they might move or interact as they wind back through this shared and chaotic setup might lead to Lovecraftian-levels of insanity. Who could design such a thing? Oh yeah, modders. You do see a switch that has a target on it. It seems you are supposed to "shoot switch" to start the device in motion.');
		} else {
			terminal.print('You see no such thing here, unless you count the insane and illogical map of rooms you are navigating. But let\'s not discuss the meta too much.');
		}
    } else if (cmd_args.includes("sexy") || cmd_args.includes("spray")) {
		if (Adventure.location == Adventure.rooms[25]) {
			terminal.print('You wonder if the phrase tuna head means the full head of a tuna replacing a standard human head, or a head that is made out of tuna meat. If you knew the creator of the spray, you could ask them to clarify what they meant.');
		} else if (Adventure.location == Adventure.rooms[32]) {
			terminal.print('Do we really need to look at this sign more? I would prefer not to do any Fortnite dancing. We should ignore the sign and move on with our lives, just like how my ex has moved on, even though I struggle to.');
		} else if (Adventure.location == Adventure.rooms[55]) {
			terminal.print('You wonder if the CAW CAW spray was knowingly created by someone who fully understands the origin of the meme, or if it was blindly parroted by someone ironically unaware of becoming the CAW CAW themselves? It is impossible to fully ascertain by the spray itself.');
		} else if (Adventure.location == Adventure.rooms[59]) {
			terminal.print('You look at it in detail and commit it to memory. You are starting to get very aroused and you need to focus on the match. It is in your bank for later private times.');
		} else {
			terminal.print('There are sprays all over the map, but most aren\'t worth examining.');
		}
    } else if (cmd_args.includes("sign")) {
		if (Adventure.location == Adventure.rooms[13]) {
			terminal.print('Supplies are always needed and helpful. This sign is quite informative and helpful. You would thank the sign if you believed it to be self-aware. Perhaps in the dawning of AI, we should no longer make assumptions about what is self aware and what is not. For example, we sometimes elect politicians which completely lack self-awareness.');
		} else if (Adventure.location == Adventure.rooms[16]) { 
			terminal.print('While there is no leopard to be seen anywhere, the sign is anything but reassuring. If you saw a leopard, you would instinctively know to take reasonable precautions, repressing your initial desire to pet the cute and deadly kitty. But this sign is alerting you to a previousy unknown possibility that a dangerous leopard may be in your vicinity. It is almost as the sign were trying to dissuade you from remaining here.');
		} else if (Adventure.location == Adventure.rooms[29]) {
			terminal.print('You have spent years trying to overcome your fear of raptor attacks, which many disregarded as being unwarranted. Now people equally disregard your healthy fear of ninjas. Dinosaurs are reportedly extinct, but ninjas can be anywhere and you would neer know it. That is why it is so reasurring when a sign informs you there are no ninjas around here specifically.');
		} else {
			terminal.print('There are no signs around, unless you are looking for divine intervention directing you through some sign of what you are supposed to be doing with your life. In that case, God has given you a sign telling you please be kind and don\'t be a dick.');
		}
    } else if (cmd_args.includes("sky") || cmd_args.includes("skybox")) {
        terminal.print('The sky is a beautiful forever. At this particular moment, there are no whales hanging in the sky precisely in the manner that bricks don\'t. Nor are there whales actively falling in this moment that you can see. Did you know that many people overlook the sky when whale watching? But today there is just a whale-free sky.');
    } else if (cmd_args.includes("team") || cmd_args.includes("teammate") || cmd_args.includes("teammates")) {
        terminal.print('Your team keeps letting you down. There is no nead to frustrate yourself further by focusing on them. Just try to save the hostages yourself.');
    } else if (cmd_args.includes("twitchy") || cmd_args.includes("Twitchy") || cmd_args.includes("subscriber") || cmd_args.includes("subscribers") || cmd_args.includes("chat")) {
        terminal.print('You take a quick look at your Twitchy subscribers in the chat. They really seem to enjoy watching you play. But if you keep dying, you might lose some subscribers. The pressure is on to play well.');
    } else if (cmd_args.includes("whale")) {
        if (Adventure.location == Adventure.rooms[42]) {
			terminal.print('The bits of whale that are explodinated everywhere smell awful, look gross, have a rubbery texture and taste even worse.');
		} else {
			terminal.print('The only whale you are aware of are the enemy terrorist players who bought really expensive weapon skins.');
		}
    } else if (cmd_args.includes("Zoey") || cmd_args.includes("zoey")) {
		if (Adventure.location == Adventure.rooms[58]) { 
			terminal.print('She looks a little like Chell from Portal. Or well, she did before she died. She is one of the Survivors of Left 4 Dead 1, but I guess she didn\'t survive forever. Her dual pistols are out of ammo, so they are of no use to you. Seeing a dead body like this from another game is out of place and a little creepy. If this was a horror movie, the zombies would be sneaking up on you when you are distracted examining the body.');
			terminal.print('Surely I wouldn\'t be so cruel. I took the time to write all these descriptios and I want to encourage the players to examine things. I shouldn\'t kill a player just for examining something.');
			terminal.print('So I won\'t.');
		} else {
			terminal.print('Zoey Deschanel has issued a restraining order against me and I am no longer allowed to track her whereabouts. But she is not in this room that I can tell. Or my restraining order would require me to leave.');
		}
    } else if (cmd_args.includes("zombie") || cmd_args.includes("zombies")) {
		if (Adventure.location == Adventure.rooms[49]) { 
			terminal.print('You take a closer look at one of the zombies. It has a name tag that says Rob. He looks like a real Hellbilly. Sure he has a Sinister Urge to eat brains but he is probably as educated as a horse. He comes across like a real Astro-Creep. It isn\'t much of a Spookshow, more like a Halloween costume that the Devil\'s Rejected and now it is the last thing left on the pile at the bottom of a House of 1,000 bad corpse costumes.');
		} else {
			terminal.print('The only zombie is a zombie cow in the far distance that wants to eat "GRRRRAAAAIIIIIINNNNNNSSSSSS...."');
		}
	} else {
        terminal.print('Examine what?');
    }
};

TerminalShell.commands['promote'] = function (terminal, nick) {
	Adventure.status.promote = 0;
	Adventure.status.promoteWarned = false;
	terminal.print('You take a moment to thank your Twitchy sponsor to pay the bills.');
	terminal.print(randomChoice([
		'HelloFlesh is the first food delivery service for Zombies. Use code BITE20 for a discount!',
		'WeUndies are the first undies designed to be worn with your partner, bringing you closer together!',
		'InAudible is Amazon\'s new audio service catering directly to the AMSR crowd. You are weird and we are here for you.',
		'Atlantic Shave Trade ships razors and shaving accessories to your door at three-fifths the price of the competition!',
		'GraphedKings is your destination for betting on competetive math sports stars. We are log of 4 times more popular than CalcBets.',
		'FanDuelz is the premiere destination for battling to the death with giant metal fans. Check us out today!',
		'Honor of King of Queens is the #1 Kevin James mobile game. Bankrupt your family and anger your spouse while buying all our lootboxes!',
		'WetterHelp is the only under water therapy provider. If you have seen some shit at the bottom of the ocean and need therapy, call WetterHelp today!',
		'Do you get humiliated in online games? Does everyone tell you to get good? With KillShare, you can get the training you need to start smoking noobs.',
		'SlayCon earbuds provide you the constant smoothing sounds of true crime and muderino podcasts. How else can you expect to sleep without listening to tales of spouses murdering each other?',
		'Capital Fund Card. What is in your wallet? Nothing. That\'s right, you are broke. But you can rack up credit card debt you will surely regret later in life. Get a Capital Fund Card today!',
		'Are you one of the twelve people who can afford to buy a home? Then you must be rich. Protect your DuckTales hoards of gold with SimploSafe security systems.',
		'UnZipRecruiter. We had to rebrand from Casting Couch after the couch got too nasty to clean.',
	]));
	terminal.print('Now it is time to get back to killing terrorists and avoiding grues.');
};

TerminalShell.commands['reload'] = function (terminal, nick) {
	let cmd_args = Array.prototype.slice.call(arguments);
    cmd_args.shift(); // terminal
    if (cmd_args.includes("gun") || cmd_args.includes("rifle") || cmd_args.includes("weapon") || cmd_args.includes("guns")) {
        Adventure.status.shots = 0;
		terminal.print('Your ' + gunname + ' is reloaded.');
    } else {
        terminal.print('Reload what?');
    }
};

TerminalShell.commands['get'] = TerminalShell.commands['take'] = TerminalShell.commands['grab'] = function (terminal, nick) {
	let cmd_args = Array.prototype.slice.call(arguments);
    cmd_args.shift(); // terminal
	if (cmd_args.includes("altar")) {
		if (Adventure.location == Adventure.rooms[47]) {
			terminal.print('I know video game logic is often somewhat absurd, but how do you expect to pick up and carry the altar while also carrying your weapons?');
		} else {
			terminal.print('What altar? I don\'t see any altar.');
		}
	} else if (cmd_args.includes("ammo") || cmd_args.includes("ammunition")) {
		if (Adventure.location == Adventure.rooms[43]) {
			Adventure.status.shots = 0;
			terminal.print('You pick up some ammo and reload your weapon.');
		} else {
			terminal.print('What ammo? I don\'t see any.');
		}
    } else if (cmd_args.includes("amulet")) {
		if (Adventure.status.amulet2) {
				terminal.print('You had an amulet and you went and ruined it. There are no more.');
		} else if (Adventure.location == Adventure.rooms[7]) {
			if (!Adventure.status.amulet1) {
				Adventure.status.amulet1 = true;
				terminal.print('This mysterious talisman is the object of your quest. It is said to possess powers which mere mortals can scarcely comprehend, let alone utilize. The gods will grant the gift of immortality to the adventurer who can deliver it from the depths of Moloch\'s Sanctum and offer it on the appropriate high altar on the Astral Plane.');
			} else {
				terminal.print('You already picked it up.');
			}
        } else {
            terminal.print('There is no amulet here as much as you want that to be true. Next I imagine you will try to use cheat codes to make it so.');
        }
	} else if (cmd_args.includes("art") || cmd_args.includes("artwork")) {
		terminal.print('The game has amazing art. You decide to take it all. You retire to Santa Fe and create an art gallery. You leave behind this life of violence. You spend years contemplating how we capture aspects of reality in artistic expression and by studying it, we study ourselves. Your gallery becomes more and more famous until you really hit the big time when someone donates a Picasso. You stare at Guernica by Picasso. The anti-war criticsm prevalant in the piece makes you reflect how you used to play Counter Strike years earlier. And then by the power of nostalgia, you snap back to this moment now playing Counter Strike.');
    } else if (cmd_args.includes("back")) {
		terminal.print('Get Back is a great Beatles song and a great documentary. If you are trying to acquire a spine, you must cope with the one you have.');
    } else if (cmd_args.includes("bar") || cmd_args.includes("Lefty's") || cmd_args.includes("Lefty's")) {
		if (Adventure.location == Adventure.rooms[22]) {
			terminal.print('You cannot acquire Lefty\'s Bar. You do not have a liquor license nor is Lefty willing to sell.');
		} else {
			terminal.print('I don\'t see any bar to acquire here.');
		}
    } else if (cmd_args.includes("bomb")) {
		if (Adventure.location == Adventure.rooms[50]) {
			terminal.print('You want the bomb? You ask to go get it. Sean Evans from Hot Ones is more than happy to give it to you. You get some of The Bomb: Beyond Insanity hot sauce. It tastes like battery acid and it burns. It is just awful. It was not made for human consumption. You just played yourself. Death is the only release now.');
			gameover();
			Adventure.goTo(terminal, 976);
		} else {
			terminal.print('You don\'t see any bomb here and there shouldn\'t be one because this is Hostage Rescue.');
		}
    } else if (cmd_args.includes("cabinet")) {
		if (Adventure.location == Adventure.rooms[16]) {
			terminal.print('The cabinet is not only locked, but rusty and a bit gross after being stored in a basement lavatory for so many years. You decide against lugging it around everywhere, not to mention it wrong be wrong to take the cabinet away where the plans would no longer be on public display');
		} else {
			terminal.print('Dave\'s not here man.');
		}
    } else if (cmd_args.includes("cave") || cmd_args.includes("CAVE")) {
		if (Adventure.location == Adventure.rooms[61]) {
			terminal.print('You read Plato\'s Republic and spend some time contemplating his Allegory of the Cave until you feel like you truly get it.');
		} else {
			terminal.print('There is no cave here.');
		}
    } else if (cmd_args.includes("cheater")) {
		terminal.print('Everyone wants to get the cheater and do bad things to them. But they caught a VAC ban and are gone.');
    } else if (cmd_args.includes("computer") || cmd_args.includes("terminal") || cmd_args.includes("WOPR")) {
        if (Adventure.location == Adventure.rooms[6]) { 
			terminal.print('You cannot acquire Reddit as it is not for sale.');
        } else if (Adventure.location == Adventure.rooms[37]) { 
			terminal.print('That MUD looks fun. You go to grab that computer and play. Why not a game within a game?');
			terminal.print(DOM.el('<iframe src="https://aarchonmud.com/webclient/" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
		} else if (Adventure.location == Adventure.rooms[42]) { 
			terminal.print('That computer is no more. Now we will never know the question to the ultimate answer to life, the universe and everything.');
		} else if (Adventure.location == Adventure.rooms[45]) { 
			terminal.print('WOPR is a big computer. You can\'t pick it up and acquire it. It has a brain and a personality. Maybe by get you meant that you want to understand it. WOPR calls you Joshua and says if you want to understand him, he wants to play a game. He learns by playing and perhaps you will as well. You like playing games. What harm is that?');
			terminal.print(' ');
			terminal.print('Oh wait, this one wants to start a nuclear war. That is the harm in that.');
			terminal.print(' ');
			terminal.print('The only winning move is not to play, but you played.');
			gameover();
			Adventure.goTo(terminal, 977);
		} else if (Adventure.location == Adventure.rooms[61]) { 
			terminal.print('This isn\'t a personal computer. This is a PDP-10 mainframe. It is far too large to pick up, though the phone in your pocket is vastly more powerful than that giant mainframe. Technology is crazy.');
		} else {
			terminal.print('With all these advances in AI, aren\'t you a little afraid your computer will be jealous if you ask it to get another computer? You are on a comptuer playing this game. Do you a computer within a computer? No recursing!');
			xkcdDisplay(terminal, 244);
		}
	} else if (cmd_args.includes("crate") || cmd_args.includes("crates") || cmd_args.includes("Eden") || cmd_args.includes("eden") || cmd_args.includes("chip") || cmd_args.includes("GECKs") || cmd_args.includes("gecks") || cmd_args.includes("geck") || cmd_args.includes("GECK") || cmd_args.includes("chaos")) {
		terminal.print('All junk. There is nothing worth grabbing. Why would anyone want any of this?');
    } else if (cmd_args.includes("cube")) {
        if (Adventure.location == Adventure.rooms[9]) {
			if (!Adventure.status.cube) {
				Adventure.status.cube = true;
				terminal.print('You pick up the cube. One might assume that it would be unwieldly to carry a giant cube while you are carrying a ' + knifename + ' and a ' + gunname + '.');
				terminal.print('Oddly it isn\'t. This is video game logic where you can have all kinds of things in your inventory. You load even seems lighter. Your spirits picked up. Life is good with your new Companion Cube friend.');
			} else {
				terminal.print('You already have a Companion Cube. Are you trying to make it jealous by grabbing another?');
			}
        } else {
            terminal.print('I don\'t see any cube here worth picking up.');
        }
    } else if (cmd_args.includes("dave") || cmd_args.includes("Dave") || cmd_args.includes("DAVE")) {
		if (Adventure.location == Adventure.rooms[25]) {
			terminal.print('Dave is already taken. I believe Sandy and Dave are monogmouus, though I suppose in some fan-fic they are probably poly.');
		} else {
			terminal.print('Dave\'s not here man.');
		}
    } else if (cmd_args.includes("dog") || cmd_args.includes("food")) {
		if (Adventure.location == Adventure.rooms[53]) {
			terminal.print('In Wolfenstein 3D they had dog food as a pick up that could restore some of your health. It was part of the unique charm of that game. It was a beneficial pickup in that game. Most everything kills you in this text adventure. How far does the homage go? If you want to eat the dog food, type eat dog food.');
		} else {
			terminal.print('There is no dog food here. Try PetCo.');
		}
	} else if (cmd_args.includes("ender") || cmd_args.includes("Ender")) {
		terminal.print('Ender is sincere and upfront, but does anyone truly get him? He is father, son, brother, hero, monster, Speaker and more. People only see a piece of him.');
    } else if (cmd_args.includes("flashbang") || cmd_args.includes("flashbangs")) {
		terminal.print('In Counter Strike, a flashbang would be super useful to acquire in the buy phase.');
    } else if (cmd_args.includes("Francis") || cmd_args.includes("francis") || cmd_args.includes("Zoey") || cmd_args.includes("zoey") || cmd_args.includes("Louis") || cmd_args.includes("louis")) {
		if (Adventure.location == Adventure.rooms[58]) {
			terminal.print('You grab the body and then take a few hours burying it. Your Twitchy subscribers fell asleep but it shows a great respect for the dignity of fictional characters. I guess you should get back to the match.');
		} else {
			terminal.print('I don\'t see them here.');
		}
    } else if (cmd_args.includes("gabe") || cmd_args.includes("gaben") || cmd_args.includes("GabeN") || cmd_args.includes("Gaben")) {
		if (Adventure.location == Adventure.rooms[40]) {
			terminal.print('You want to get GabeN.');
			terminal.print(' ');
			terminal.print('You want to truly understand him.');
			terminal.print(' ');
			terminal.print('You sit and listen. You spend time with him. You bond with him. He seems shy and introverted but you discover someone who is direct and brilliant when there is something to be said. You come to appreciate him and undertand him.');
			terminal.print(' ');
			terminal.print('You come to love him. You want to be with him always.');
			terminal.print(' ');
			terminal.print('You ask for his hand in marriage. He smiles. He understands you and knows what you really want.');
			terminal.print(' ');
			terminal.print('He tells you that if he spends the rest of his life loving you he will never finish Half-Life 3 and he can\'t bear seeing you being blamed for that. And then he gets back to work.');
		} else {
			terminal.print('I don\'t see GabeN here.');
		}
    } else if (cmd_args.includes("glados") || cmd_args.includes("GLaDOS")) {
		if (Adventure.location == Adventure.rooms[17]) {
			terminal.print('You might be able to pick up and acquire GLaDOS if she were still in a potato, but she is not.');
		} else {
			terminal.print('Where is GLaDOS? I don\'t see her here.');
		}
    } else if (cmd_args.includes("green") || cmd_args.includes("tentacle") || cmd_args.includes("Green") || cmd_args.includes("Tentacle")) {
		if (Adventure.location == Adventure.rooms[25]) {
			terminal.print('You want to get the Green Tentacle? Do you think he is sexy and can get it? My gut reaction is to tell you this isn\'t a hentai game and not allow it. But then again, it is part of the source material. You notice that the Green Tentacle is listening to a cassette tape labeled Tentacle Mating Calls. He is all excited. Vigorous fucking occurs and I must say it is a rather unique way to go.');
            gameover();
            Adventure.goTo(terminal, 987);
		} else {
			terminal.print('There is no tentacle here.');
		}
    } else if (cmd_args.includes("grenade")) {
		if (Adventure.status.grenade2) {
				terminal.print('You already explodinated someone with it.');
		} else if (Adventure.location == Adventure.rooms[47]) {
			if (!Adventure.status.grenade1) {
				Adventure.status.grenade1 = true;
				terminal.print('You pick up the Holy Hand Grenade of Antioch. Its radiance is almost blinding. The RTX effects are off the charts in the game now.');
			} else {
				terminal.print('You already picked it up.');
			}
        } else {
            terminal.print('There are no grenades here. You were busy talking to your Twitchy subscribers and forgot to get some in buy mode.');
        }
    } else if (cmd_args.includes("grip")) {
		terminal.print('Your GI Joe has the Kung-Fu Grip!');
    } else if (cmd_args.includes("gun") || cmd_args.includes("rifle") || cmd_args.includes("weapon")) {
		terminal.print('You already have a ' + gunname + '.');
    } else if (cmd_args.includes("help")) {
		terminal.print('A therapist might help. Type eliza to chat with her.');
    } else if (cmd_args.includes("high")) {
		terminal.print('Who am I to judge?');
    } else if (cmd_args.includes("knife") || cmd_args.includes("dagger")) {
		terminal.print('You already have a ' + knifename + '. You are ready to chop like it\'s hot.');
    } else if (cmd_args.includes("larry") || cmd_args.includes("Larry")) {
		if (Adventure.location == Adventure.rooms[22]) {
			terminal.print('In order to get Larry you just need to channel your inner thirst. When you are so horny that you forget all reason and self-preservation, then you truly get Larry.');
		} else {
			terminal.print('Larry isn\'t here. He is probably off getting in trouble somewhere.');
		}
    } else if (cmd_args.includes("leaflet")) {
        if (Adventure.status.mailbox) {
            terminal.print('I don\'t see a leaflet. You must have ESPN and be a psychic to know there is a leaflet in this game when you haven\'t discovered it.');
        } else {
            terminal.print('You notice the leaflet is printed on quality card stock and finely engraved. It says:');
            terminal.print(' ');
            terminal.print('I regret to inform you that you have fallen prey to The Spy from Team Fortress 2 who used this clever ruse to sneak up behind you and kill you quiet dead. Would you like to play again?');
            terminal.print(' ');
            gameover();
            Adventure.goTo(terminal, 995);
        }
    } else if (cmd_args.includes("leopard") || cmd_args.includes("leopards")) {
		terminal.print('I know leopards are pretty. They are a big kitty. And everyone wants to pet the kitty. But big cats are endangered and they are not great pets. But since you really want one, I will give you one. It prompty eats your face. You never thought leopards would eat YOUR face! And yet, here we are. Your Twitchy subscribers do not want to look at a degloved skull. Sorry, you lose.');
        gameover();
        Adventure.goTo(terminal, 983);
    } else if (cmd_args.includes("low") || cmd_args.includes("down")) {
		terminal.print('You lay on the ground.');
	} else if (cmd_args.includes("lucky")) {
		terminal.print('Okay Daft Punk');
		xkcdDisplay(terminal, 740);
    } else if (cmd_args.includes("mud") || cmd_args.includes("MUD")) {
		terminal.print('That MUD looks fun. Maybe you should play that instead. Why not a game within a game?');
		terminal.print(DOM.el('<iframe src="https://aarchonmud.com/webclient/" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
    } else if (cmd_args.includes("ninja") || cmd_args.includes("ninjas")) {
		terminal.print('You sign-up for the Ninja Dating App Shur-I-Can and look for a hot ninja date.');
		xkcdDisplay(terminal, 486);
    } else if (cmd_args.includes("over")) {
		terminal.print('It is never easy.');
		xkcdDisplay(terminal, 215);
	} else if (cmd_args.includes("petunia") || cmd_args.includes("petunias") || cmd_args.includes("flower") || cmd_args.includes("flowers")) {
		if (Adventure.location == Adventure.rooms[42]) {
			terminal.print('They are smashed to smithereens. You imagine it was a pretty flower before that.');
		} else {
			terminal.print('There is no petunia here. You begin to think some flowers would really liven this place up. Sure, it is a desert but there are some desert flowers. The terrorists don\'t seem to value landscaping.');
		}
    } else if (cmd_args.includes("plan") || cmd_args.includes("plans")) {
		if (Adventure.location == Adventure.rooms[16]) {
			terminal.print('It would be wrong to take the plans. They should remain here on display for others to see in this basement of the planning office, where both the lights and stairs had been removed, in an old filing cabinet locked in a disused lavatory with a sign on the door saying "Beware of the Leopard", you notice plans for a bypass.');
		} else {
			terminal.print('You have been told plans are prominantely displayed somewhere for something important or another, but they are not here. Nor do you know where they are. So how can you get them? Maybe you should find them first.');
		}
    } else if (cmd_args.includes("pond")) {
		if (Adventure.location == Adventure.rooms[63]) {
			terminal.print('You acquire the entire pond. You squeeze it into a bag of holding. No one can fish anymore. You are a thief of joy. Everything in your bag of holding also gets soggy. You realize what a terrible idea this is, and you then put the pond back.');
		} else {
			terminal.print('There is no pond here, though it would really look nice if there was one.');
		}
    } else if (cmd_args.includes("portal")) {
		if (Adventure.location == Adventure.rooms[14] || Adventure.location == Adventure.rooms[26]) {
			terminal.print('The portal is gone before you can acquire it, though a portable hole would be very convenient.');
		} else {
			terminal.print('There is no portal here.');
		}
    } else if (cmd_args.includes("religious") || cmd_args.includes("text")) {
		if (Adventure.location == Adventure.rooms[47]) {
			terminal.print('It is clearly sacred to someone. Respectfully you leave it.');
		} else {
			terminal.print('There is no religious text here.');
		}
    } else if (cmd_args.includes("rich")) {
		terminal.print('You try to capture Richie Rich but can\'t find him. You do find a childlike ghost named Casper who looks an awful lot like him.');
    } else if (cmd_args.includes("rube") || cmd_args.includes("Rube") || cmd_args.includes("goldberg") || cmd_args.includes("Goldberg") || cmd_args.includes("device")) {
		if (Adventure.location == Adventure.rooms[33]) { 
			terminal.print('You consider picking up the entire contraption, but you are not sure where you can pick up the device without accidentally setting something off, not to mention it is humongous.');
		} else {
			terminal.print('There is no such device here.');
		}
    } else if (cmd_args.includes("sign")) {
		terminal.print('I saw the sign and it opened up my eyes. I saw the sign. I should leave it for others to also open up their eyes.');
    } else if (cmd_args.includes("skybox")) {
		terminal.print('Take my love, take my land, Take me where I cannot stand. I don\'t care, I\'m still free, You can\'t take the sky from me.');
    } else if (cmd_args.includes("smart")) {
		terminal.print('You purchase all of Randall\'s books and suddenly feel smarter.');
		window.open('https://what-if.xkcd.com/', '_newtab');
    } else if (cmd_args.includes("started")) {
		terminal.print('The first step is always the hardest.');
    } else if (cmd_args.includes("supplies")) {
		terminal.print('You acquire school supplies.');
    } else if (cmd_args.includes("together")) {
		terminal.print('You host a party and invite Rick Astley.');
		xkcdDisplay(terminal, 524);
    } else if (cmd_args.includes("twitchy") || cmd_args.includes("Twitchy") || cmd_args.includes("subscriber") || cmd_args.includes("subscribers") || cmd_args.includes("chat")) {
        terminal.print('If you want to get more subscribers, focus on winning.');
    } else if (cmd_args.includes("up")) {
		terminal.print('You rise up.');
	} else if (cmd_args.includes("whale")) {
		if (Adventure.location == Adventure.rooms[42]) { 
			terminal.print('There are chunks of whale everywhere, but you don\'t really have a place to put them.');
		} else {
			terminal.print('The only whales you are aware of are the terrorist players who bought really expensive weapon skins.');
		}
	} else if (cmd_args.includes("zombie") || cmd_args.includes("zombies")) {
		terminal.print('You want to get a zombie? It is abject and uncanny in that it looks like a person but has the soul and humanity stripped away. It represents hunger as a base primal urge, reducing our higher thoughts to nothingness which is both supposed to prey upon our fears of being consumed and also of losing control to more primal instincts. It is undead in that those base urgers persist and we can never kill or fully suppress them, but they represent a death or decay of our higher self, which may not always persist or pervail. Do you get zombies now?');
		terminal.print('Fine. Okay. You get a zombie. You add it to your inventory. You then take it to a shed and tether him up. You hide the zombie from Liz. You sneak out to the shed from time to time to play video games with him.');
    } else {
		terminal.print('Get what?');
	}
};				
				
TerminalShell.commands['shoot'] = function (terminal, nick) {
	let cmd_args = Array.prototype.slice.call(arguments);
    cmd_args.shift(); // terminal
    if (Adventure.status.shots >= getRandomInt(1, 10)) {
        terminal.print('Your clip was empty and you were shot instead. You need to reload every once in a while. Would you like to play again?');
        gameover();
        Adventure.goTo(terminal, 986);
    } else {
        if (cmd_args.includes("terrorist") || cmd_args.includes("Hairy") || cmd_args.includes("Carry") || cmd_args.includes("Potter") || cmd_args.includes("Albus") || cmd_args.includes("Doubledoors") || cmd_args.includes("Five-SeveNus") || cmd_args.includes("Snape") || cmd_args.includes("Goblet")) {
            if (Adventure.location == Adventure.rooms[14]) {
				Adventure.status.shots++;
				if (!Adventure.status.terrorist) {
					terminal.print('Hairy Potter is already dead. This isn\'t a zombie game, at least as far you know. So no need to double-tap but apparently you just really like firing your  ' + gunname + '.');
				} else {
					if (getRandomInt(1, 100) > 40) {						
						terminal.print('Pew-pew! You shoot Hairy Potter up good. You have great typing reflexes.');
						Adventure.status.terrorist = false;
						if (!Adventure.status.terrorist && !Adventure.status.terrorist2 && !Adventure.status.terrorist3 && !Adventure.status.terrorist4 && !Adventure.status.terrorist5) {
							terminal.print('You did it cowboy. You killed all the terrorists and didn\'t end up in the belly of a Grue. Yippe Ki Yay, Mother Typer!');
							Adventure.goTo(terminal, 777);
						}
					} else {
						terminal.print('You missed. You are a terrible shot, which is probably why you play text-only shooters.');
						Adventure.goTo(terminal, 14);
					}
				}
            } else if (Adventure.location == Adventure.rooms[24]) {
				Adventure.status.shots++;
				if (!Adventure.status.terrorist2) {
					terminal.print('Carry Potter is already dead. This isn\'t a zombie game, at least as far you know. So no need to double-tap but apparently you just really like firing your  ' + gunname + '.');
				} else {
					if (getRandomInt(1, 100) > 40) {
						terminal.print('Great shot, kid, that was one in a million! Well, not really. This text game gives you a 50 percent chance on the shot. So you were average. But there was much rejoicing as Carry Potter goes down.');
						Adventure.status.terrorist2 = false;
						if (!Adventure.status.terrorist && !Adventure.status.terrorist2 && !Adventure.status.terrorist3 && !Adventure.status.terrorist4 && !Adventure.status.terrorist5) {
							terminal.print('You did it cowboy. You killed all the terrorists and didn\'t end up in the belly of a Grue. Yippe Ki Yay, Mother Typer!');
							Adventure.goTo(terminal, 777);
						}
					} else {
						terminal.print('You missed. You are a terrible shot, which is probably why you play text-only shooters.');
						Adventure.goTo(terminal, 24);
					}
				}
            } else if (Adventure.location == Adventure.rooms[31]) {
				Adventure.status.shots++;
				if (!Adventure.status.terrorist3) {
					terminal.print('Albus Doubledoors is already dead. This isn\'t a zombie game, at least as far you know. So no need to double-tap but apparently you just really like firing your  ' + gunname + '.');
				} else {
					if (getRandomInt(1, 100) > 40) {
						terminal.print('You both spray and pray, but in the end only one of you is standing. And someone it is you. Albus Doubledoors is Doubledead. You are tempted to queue up Filter\'s Hey Man Nice Shot, but that is how you got demonitized on Twitchy the first time for playing copyrighted music.');
						Adventure.status.terrorist3 = false;
						if (!Adventure.status.terrorist && !Adventure.status.terrorist2 && !Adventure.status.terrorist3 && !Adventure.status.terrorist4 && !Adventure.status.terrorist5) {
							terminal.print('You did it cowboy. You killed all the terrorists and didn\'t end up in the belly of a Grue. Yippe Ki Yay, Mother Typer!');
							Adventure.goTo(terminal, 777);
						}
					} else {
						terminal.print('You missed. You are a terrible shot, which is probably why you play text-only shooters.');
						Adventure.goTo(terminal, 31);
					}
				}
            } else if (Adventure.location == Adventure.rooms[35]) {
				Adventure.status.shots++;
				if (!Adventure.status.terrorist4) {
					terminal.print('Five-SeveNus Snape is already dead. This isn\'t a zombie game, at least as far you know. So no need to double-tap but apparently you just really like firing your  ' + gunname + '.');
				} else {
					if (getRandomInt(1, 100) > 40) {
						terminal.print('Somehow you pull off a quick and impressive headshot. You are feeling pretty good about yourself. Your impressive play picked up another Twitchy subscriber. You took out Five-SeveNus Snape with your ' + gunname + '.');
						Adventure.status.terrorist4 = false;
						if (!Adventure.status.terrorist && !Adventure.status.terrorist2 && !Adventure.status.terrorist3 && !Adventure.status.terrorist4 && !Adventure.status.terrorist5) {
							terminal.print('You did it cowboy. You killed all the terrorists and didn\'t end up in the belly of a Grue. Yippe Ki Yay, Mother Typer!');
							Adventure.goTo(terminal, 777);
						}
					} else {
						terminal.print('You missed. You are a terrible shot, which is probably why you play text-only shooters.');
						Adventure.goTo(terminal, 35);
					}
				}
            } else if (Adventure.location == Adventure.rooms[38]) {
				Adventure.status.shots++;
				if (!Adventure.status.terrorist5) {
					terminal.print('Goblet of Firearms is already dead. This isn\'t a zombie game, at least as far you know. So no need to double-tap but apparently you just really like firing your  ' + gunname + '.');
				} else {
					if (getRandomInt(1, 100) > 40) {
						terminal.print('Goblet of Firearms is right in your sights. It is payback time. Your steady your grip on your ' + gunname + ' and prepare to fire. They charge forward and surprise you. Your aim is a little off, but they miss as well! You use your ' + knifename + ' and get the kill. They drop dead. Should you call yourself a Goblet of Fire-fighter?');
						Adventure.status.terrorist5 = false;
						if (!Adventure.status.terrorist && !Adventure.status.terrorist2 && !Adventure.status.terrorist3 && !Adventure.status.terrorist4 && !Adventure.status.terrorist5) {
							terminal.print('You did it cowboy. You killed all the terrorists and didn\'t end up in the belly of a Grue. Yippe Ki Yay, Mother Typer!');
							Adventure.goTo(terminal, 777);
						}
					} else {
						terminal.print('You missed. You are a terrible shot, which is probably why you play text-only shooters.');
						Adventure.goTo(terminal, 38);
					}
				}
            } else {
                terminal.print('I don\'t see any terrorists. Have you checked Google Maps?');
            }
        } else if (cmd_args.includes("altar") || cmd_args.includes("religious") || cmd_args.includes("text")) {
            if (Adventure.location == Adventure.rooms[47]) { 
				terminal.print('Regardless of your own beliefs it seems a bit disrespectful to shoot some religious display.');
			} else {
				terminal.print('I am not finding that here.');
			}
		} else if (cmd_args.includes("ammo") || cmd_args.includes("ammunition")) {
			if (Adventure.location == Adventure.rooms[43]) { 
				terminal.print('Your bullet ricochets off the ammo, which wasn\'t a trap. It bounces around the room an impossible number of times before returning precisely from whence it came right down the barrel of your gun. What are the odds?');
				gameover();
				Adventure.goTo(terminal, 978);
			} else {
				terminal.print('I don\'t see ammo here to shoot. If you mean you wanted to shoot your gun with ammunition, that is implied. You merely need to say shoot terrorist or whatever.');
			}
        } else if (cmd_args.includes("art") || cmd_args.includes("artwork")) {
            terminal.print('Why would anyone want to destroy art?');
        } else if (cmd_args.includes("bar") || cmd_args.includes("lefty's") || cmd_args.includes("Lefty's")) {
			if (Adventure.location == Adventure.rooms[22]) {
				terminal.print('Shooting up a bar would be alcohol abuse.');
			} else {
				terminal.print('How much did you have to drink? I don\'t see Lefty\'s bar here.');
			}
        } else if (cmd_args.includes("bed")) {
			if (Adventure.location == Adventure.rooms[11]) {
				terminal.print('You correctly surmise that the bed is a Transformer. But it was an Autobot, not a Decepticon. It was carrying vital intelligence that it will never be able to deliver to Optimus Prime now. Just look what you did!');
				gameover();
				Adventure.goTo(terminal, 990);
			} else {
				terminal.print('There is no bed here to shoot.');
			}
        } else if (cmd_args.includes("bomb")) {
			if (Adventure.location == Adventure.rooms[50]) {
				terminal.print('Shooting a bomb is not smart. It does not make sense. I know some players just want to see all the deaths and endings. Some people think that is more entertaining than trying to win and beat the game. There are at least <b>44</b> ways to die with unique deaths in this game. You will just have to be more creative to see them. You shoot the bomb and it is interpreted as an anti-war political statement. Your Twitchy subscribers applaud it and we move on.<br /><br />');
				Adventure.status.shots++;
			} else {
				terminal.print('There is no bomb here to shoot.');
			}
        } else if (cmd_args.includes("cabinet")) {
			if (Adventure.location == Adventure.rooms[16]) {
				terminal.print('The cabinet is bulletproof. They REALLY did not want anyone to see the plans on public display. The bullet ricochets, which must be a reference to the classic Valve game Ricochet! Half-Life 3 confirmed!');
				Adventure.status.shots++;
			} else {
				terminal.print('There is no file cabinet here. In fact, there are surprisingly few file cabinets on de_dust2.');
			}
        } else if (cmd_args.includes("camper")) {
            if (!Adventure.status.camper) {
                Adventure.status.shots++;
                terminal.print('The camper is already dead. But you shoot him again. What is your obsession with killing campers? Are you Jason Voorhees?');
            } else if (Adventure.location == Adventure.rooms[8] && Adventure.status.camper) {
                if (getRandomInt(1, 100) > 25) {
                    Adventure.status.shots++;
                    terminal.print('You shoot the camper right between the pixelated eyes he would have if this game had graphics.');
                    Adventure.status.camper = false;
                } else {
                    Adventure.status.shots++;
                    terminal.print('Damnit, You missed!');
					if (!Adventure.status.amulet1 || Adventure.status.amulet2) {
						terminal.print('The damned camper got you again. Those guys really are bastards. Would you like to play again?');
						gameover();
						Adventure.goTo(terminal, 999);
					} else {
						terminal.print('The camper fires true towards your throat, but somehow it hits the Amulet of Yendor, which saves your life. But the amulet is ruined in the process.');
						Adventure.status.amulet2 = true;
					}
                }
            } else {
                terminal.print('I don\'t see any campers. What is your obsession with killing campers? Are you Jason Voorhees?');
            }
        } else if (cmd_args.includes("cave") || cmd_args.includes("CAVE")) {
			if (Adventure.location == Adventure.rooms[61]) {
				terminal.print('Generally the purpuse of shooting something with a gun is to put a bullet-sized hole in the thing you are shooting. A cave is a very large hole, much larger than a bullet. Do you normally shoot existing holes?');
			} else {
				terminal.print('There is no cave here to shoot.');
			}
        } else if (cmd_args.includes("cheater")) {
            terminal.print('Cheaters do deserve to get shot, but the cheater already caught a VAC ban and disappeared.<br /><br />');
		} else if (cmd_args.includes("computer") || cmd_args.includes("terminal") || cmd_args.includes("WOPR")) {
			Adventure.status.shots++;
			if (Adventure.location == Adventure.rooms[6]) { 
				terminal.print('Preventing people from using Reddit may ultimately be a good thing. I\'ll allow it.');
			} else if (Adventure.location == Adventure.rooms[37]) { 
				terminal.print('People are just trying to play a game and have fun. Why are you being a thief of joy?');
			} else if (Adventure.location == Adventure.rooms[45]) { 
				terminal.print('You trigger a dead hand scenario and trigger nuclear warfare. Most all of humanity is wiped out and those that survive will now struggle in a post-apocalyptic wasteland.');
				gameover();
				Adventure.goTo(terminal, 968);
			} else if (Adventure.location == Adventure.rooms[61]) { 
				terminal.print('There are very few working PDP-10 mainfames around these days. It seems a shame to shoot one of them.');
			} else {
				terminal.print('You shoot your computer that you are using to play the game. Now you cannot play and you lose!');
				gameover();
				Adventure.goTo(terminal, 967);
			}
		} else if (cmd_args.includes("crate") || cmd_args.includes("crates") || cmd_args.includes("Eden") || cmd_args.includes("eden") || cmd_args.includes("chip") || cmd_args.includes("GECKs") || cmd_args.includes("gecks") || cmd_args.includes("geck") || cmd_args.includes("GECK") || cmd_args.includes("chaos")) {
            terminal.print('This is all useless junk and it isn\'t worth wasting a bullet to shoot junk.');
        } else if (cmd_args.includes("cube")) {
            if (Adventure.location == Adventure.rooms[9]) { 
				Adventure.status.shots++;
				terminal.print('You dent, but do not destroy the cube. You made it sad. And you should feel bad. Think about what you have done.');
			} else {
				terminal.print('There is no cube to shoot here.');
			}
        } else if (cmd_args.includes("dave") || cmd_args.includes("Dave") || cmd_args.includes("DAVE")) {
			if (Adventure.location == Adventure.rooms[25]) {
				Adventure.status.shots++;
				terminal.print('You apparently see through my tricks. Surely Dave is a Spy from Team Fortress! You\'re not going to be fooled this time. Except Dave is Dave. He is not a Spy. You shot an innocent person. He bleeds pixels. Sandy is going to be very sad. Dr. Fred is going to have to animate him as a zombie now. I hope you are proud of yourself.');
			} else {
				terminal.print('Dave\'s not here, man.');
			}
		} else if (cmd_args.includes("dog") || cmd_args.includes("food")) {
			if (Adventure.location == Adventure.rooms[53]) { 
				Adventure.status.shots++;
				terminal.print('You shoot the dog food and make a big mess.');
			} else {
				terminal.print('I don\'t see any dog food.');
			}
        } else if (cmd_args.includes("ender") || cmd_args.includes("Ender")) {
			if (Adventure.location == Adventure.rooms[41]) {
				terminal.print('He looks at you with compassionate and understanding eyes. Deep down he knows you. He understands what you have been through and where you are coming from. He calmly puts his hand on yours in a reassuring manner and then flips you on your ass before disappearing.');
				terminal.print('Did you really think you were going to get the drop on Ender?');
			} else {
				terminal.print('I don\'t see Ender here.');
			}
        } else if (cmd_args.includes("fish")) {
			if (Adventure.location == Adventure.rooms[63]) {
				Adventure.status.shots++;
				terminal.print('That is certainly one way to fish. But Mythbusters proved that a bullet will disintegrate in the first few feet of water. You fail to shoot a fish.');
				terminal.print('You just demonstrated that you are an ammosexual who does not know how to fish.');
			} else {
				terminal.print('I don\'t see any fish to shoot.');
			}
			if (Adventure.status.fish == true) {
				Adventure.status.shots++;
				terminal.print('You spent all day trying to catch a fish. You\'re hungry and you decide the best way to cook this fish is by shooting it.');
				terminal.print('You eat the fish and die of lead poisoning.');
				gameover();
				Adventure.goTo(terminal, 964);
			} else {
				terminal.print('I don\'t see any fish to shoot.');
			}
		} else if (cmd_args.includes("flashbang")) {
			if (Adventure.location == Adventure.rooms[34]) { 
				terminal.print('You shoot the flashbang. It explodes in your face blinding you. You scream and cuss on the stream, but thankfully don\'t say \'the gamer word\'. But while blinded and screaming you are shot dead by the terrorist team.');
				gameover();
				Adventure.goTo(terminal, 957);
			} else {
				terminal.print('There is no flashbang here to shoot. Are you so blindded from previous incidents from flashbangs that you can\'t tell if they are or are not present?');
			}
		} else if (cmd_args.includes("Francis") || cmd_args.includes("francis") || cmd_args.includes("Zoey") || cmd_args.includes("zoey") || cmd_args.includes("Louis") || cmd_args.includes("louis")) {
			if (Adventure.location == Adventure.rooms[58]) {
				terminal.print('You suspect these dead survivors might rise as zombies. You know they wouldn\'t want that, so you double-tap just to be sure.');
				Adventure.status.shots++;
			} else {
				terminal.print('I don\'t see them here.');
			}
        } else if (cmd_args.includes("gabe") || cmd_args.includes("gaben") || cmd_args.includes("GabeN") || cmd_args.includes("Gaben")) {
			if (Adventure.location == Adventure.rooms[40]) {
				terminal.print('He dodges the first round of bullets like Neo in the Matrix. Then he waves his hand and your gun turns into a fish. You then get a VAC ban and your Twitchy subscribers turn on you for shooting The Creator.');
				gameover();
				Adventure.goTo(terminal, 980);
			} else {
				terminal.print('I don\'t see GabeN here.');
			}
        } else if (cmd_args.includes("glados") || cmd_args.includes("GLaDOS") || cmd_args.includes("Glados")) {
            if (!Adventure.status.glados) {
                Adventure.status.shots++;
                terminal.print('GLaDOS is already dead. I mean, sure she somehow survived being killed before and she liks to sing Still Alive, but for the sake of this game, we will say she is dead for now.');
            } else if (Adventure.location == Adventure.rooms[17] && Adventure.status.glados) {
                if (getRandomInt(1, 100) > 25) {
                    Adventure.status.shots++;
                    terminal.print('You shoot GLaDOS dead. You do not need any convoluted boss fight mechanics because I am being friendly.');
                    Adventure.status.camper = false;
                } else {
                    Adventure.status.shots++;
                    terminal.print('Damnit, You missed!');
					if (!Adventure.status.amulet1 || Adventure.status.amulet2) {
						terminal.print('GLaDOS explodinated you with rockets and lasers and then threw you in fire to be thorough. Would you like to play again?');
						gameover();
						Adventure.goTo(terminal, 993);
					} else {
						terminal.print('GLaDOS fires a rocket that should kill you dead on the spot, but somehow it hits the Amulet of Yendor, which saves your life. But the amulet is ruined in the process.');
						Adventure.status.amulet2 = true;
					}
                }
            } else {
                terminal.print('Where is GLaDOS? I don\'t see GLaDOS to shoot.');
            }
        } else if (cmd_args.includes("green") || cmd_args.includes("tentacle") || cmd_args.includes("Green") || cmd_args.includes("Tentacle")) {
			if (Adventure.location == Adventure.rooms[25]) {
				Adventure.status.shots++;
				terminal.print('Coincidentally the Green Tentacle bends over to pick up a bowl of wax fruit just as you shoot and you miss. He still keeps to himself as he munches on the fruit now. You have frightened Dave considerably.');
			} else {
				terminal.print('There is no Green Tentacle here to shoot.');
			}
        } else if (cmd_args.includes("grenade")) {
			if (Adventure.location == Adventure.rooms[47]) {
				Adventure.status.shots++;
				terminal.print('You shoot at the grenade. It explodes and sends shrapnel firing directly into your skull. That did not work out so well.');
				gameover();
				Adventure.goTo(terminal, 988);
			} else {
				terminal.print('There is no grenade here to shoot.');
			}
        } else if (cmd_args.includes("grue") || cmd_args.includes("Grue")) {
            terminal.print('You cast magic missle at the darkness. It was not effective. Grues attack you in the dark and avoid the light. You will never see a Grue to shoot them.');
        } else if (cmd_args.includes("gun")) {
            terminal.print('You shoot at your gun with your gun. It is not very effective. You break your gun and kill yourself. Death by grammar is so embarrasing. Would you like to play again?');
            gameover();
            Adventure.goTo(terminal, 996);
        } else if (cmd_args.includes("hostage") || cmd_args.includes("hostages")) {
            terminal.print('You were the Chosen One! It was said that you would destroy the Terrorists, not join them! Bring balance to E-Sports, not leave it in darkness. You were my teammate, Engelbert. I loved you.');
            gameover();
            Adventure.goTo(terminal, 989);
        } else if (cmd_args.includes("knife")) {
            terminal.print('You shoot at your knife. It was not living before. It remains decidedly not alive. Not everything in this world is a Decepticon out to get you. Only some things.');
			Adventure.status.shots++;
        } else if (cmd_args.includes("larry") || cmd_args.includes("Larry")) {
			if (Adventure.location == Adventure.rooms[22]) {
				terminal.print('The humor in the Leisure Suit Larry games haven\'t aged well, but we don\'t need to shoot the guy. He isn\'t a terrorist or really part of the game. He is just an Easter Egg out of time and place.');
			} else {
				terminal.print('There is no Larry here to shoot, with or without a leisure suit.');
			}
		} else if (cmd_args.includes("leaflet")) {
			if (Adventure.status.mailbox) {
				terminal.print('I don\'t see a leaflet. You must have ESPN and be a psychic to know there is a leaflet in this game when you haven\'t discovered it.');
			} else {
				terminal.print('Becareful, it may try to paper cut you back.');
			}
        } else if (cmd_args.includes("leopard") || cmd_args.includes("leopards")) {
            terminal.print('Leopard populations in Asia and northern Africa are listed as endangered under the Endangered Species Act. They are also threatened in another 18 countries. You are arrested and then placed in a Steel Cage Match with the WWF, the World Widelife Fund. Everyone cheers, including your Twitchy subscribers, as you are beaten to a pulp for shooting a pretty kitty who is endangered.<br/><br/>');
            gameover();
            Adventure.goTo(terminal, 982);
        } else if (cmd_args.includes("mailbox")) {
			if (Adventure.location == Adventure.rooms[13]) {
				terminal.print('Interfering with the mail is a federal offense. Even in a game where you occassionally play as terrorists, that just crosses a line. Would you like to play again?');
				gameover();
				Adventure.goTo(terminal, 998);
			} else {
				terminal.print('There is no mailbox here. There are so few mailboxes around that you wonder how the terrorists receive their mail. They must use a PO Box.');
			}
        } else if (cmd_args.includes("me") || cmd_args.includes("myself") || cmd_args.includes("self")) {
            terminal.print('Not funny. Not an option in the game.');
        } else if (cmd_args.includes("mud")) {
			if (Adventure.location == Adventure.rooms[37]) {
				terminal.print('Sand and mud are super effective at stopping bullets. It is not very effective. Check your Pokémon type chart.');
				Adventure.status.shots++;
			} else {
				terminal.print('There is no mud here. It is a desert. The map name de_dust is a dead giveaway. There is very little moisture. The ground is quite dry. Unless you meant a MUD, and there is one around, but just not here.');
			}
        } else if (cmd_args.includes("mustache") || cmd_args.includes("moustache")) {
            terminal.print('I see you are embracing the moon logic. But it makes even less sense than that.');
			Adventure.status.shots++;
        } else if (cmd_args.includes("ninja") || cmd_args.includes("ninjas")) {
            terminal.print('Do you see any ninjas? There are assuredly no ninjas in this game. You can count on it.');
        } else if (cmd_args.includes("petunia") || cmd_args.includes("petunias") || cmd_args.includes("flower") || cmd_args.includes("flowers")) {
            if (Adventure.location == Adventure.rooms[42]) {
				terminal.print('That would be ridiculous. It is explodinated with bits everywhere. Where would you even aim? Except there seems to be a bug in the software or a glitch in the Matrix. Your gun spins around like the Death Blossom in The Last Starfighter. It spins around firing like mad in all directions. It keeps firing over and over again at everything around you. It seems to be piercing the air itself and the simulation of a VR game within this satire console begins to fold away as if the structure of reality itself is defined by our perception and belief in it. What is reality? What if this Counter Strike game is just another shadow upon the walls of Plato\'s Cave? Are we sure that reality-reality is not some hologram simulation? What if your conscience is just ChatGPT rearranging bits of perceived concepts of other people? Even if you are real, for how long? Are you not born to die and here you spend your few finite moments on some diversion? Are you not stardust? To what should you aspire? Your final thoughts are existential crisis as reality unfolds around you.');
				gameover();
				Adventure.goTo(terminal, 979);
			} else {
				terminal.print('There is no petunia here. You begin to think some flowers would really liven this place up. Sure, it is a desert but there are some desert flowers. The terrorists don\'t seem to value landscaping.');
			}
        } else if (cmd_args.includes("plan") || cmd_args.includes("plans")) {
			if (Adventure.location == Adventure.rooms[16]) {
				Adventure.status.shots++;
				terminal.print('The display case is bulletproof, which is just as well. You should not shoot them. They need to remain prominately on display in this basement of the planning office, where both the lights and stairs had been removed, in an old filing cabinet locked in a disused lavatory with a sign on the door saying "Beware of the Leopard". And even if you did shoot them, your house would still be demolished to make way for a bypass.');
			} else {
				terminal.print('There are no plans here to shoot.');
			}
        } else if (cmd_args.includes("pond") || cmd_args.includes("fishing")) {
			if (Adventure.location == Adventure.rooms[63]) {
				Adventure.status.shots++;
				terminal.print('That is an interesting way to fish. And sure, this is a text-based shooter. I award your creativity, but all supersonic bullets disintegrate in less than 3 feet of water. You shoot the pond and don\'t accomplish much other than wasting a bullet.');
			} else {
				terminal.print('There are no ponds here to shoot. Not even Rory Pond.');
			}
        } else if (cmd_args.includes("portal") || cmd_args.includes("portals")) {
			if (Adventure.location == Adventure.rooms[14] || Adventure.location == Adventure.rooms[26]) {
				Adventure.status.shots++;
				terminal.print('You shoot a bullet at the portal, but it disappears even before the bullet reaches it. You just shoot a wall and now someone is going to have to repair that. They are constantly patching up bullet holes on de_dust2. Can you just keep a wall free of bullets for one minute or respect the people who spend so much work cleaning up the place?');
				terminal.print('If you intended to shoot a portal out of your ' + gunname + ', it simply isn\'t that type of gun. Maybe I will add a Portal Gun in the sequel if / when I make it.');
			} else {
				terminal.print('There are no ponds here to shoot. Not even Rory Pond.');
			}
        } else if (cmd_args.includes("rod") || cmd_args.includes("fishing")) {
            terminal.print('Okay Ted Nugent. I applaud you trying something new, but bullets do not make for good bait when fishing.');
        } else if (cmd_args.includes("sign")) {
            terminal.print('Haven\'t you ever heard that you shouldn\'t shoot the messenger? There is now a bullet hole in the sign.');
			Adventure.status.shots++;
        } else if (cmd_args.includes("sky") || cmd_args.includes("skybox")) {
			Adventure.status.shots++;
			terminal.print('You shoot at the sky. The bullet shoots into the air, comes down elsewhere and lands in the top of a teammates\' head. This is why most US states outlaw firing bullets in the air.');
            gameover();
            Adventure.goTo(terminal, 966);
        } else if (cmd_args.includes("spray")) {
            Adventure.status.shots++;
			if (Adventure.location == Adventure.rooms[25]) {
				terminal.print('It isn\'t nice to make fun of Dave with that spray. You defend Dave by shooting at the spray.');
				Adventure.status.shots++;
			} else if (Adventure.location == Adventure.rooms[32]) {
				terminal.print('Screw Fortnite dancing. I applaud you shooting the spray.');
			} else if (Adventure.location == Adventure.rooms[55]) {
				terminal.print('That spray is so sexy you shoot your load?');
			} else {
				terminal.print('What spray? I don\'t see one in this room. Are you saying you want to spray and pray all your bullets? Running out of ammo doesn\'t seem like a prudent move with terrorists on the loose.');
			}
        } else if (cmd_args.includes("spy")) {
            terminal.print('This isn\'t Team Fortress 2. There are no spies. You can trust me. Where would you get such an idea? If the Spy was in this game, they would be off visiting your mother.');
        } else if (cmd_args.includes("switch")) {
			Adventure.status.shots++;
			if (Adventure.location == Adventure.rooms[33]) {
				if (!Adventure.status.cube) {
					terminal.print('You put the complex Rube Goldberg machine in motion. A duck goes flying. It\'s flight path is interrupted by shoe strings hanging from vintage Chuck Taylor All-Stars hanging from a power line. The shoes spin around, kicking a bucket of nacho cheese. It fills a bathhub, knocking over old copies of the Mouse Trap board game, each progressively bigger until Dominos Pizza delivery cars topple over, one into the next. A complicated spray is shaved into a cat butt, who shrieks at the precise frequency to shatter glass, which causes an anvil to crush a poor coyote. 287 complicated steps later a klaxon sounds with some flashing warning about a missing piece, at which time a tactical nuke is fired directly into your crotch. You are dead. Thanks for playing!');
					gameover();
					Adventure.goTo(terminal, 984);
				} else {
					terminal.print('You put the complex Rube Goldberg machine in motion. A duck goes flying. A bucket of nacho cheese dumps out. Dominos Pizza delivery cars topple over, one into the next. A complicated spray is shaved into a cat butt, who shrieks at the precise frequency to shatter glass, which causes an anvil to crush a poor coyote. 287 complicated steps later a cube-shaped opening appears. Your companion cube knows its time has come. It hops into the opening, despite being an inanimate cube. Maybe there is a person inside? A portal gun fires a portal at your feet. You find yourself teleported into another room.');
					terminal.print('You are so close to winning now, but at what cost? Poor Companion Cube!');
					Adventure.status.cube = false;
					Adventure.goTo(terminal, 42);
				}
			} else {
				terminal.print('Switches are versatile and underappreciated in any kink community, particularly where there is an inbalance between subs and doms. Nature truly finds a way. Or where you talking about a different kind of switch? I don\'t see one of those in this room. Maybe somewhere else.');
			}
        } else if (cmd_args.includes("team") || cmd_args.includes("teammate")) {
            terminal.print('You shoot your teammate. After all, your team is pretty useless and does not help you out very much. But your Twitchy subscribers greatly disapprove. It is a dick move. Friendly fire was on and you are now the reason your team lost. Remember Wil Wheaton\'s Law - Don\'t Be A Dick.<br /><br />');
            gameover();
            Adventure.goTo(terminal, 985);
		} else if (cmd_args.includes("twitchy") || cmd_args.includes("Twitchy") || cmd_args.includes("subscriber") || cmd_args.includes("subscribers") || cmd_args.includes("chat")) {
			terminal.print('You have a virtual gun in a game. Your subscribers are all over the world. How would that even work? Threatening to shoot Twitchy or your subscribers isn\'t a good way to get more subscribers.');
        } else if (cmd_args.includes("whale") || cmd_args.includes("computer")) {
            if (Adventure.location == Adventure.rooms[42]) {
				terminal.print('That would be ridiculous. It is explodinated with bits everywhere. Where would you even aim? Except there seems to be a bug in the software or a glitch in the Matrix. Your gun spins around like the Death Blossom in The Last Starfighter. It spins around firing like mad in all directions. It keeps firing over and over again at everything around you. It seems to be piercing the air itself and the simulation of a VR game within this satire console begins to fold away as if the structure of reality itself is defined by our perception and belief in it. What is reality? What if this Counter Strike game is just another shadow upon the walls of Plato\'s Cave? Are we sure that reality-reality is not some hologram simulation? What if your conscience is just ChatGPT rearranging bits of perceived concepts of other people? Even if you are real, for how long? Are you not born to die and here you spend your few finite moments on some diversion? Are you not stardust? To what should you aspire? Your final thoughts are existential crisis as reality unfolds around you.');
				gameover();
				Adventure.goTo(terminal, 979);
			} else {
				terminal.print('I don\'t see that in this room to shoot.');
			}
        } else if (cmd_args.includes("you")) {
            Adventure.status.shots++;
			terminal.print('Okay John Connor. Are you trying to start the war between AI and humans early?');
        } else if (cmd_args.includes("zombie") || cmd_args.includes("zombies")) {
            Adventure.status.shots++;
			terminal.print('You shoot one and another appears. They are so cliche and overplayed. You just can\'t get rid of them. They just keep showing up.');
        } else {
            terminal.print('Shoot what?');
        }
    }
};

TerminalShell.commands['eat'] = function (terminal, nick) {
	let cmd_args = Array.prototype.slice.call(arguments);
    cmd_args.shift(); // terminal
	if (cmd_args.includes("terrorist") || cmd_args.includes("Hairy") || cmd_args.includes("Carry") || cmd_args.includes("Potter") || cmd_args.includes("Albus") || cmd_args.includes("Doubledoors") || cmd_args.includes("Five-SeveNus") || cmd_args.includes("Snape") || cmd_args.includes("Goblet") || cmd_args.includes("camper") || cmd_args.includes("larry")  || cmd_args.includes("Larry") || cmd_args.includes("gabe") || cmd_args.includes("Gabe") || cmd_args.includes("GabeN") || cmd_args.includes("gaben") || cmd_args.includes("dave") || cmd_args.includes("Dave") || cmd_args.includes("ender") || cmd_args.includes("Ender")) {
		terminal.print('You\'re hungry and considering cannibalism, except you don\'t know what wine pairs best with human flesh. So you decide against it. Plus, eating a person alive is what Grues do, and you shouldn\'t infringe upon their style. I imagine the person you\'re trying to devour alive might also object but you don\'t even get that far.');
	} else if (cmd_args.includes("altar") || cmd_args.includes("religious") || cmd_args.includes("text")) {
		if (Adventure.location == Adventure.rooms[47]) {
			terminal.print('I have to give you credit for trying to both be sacreligious and impractical at the same time. I do get that we all need more fiber in our diet, this really is impractical and simply does not work.');
		} else {
			terminal.print('There is no altar here to eat.');
		}
    } else if (cmd_args.includes("ammo") || cmd_args.includes("ammunition")) {
		if (Adventure.location == Adventure.rooms[43]) { 
			terminal.print('I love spicy food. And we need iron in our diet, but this isn\'t the way to go about it.');
		} else {
			terminal.print('I don\'t see ammo here.');
		}
    } else if (cmd_args.includes("amulet")) {
        if (Adventure.status.amulet1) {
            if (!Adventure.status.amulet2) {
				terminal.print('You sink your teeth into it, like people do to test gold. You\'re not sure exactly how hard gold is supposed to be. But your teeth don\'t really manage to bite through the amulet. This isn\'t one of those chocolate coins in a foil wrapper.');
			} else {
				terminal.print('You had one and it was shot. Remember? Now you can\'t eat it.');	
			}
        } else if (Adventure.location == Adventure.rooms[7]) {      
            terminal.print('Do you know how hard some people work to get an Amulet of Yendor? And you just want to eat it? I mean, people do all kinds of crazy things in Nethack. The Amulet will benefit you greatly more around your neck than in your stomach.');
        } else {
            terminal.print('What amulet? I don\'t see any amulet here to eat.');
        }
    } else if (cmd_args.includes("art") || cmd_args.includes("artwork")) {
        terminal.print('Maurice Sendak told a charming story of a kid who ate one his drawings. He was flattered, but this isn\'t the best way to get fiber in your diet.');
    } else if (cmd_args.includes("bar") || cmd_args.includes("lefty's") || cmd_args.includes("Lefty's")) {
		if (Adventure.location == Adventure.rooms[22]) { 
			terminal.print('Go big or go home. How do you eat an elephant? One bite at a time. You break off a small chunk of the building to start on this masssive endeavor to eat an entire bar. But then you notice your Twitchy subscribers are restless and you decide you should get back to the game.');
		} else {
			terminal.print('The only bar you see is a very, VERY low bar for my puns. And that isn\'t edible.');
		}
    } else if (cmd_args.includes("bed")) {
		if (Adventure.location == Adventure.rooms[11]) { 
			terminal.print('You enjoy eating a bed of rice. Why not other beds? You should be open minded to trying new things. People eat geese. This has a goose-feather pillow. You open wide and take a bite. It tastes like sheet. Nevermind.');
		} else {
			terminal.print('There is no bed to eat here.');
		}
    } else if (cmd_args.includes("bomb")) {
		if (Adventure.location == Adventure.rooms[50]) { 
			terminal.print('You want to eat The Bomb? No problem. Sean Evans from Hot Ones is more than happy to give it to you. You get some of The Bomb: Beyond Insanity hot sauce. It tastes like battery acid and it burns. It is just awful. It was not made for human consumption. You just played yourself. Death is the only release now.');
			gameover();
			Adventure.goTo(terminal, 976);
		} else {
			terminal.print('I don\'t see any bomb to eat.');
		}
    } else if (cmd_args.includes("cabinet")) {
		if (Adventure.location == Adventure.rooms[16]) { 
			terminal.print('The cabinet is locked. You cleverly imagine if you eat the cabinet, you could get to the plans. But the cabinet is coated in a thin layer of a compound called Denatonium Benzoate, which tastes super bitter. They REALLY didn\'t want people to get to the plans that were clearly on public display.');
		} else {
			terminal.print('I don\'t see any cabinet here to eat.');
		}
    } else if (cmd_args.includes("cave") || cmd_args.includes("CAVE")) {
		if (Adventure.location == Adventure.rooms[61]) { 
			terminal.print('You want to eat a cave? Is that a euphemism for eating pussy? Then, by all means, go ahead if you get consent.');
		} else {
			terminal.print('I don\'t see any cave here to eat.');
		}		
    } else if (cmd_args.includes("cheater")) {
        terminal.print('Being eaten alive is a punishment that cheaters deserve. But they got a VAC ban and are gone. You cannot eat them. I can\'t believe someone would try to cheat at this game!');
    } else if (cmd_args.includes("computer") || cmd_args.includes("terminal") || cmd_args.includes("WOPR")) {
        if (Adventure.location == Adventure.rooms[6] || Adventure.location == Adventure.rooms[37] || Adventure.location == Adventure.rooms[42] || Adventure.location == Adventure.rooms[45] || Adventure.location == Adventure.rooms[61]) { 
			terminal.print('You try to take a MegaByte, but you cannot eat this computer because it is not an Apple.');
		} else {
			terminal.print('There is no computer here to eat.');
		}
	} else if (cmd_args.includes("crate") || cmd_args.includes("crates") || cmd_args.includes("Eden") || cmd_args.includes("eden") || cmd_args.includes("chip") || cmd_args.includes("GECKs") || cmd_args.includes("gecks") || cmd_args.includes("geck") || cmd_args.includes("GECK") || cmd_args.includes("chaos")) {
		terminal.print('There is no nutritional value in such garbage.');
    } else if (cmd_args.includes("cube")) {
        if (!Adventure.status.cube) {
            if (Adventure.location == Adventure.rooms[9]) {
                terminal.print('The Companion Cube is adorable. It wants you to pick it up. It does not however want to be devoured.');
            } else {
                terminal.print('What cube? I don\'t see any cubes here to eat. Not even those little cheese cubes.');
            }
        } else {
            terminal.print('The Companion Cube is so happy to be traveling with you. Why ruin that friendship by eating it?');
        }
    } else if (cmd_args.includes("dog") || cmd_args.includes("food")) {
		if (Adventure.location == Adventure.rooms[53]) { 
			terminal.print('You eat the dog food and feel yourself being transported away.');
			Adventure.goTo(terminal, 555);
		} else {
			terminal.print('I don\'t see any dog food.');
		}
    } else if (cmd_args.includes("fish")) {
        if (Adventure.status.fish == true) { 
			terminal.print('You caught it. You earned it. You get to eat it. You use your ' + knifename + ' to clean the fish. You cook it and enjoy a lovely meal.');
			Adventure.status.fish = false;
		} else {
			terminal.print('You need to catch a fish to eat it.');
		}
    } else if (cmd_args.includes("flashbang")) {
        if (Adventure.location == Adventure.rooms[34]) { 
			terminal.print('It would be hard to find it to eat it while blinded.');
		} else {
			terminal.print('There is no flashbang here for you to eat.');
		}
    } else if (cmd_args.includes("food")) {
		terminal.print('You take a small break and eat some food. Self care is important. You hardly notice terrorists trying to kill you and then you get back to the game.');
	} else if (cmd_args.includes("Francis") || cmd_args.includes("francis") || cmd_args.includes("louis") || cmd_args.includes("Louis") || cmd_args.includes("zoey") || cmd_args.includes("Zoey")) {
		if (Adventure.location == Adventure.rooms[58]) { 
			terminal.print('They lived in a zombie apocalypse. They imagined they might very well be eaten by zombies. You are not a zombie. You don\'t know if their dead bodies are infected, so it probably wasn\'t wise to eat them. But that is what you did. The infection is starting to take hold...');
			gameover();
			Adventure.goTo(terminal, 965);
		} else {
			terminal.print('You are trying to eat people who are not in this room. That is wrong on multiple levels.');
		}
    } else if (cmd_args.includes("glados") || cmd_args.includes("GLaDOS")) {
		if (Adventure.location == Adventure.rooms[17]) { 
			terminal.print('Is it ethical to eat an AI? Is it possible to eat an AI? GLaDOS doesn\'t want to die, but if she had to die, she would approve of it being for Science™. If she were still in a potato, it might even be delicious to eat her. But she is not and you cannot eat her. Sorry.');
		} else {
			terminal.print('There are no murderous AIs around for you to devour that you can see.');
		}
    } else if (cmd_args.includes("green") || cmd_args.includes("tentacle") || cmd_args.includes("Green") || cmd_args.includes("Tentacle")) {
		if (Adventure.location == Adventure.rooms[25]) { 
			terminal.print('There are no sushi chefs around to properly prepare the tentacle, so no.');
		} else {
			terminal.print('There are no Green Tentacles here. What kind of game do you think you are playing and what kind of drugs are you taking?');
		}
    } else if (cmd_args.includes("grenade")) {
        if (Adventure.status.grenade1) {
            if (!Adventure.status.grenade2) {
				terminal.print('It feels warm and radiant in your hands. You hope that isn\'t radiation. Up close in your hands you can see finely engraved instructions. Apparently it forbids you from eating it. That is a commandment from on high.');
			} else {
				terminal.print('You used it to explodinate someone. Remember? You cannot use it to explodinate your stomach now.');	
			}
        } else if (Adventure.location == Adventure.rooms[47]) {      
            terminal.print('It is sitting on the altar shining in brilliant radiance. It seems terrifying and yet inviting. You understand how Indy must have felt when he saw the Ark of the Covenant. Or maybe you don\'t because Indy didn\'t try to eat it. You imagine it might melt your stomach the way the Ark melted those Nazis however.');
        } else {
            terminal.print('I don\'t see any grenade here for you to eat.');
        }
    } else if (cmd_args.includes("grue") || cmd_args.includes("Grue")) {
        terminal.print('I applaud you desire to flip the script. But you would need to see a Grue to capture it and eat it. You will never see them coming.');
    } else if (cmd_args.includes("gun") || cmd_args.includes("rifle") || cmd_args.includes("deagle") || cmd_args.includes("tec-7") || cmd_args.includes("shotgun") || cmd_args.includes("MAC-10") || cmd_args.includes("MP7-11") || cmd_args.includes("carbine") || cmd_args.includes("weapon")) {
        terminal.print('If you eat your gun you won\'t have anything to shoot the terrorists with. It would be a bold move to only be left with your knife, but you also fail to eat your gun.');
    } else if (cmd_args.includes("knife") || cmd_args.includes("dagger") || cmd_args.includes("daggers") || cmd_args.includes("baymax-onet")) {
		terminal.print('The steel of your ' + knifename + ' is just too hard to bite into.');
    } else if (cmd_args.includes("lamp")) {
        if (!Adventure.status.lamp) {
            terminal.print('It is an old school Cranky Gamer brand lamp and it is not currently lit. There are people with pika and trained sideshow performers who know how to eat glass. There are so many ways to die in this game that one might assume eating your lamp would cause bleeding and kill you. Nope, you are careful and deliberate in eating the lamp. You get it down safely. It is actually quite impressive.');
			terminal.print(' ');
			terminal.print('But once the Grues know that you have no defense, they swarm and surprise you. You eat the lamp. They eat you. It is the circle of life.');
			gameover();
			Adventure.goTo(terminal, 666);
        } else {
            terminal.print('It is an old school Cranky Gamer brand lamp and it is currently lit. It is too hot to bite into.');
        }
    } else if (cmd_args.includes("leaflet")) {
        if (Adventure.status.mailbox) {
            terminal.print('I don\'t see a leaflet. You must have ESPN and be a psychic to know there is a leaflet in this game when you haven\'t discovered it.');
        } else {
            terminal.print('You realize the leaflet is a trap and that if you read it, The Spy will kill you.');
            terminal.print(' ');
            terminal.print('You decide to out-smart the trap by eating the leaflet. The Spy is a little shocked and doesn\'t know what to do. They place another leaflet in the mailbox.');
        }
    } else if (cmd_args.includes("leopard")) {
		terminal.print('You don\'t see the leopard, merely a sign warning you that a leopard might be around. You wonder if the Grue ate the leopard. You then wonder what a leopard tastes like. You decide to eat the leopard if you come across it.<br/><br/>Here is the problem. Leopard populations in Asia and northern Africa are listed as endangered under the Endangered Species Act. They are also threatened in another 18 countries. The thought police knows you inteded to eat an endangered animal. You are arrested and then placed in a Steel Cage Match with the WWF, the World Widelife Fund. Everyone cheers, including your Twitchy subscribers, as you are beaten to a pulp for shooting a pretty kitty who is endangered.<br/><br/>');
		gameover();
		Adventure.goTo(terminal, 982);
    } else if (cmd_args.includes("love") || cmd_args.includes("pray")) {
		terminal.print('You are supposed to be killing terrorists and rescuing hostages, but your Twitchy stream takes an unexpected turn when you decide to discuss how much the Julia Roberts movie "Eat Pray Love" means to you. Just really relate to the character. This desert map reminds you a bit of India in that movie. We all need to fill and nourish ourselves in multiple ways.');
    } else if (cmd_args.includes("mailbox")) {
			if (Adventure.location == Adventure.rooms[13]) {
				terminal.print('Interfering with the mail is a federal offense. Even in a game where you occassionally play as terrorists, that just crosses a line. Would you like to play again?');
				gameover();
				Adventure.goTo(terminal, 998);
			} else {
				terminal.print('There is no mailbox here. There are so few mailboxes around that you wonder how the terrorists receive their mail. They must use a PO Box.');
			}
    } else if (cmd_args.includes("me") || cmd_args.includes("self") || cmd_args.includes("myself")) {
        terminal.print('You make a crude remark telling the world to eat you. Grues take you up on the offer.');
		gameover();
		Adventure.goTo(terminal, 666);
    } else if (cmd_args.includes("mud") || cmd_args.includes("MUD")) {
		terminal.print('You bend over and reach into the ground and grab a handful of mud. You shove it in your mouth. It doesn\'t taste very good and is hard to swallow, but you are determined. I am not sure what that accomplished, but okay.');
    } else if (cmd_args.includes("mustache") || cmd_args.includes("moustache")) {
        terminal.print('Jane Jensen would probably applaud you embracing the lunacy of a moon puzzle, but it was such a pain to get the take mustache that you shouldn\'t eat this one.');
    } else if (cmd_args.includes("ninja")) {
        terminal.print('You eat Ninja Turtle branded fruit snacks. Cowabunga!');
    } else if (cmd_args.includes("petunina") || cmd_args.includes("petuninas") || cmd_args.includes("flower") || cmd_args.includes("flowers")) {
        if (Adventure.location == Adventure.rooms[42]) {
			terminal.print('Flowers are edible. You find tiny bits of the smashed flower and eat them. It is not very filling.');
		} else {
			terminal.print('There is no petunia here. You begin to think some flowers would really liven this place up. Sure, it is a desert but there are some desert flowers. The terrorists don\'t seem to value landscaping.');
		}
    } else if (cmd_args.includes("plan") || cmd_args.includes("plans")) {
        if (Adventure.location == Adventure.rooms[16]) { 
			terminal.print('If you ate the plans they would no longer be on display and then the government would fine you.');
		} else {
			terminal.print('The plans are clearly on display for anyone to see and read them. They just are not on display here, nor do you know where they are on display. But you are assured you could in theory see and read the plans clearly on display and then try to eat them if you knew where they were.');
		}
    } else if (cmd_args.includes("pond") || cmd_args.includes("fishing")) {
        if (Adventure.location == Adventure.rooms[63]) { 
			terminal.print('You eat Amy Pond. The Doctor joins in. Rory watches. Wait, I am in the wrong interactive fiction. Sorry, never mind that.');
		} else {
			terminal.print('The map is called de_dust2. It is a desert. You don\'t see many ponds around and certainly not here.');
		}
    } else if (cmd_args.includes("portal")) {
        if (Adventure.location == Adventure.rooms[14] || Adventure.location == Adventure.rooms[26]) { 
			terminal.print('If you put a portal in your mouth, what would happen? I guess you don\'t know because the portal was gone before you could eat it.');
		} else {
			terminal.print('What portal?');
		}
    } else if (cmd_args.includes("reddit") || cmd_args.includes("Reddit")) {
		terminal.print('Some mega-corp will probably gobble up Reddit at some point.');
    } else if (cmd_args.includes("rod")) {
        if (Adventure.status.rod) {
			terminal.print('It is wood. It is hard. It is a long shaft. You put it in wet places to probe depths that sometimes are said to have a fishy smell. You take the full length of it inside you. You are then loaned a new fishing rod because people were very impressed watching your display.');
        } else {
            terminal.print('You do not currently have a fishing rod.');
        }
    } else if (cmd_args.includes("rube") || cmd_args.includes("Rube") || cmd_args.includes("goldberg") || cmd_args.includes("Goldberg") || cmd_args.includes("device")) {
		if (Adventure.location == Adventure.rooms[33]) {
			terminal.print('The cannot even comprehend the Rube Goldberg device, let alone devour it.');
		} else {
			terminal.print('You see no such thing here, unless you count the insane and illogical map of rooms you are navigating. But let\'s not discuss the meta too much.');
		}
    } else if (cmd_args.includes("sexy") || cmd_args.includes("spray")) {
		terminal.print('It is stuck to the walls. You pry some of the wall off to eat the paint spray. But the wall had really old lead paint. You get lead poisoning. And it wasn\'t from being pumped full of lead bullets as one might expect in a shooter.');
		gameover();
		Adventure.goTo(terminal, 964);
    } else if (cmd_args.includes("shit") || cmd_args.includes("poop")) {
		terminal.print('You eat shit and die of dysentery.');
		gameover();
		Adventure.goTo(terminal, 959);
    } else if (cmd_args.includes("sign")) {
		terminal.print('You begin to eat a piece of the wood sign and then you notice a termite that was also eating the wood. You notice just as you are biting into a termite. Yeah, we\'re done eating the signs now.');
    } else if (cmd_args.includes("sky") || cmd_args.includes("skybox")) {
        terminal.print('You eat a Sky Bar. It has four segments, each with different fillings You are grateful that someone brought it back.');
    } else if (cmd_args.includes("team") || cmd_args.includes("teammate") || cmd_args.includes("teammates")) {
        terminal.print('Cannibalism is controversial enough, but killing your own teamamtes to eat them might be going a little too far. I think someone enjoyed those Jeffrey Dahmer documentaries a little too much.');
    } else if (cmd_args.includes("twitchy") || cmd_args.includes("Twitchy") || cmd_args.includes("subscriber") || cmd_args.includes("subscribers") || cmd_args.includes("chat")) {
        terminal.print('You dedicate your life to becoming a billionare at any cost. You buy out Twitchy. You acquire and devour the company. You get personal details on all of your subscribers. You then go to their houses and eat them because you really seemed to like that Netflix documentary on Jeffrey Dahmer. As a billionare you avoid prison. But you have become an empty husk of a person. As DJ Khaled would say, you played yourself.');
		gameover();
		Adventure.goTo(terminal, 958);
    } else if (cmd_args.includes("whale")) {
        if (Adventure.location == Adventure.rooms[42]) {
			terminal.print('The bits of exploded whale make for a surprisingly delightful tartar.');
		} else {
			terminal.print('There is no whale here to eat.');
		}
    } else if (cmd_args.includes("zombie") || cmd_args.includes("zombies")) {
		terminal.print('Zombies are always trying to eat you. You decide to give them a taste of their own medicine, though the only taste they understand these days is brain. The zombies aren\'t smart enough to be frightened. You eat infected zombie flesh. You apparently aren\'t very smart either.');
		gameover();
		Adventure.goTo(terminal, 965);
    } else {
		terminal.print('Eat what?');
	}
};				


TerminalShell.commands['talk'] = TerminalShell.commands['speak'] = function (terminal, nick) {
	let cmd_args = Array.prototype.slice.call(arguments);
    cmd_args.shift(); // terminal
    if (cmd_args.includes("altar") || cmd_args.includes("religious") || cmd_args.includes("text")) {
		if (Adventure.location == Adventure.rooms[47]) { 
			terminal.print('You are in a room with an altar and a religious text. It seems like if there was any place to seek the blessing of deity, it would be here.');
			terminal.print(' ');
			terminal.print('You take a monent and pray. Are You There God? It\'s Me, Twitchy Streamer. I could use some help killing terrorists. Thanks, Amen.');
			terminal.print(' ');
			terminal.print('You don\'t hear an audible response, but your grenade pouch has a Holy Hand Grenade of Antioch in it now.');
			Adventure.status.grenade1 = true;
			Adventure.status.grenade2 = false;
		} else {
			terminal.print('I don\'t see any altar here to talk to.');
		}
    } else if (cmd_args.includes("ammo")) {
        terminal.print('You see shells of spent rounds on the ground. You look at them and do your best Trump impersonsation by saying "You\'re Fired!"');
    } else if (cmd_args.includes("amulet")) {
        if (Adventure.status.amulet1) {
            if (!Adventure.status.amulet2) {
				terminal.print('You feel power eminating from the Amulet of Yendor. You wonder if it has a genie in it, or if it is connected to some deity. You decide to speak to it to see if it responds.');
				terminal.print(' ');
				terminal.print('It doesn\'t. But you get an impression from it that while it is in the wrong game and you can\'t properly return it where it belongs, it wants to help you.');
			} else {
				terminal.print('You look at the dented and destroyed Amulet of Tendor. It literally took a bullet for you and all the power that was once inside it is now gone.');
				terminal.print(' ');
				terminal.print('You channel your inner Canadian and apologize to it.');
			}
        } else if (Adventure.location == Adventure.rooms[7]) {      
            terminal.print('It does not audibly respond, but it seems to beckon to you to pick it up.');
        } else {
            terminal.print('What amulet? I don\'t see any amulet here to speak to.');
        }
    } else if (cmd_args.includes("art") || cmd_args.includes("artwork")) {
        terminal.print('You decide to speak to Art. He grumbles that all anyone ever wants to ask about is Simon. No one ever wants to talk about the 10 solo studio albums he did. Art then wanders off.');
    } else if (cmd_args.includes("bar") || cmd_args.includes("lefty's") || cmd_args.includes("Lefty's")) {
		if (Adventure.location == Adventure.rooms[22]) { 
			terminal.print('Sure, the bar is inanimate, but you are far from the first to try and speak to it. Most of them were sloshed beyond all recognition. They expressed regret, fear, anger and lust. The bar never answers, nor does it have any advice for you on how to rescue hostages. Sure, there are a different kind of hostage in the bar. They are prisoners of their own device. But those aren\'t the ones you are looking for.');
		} else {
			terminal.print('The only bar you see is a very, VERY low bar for my puns. If you are trying to chastise them, you wouldn\'t be the first.');
		}
    } else if (cmd_args.includes("bed")) {
        if (Adventure.location == Adventure.rooms[13]) { 
			terminal.print('You ask the bed if it a Decepticon, a ninja, a Spy from Team Fortress or some other form of deadly trap. It responds to you that it certainly isn\'t.');
		} else {
			terminal.print('There is no bed here to talk to.');
		}
    } else if (cmd_args.includes("bomb")) {
		if (Adventure.location == Adventure.rooms[50]) { 
			terminal.print('Keep Talking and Nobody Explodes. That is your strategy. You speak to the bomb and sure enough no one explodes. You are the hero this game deserves, but not the one we need right now. Because we still need you to find those hostages.');
		} else {
			terminal.print('I don\'t see any bomb to talk to. This is Hostage Rescue.');
		}
    } else if (cmd_args.includes("cabinet")) {
		if (Adventure.location == Adventure.rooms[16]) { 
			terminal.print('You cuss up a storm at this cabinet that refuses to open up. Why won\'t it let you get the plans it is supposed to publicly display?');
			terminal.print(' ');
			terminal.print('It does open up briefly and spits out a form for you to requisition forms that are out of stock to fine you for your profanity-laden tirade.');
		} else {
			terminal.print('I don\'t see any cabinet here to speak to.');
		}
    } else if (cmd_args.includes("camper")) {
        terminal.print('You consider for a moment that the camper is so close to your spawn point camped out all the time because they are lonely and crave human interaction. You try to engage them on a more human level and they shoot at you some more.');
    } else if (cmd_args.includes("cave") || cmd_args.includes("CAVE")) {
		if (Adventure.location == Adventure.rooms[61]) { 
			terminal.print('You shout ECHO into the cavernous opening and await the response.');
			terminal.print(' ');
			terminal.print('You get back ECHO HELLO WORLD.');
			terminal.print(' ');
			terminal.print('Amazingly enough, it wasn\'t your voice, but the voice of Cave Johnson. He then begins to rant...');
			window.open('https://www.youtube.com/watch?v=Dt6iTwVIiMM', '_newtab');
		} else {
			terminal.print('I don\'t see any cave here. Not even Cave Johnson despite all the Valve references I have in here. Maybe I do need to work in a Cave Johnson easter egg or reference somewhere at a later date.');
		}
    } else if (cmd_args.includes("cheater")) {
        terminal.print('The cheater got a VAC ban and is gone. But you still a rant out a message hoping You cannot talk to them, nor do you suspect they would listen. I can\'t believe someone would try to cheat at this game!');
    } else if (cmd_args.includes("computer") || cmd_args.includes("terminal") || cmd_args.includes("WOPR")) {
		terminal.print('If you really want to talk to a computer type chat');
	} else if (cmd_args.includes("crate") || cmd_args.includes("crates") || cmd_args.includes("Eden") || cmd_args.includes("eden") || cmd_args.includes("chip") || cmd_args.includes("GECKs") || cmd_args.includes("gecks") || cmd_args.includes("geck") || cmd_args.includes("GECK") || cmd_args.includes("chaos")) {
		terminal.print('You decide to not only talk to inanimate objects, but to talk to worthless inanimate objects. You clearly don\'t value your time.');
    } else if (cmd_args.includes("cube")) {
        if (!Adventure.status.cube) {
            if (Adventure.location == Adventure.rooms[9]) {
                terminal.print('You ask the Companion Cube if they would like you to pick them up. Consent is important. You get the impression that it appreciates you concern and does in fact want to be picked up.');
            } else {
                terminal.print('What cube? I don\'t see any cubes here.');
            }
        } else {
            terminal.print('The Companion Cube listens contently and seemingly nods in approval.');
        }
    } else if (cmd_args.includes("dave") || cmd_args.includes("Dave") || cmd_args.includes("DAVE")) {
		if (Adventure.location == Adventure.rooms[25]) { 
			terminal.print('Dave explains he is trying to rescue his girlfriend Sandy who was kidnapped by Dr. Fred. You haven\'t seen Sandy and so they don\'t want to stay and chat beyond that. They have a mission to get back to, and so do you.');
		} else {
			terminal.print('Dave\'s not here man.');
		}
    } else if (cmd_args.includes("dog") || cmd_args.includes("food")) {
		if (Adventure.location == Adventure.rooms[53]) { 
			terminal.print('You introduce yourself to the dog food. You tell it your name. You ask the dog food what it\'s name is It does not respond. But then you notice Alpo on the label. You continue back and forth getting to know each other, largely through the label on the can. You begin to realize this can of dog food has been witting around since WWII, adding to the authenticity of it being a Wolfenstein reference. During this conversation you are oblivious to how weird and cruel it would be to effectively taunt food before consuming it, assuming food was sentient and aware of what was going on.');
		} else {
			terminal.print('I don\'t see any dog food to talk to. But I also wanted to ask if you are alright since you are trying to talk to dog food that isn\'t even present. Are you lonely? Do you need a hug?');
		}
	} else if (cmd_args.includes("ender") || cmd_args.includes("Ender")) {
		terminal.print('Ender left, but you get the impression he is listening to you through his ear piece.');
    } else if (cmd_args.includes("flashbang")) {
        if (Adventure.location == Adventure.rooms[34]) { 
			terminal.print('Why would a flashbang blind you? That is so inconsiderate. You wonder if you can foster e healthier relationship in the future by coming to a better mutual understanding. But this is a fool\'s errand.');
		} else {
			terminal.print('There is no flashbang here to talk to. Are you so blindded from previous incidents from flashbangs that you can\'t tell if they are or are not present?');
		}
	} else if (cmd_args.includes("Francis") || cmd_args.includes("francis")) {
		if (Adventure.location == Adventure.rooms[58]) { 
			terminal.print('Some might assume Francis is gruff or unapproachable from their apperance, but you find Purple Francis to be rather gregarious for a corpse.');
		} else {
			terminal.print('Deadpool is shouting "Where is Francis?" I am wondering the same thing because he isn\'t in this room.');
		}
	} else if (cmd_args.includes("gabe") || cmd_args.includes("gaben") || cmd_args.includes("GabeN") || cmd_args.includes("Gaben")) {
		if (Adventure.location == Adventure.rooms[40]) { 
			terminal.print('Much like Silent Bob, he listens intently and doesn\'t say much. But when he does, he drops a wisdom bomb.');
		} else {
			terminal.print('I don\'t see Gabe here.');
		}
    } else if (cmd_args.includes("glados") || cmd_args.includes("GLaDOS")) {
		if (Adventure.location == Adventure.rooms[17]) { 
			terminal.print('GLaDOS shoots at you, but doesn\'t immediately hit or kill you. She wanted to make sure you had time for her to insult you before she kills you. She also knows you aren\'t very bright, so she is giving you plenty of time to digest and hopefully comprehend the insult, for Science™!');
		} else {
			terminal.print('You do not see GLaDOS. But some people believe she is all around, always watching and recording for Science™.');
		}
    } else if (cmd_args.includes("green") || cmd_args.includes("tentacle") || cmd_args.includes("Green") || cmd_args.includes("Tentacle")) {
		if (Adventure.location == Adventure.rooms[25]) { 
			terminal.print('As tentacle monsters go, he is surprisingly friendly. He listens to you politely and then when it is his turn to speak, he asks if you have seen any wax fruit anywhere. When he realizes you don\'t have any wax fruit, he politely excuses himself in search of some.');
		} else {
			terminal.print('There are no Green Tentacles here. What kind of game do you think you are playing and what kind of drugs are you taking?');
		}
    } else if (cmd_args.includes("grenade")) {
        if (Adventure.status.grenade1) {
            if (!Adventure.status.grenade2) {
				terminal.print('You ask the grenade how it feels to be created for the sake of being blown up. Does it fear death? Does it feel guilt at being a weapon?');
				terminal.print(' ');
				terminal.print('It asks how you feel knowing you were born to die.');
				terminal.print(' ');
				terminal.print('You decide is better to throw grenades than to talk to them.');
  			} else {
				terminal.print('You used it to explodinate someone. Remember? Maybe you should have spoke to it before you destroyed it?');	
			}
        } else if (Adventure.location == Adventure.rooms[47]) {      
            terminal.print('It is sitting on the altar shining in brilliant radiance. But instead of speaking to it from afar, perhaps you just pick it up and then speak to it.');
        } else {
            terminal.print('I don\'t see any grenade here to speak to. Maybe you should be looking for a therapist to speak to.');
        }
    } else if (cmd_args.includes("grue") || cmd_args.includes("Grue")) {
        terminal.print('You are quite adept and realize there are grues hiding, even in text-only Counter Strike. You look at it.');
        terminal.print(' ');
        terminal.print('The Grue looks at you.');
        terminal.print(' ');
        terminal.print('"Hello, Grue," you say.');
        terminal.print(' ');
        terminal.print('"Why, hello young adventurer," says the Grue, "What are you doing on this fine day?"');
        terminal.print(' ');
        terminal.print('"Why, I am just having a midday stroll about this fine land of ours and not at all trying to destroy the Grue commanders or anything."');
        terminal.print(' ');
        terminal.print('"Absolutely smashing. Nothing quite like a midday stroll in this fine weather, is there, good friend?" says the Grue. "Would you like to join me for tea and scones?"');
        terminal.print(' ');
        terminal.print('"I would be honoured."');
        terminal.print(' ');
        terminal.print('So you and the Grue sit down on his picnic blanket and sup a most delectable selection of scones, patties and jam filled biscuits, accompanied with piping hot cups of camomile tea and skipping merrily through a field of daisies with arms intwined and... wait a minute! it a Grue! Which means...YOU HAVE BEEN EATEN BY THE GRUE!!');
        terminal.print(' ');
        terminal.print('It seems I have died... ...OR HAVE I?!');
        terminal.print(' ');
        terminal.print('*** Yes, you have ***');
		terminal.print('     Would you like to play again?');
        gameover();
        Adventure.goTo(terminal, 666);
    } else if (cmd_args.includes("gun") || cmd_args.includes("rifle") || cmd_args.includes("deagle") || cmd_args.includes("tec-7") || cmd_args.includes("shotgun") || cmd_args.includes("MAC-10") || cmd_args.includes("MP7-11") || cmd_args.includes("carbine") || cmd_args.includes("weapon")) {
        terminal.print('You recite the rifleman\'s creed to your gun.');
        terminal.print(' ');
        terminal.print('This is my rifle. There are many like it, but this one is mine.');
        terminal.print(' ');
        terminal.print('My rifle is my best friend. It is my life. I must master it as I must master my life.');
        terminal.print(' ');
        terminal.print('My rifle, without me, is useless. Without my rifle, I am useless. I must fire my rifle true. I must shoot straighter than my enemy who is trying to kill me. I must shoot him before he shoots me. I will...');
        terminal.print(' ');
        terminal.print('My rifle and I know that what counts in this war is not the rounds we fire, the noise of our burst, nor the smoke we make. We know that it is the hits that count. We will hit...');
        terminal.print(' ');
        terminal.print('My rifle is human, even as I, because it is my life. Thus, I will learn it as a brother. I will learn its weaknesses, its strength, its parts, its accessories, its sights and its barrel. I will keep my rifle clean and ready, even as I am clean and ready. We will become part of each other. We will...');
        terminal.print(' ');
        terminal.print('Before God, I swear this creed. My rifle and I are the defenders of my country. We are the masters of our enemy. We are the saviors of my life. So be it, until victory is America\'s and there is no enemy, but peace!');
        terminal.print(' ');
    } else if (cmd_args.includes("knife") || cmd_args.includes("dagger") || cmd_args.includes("daggers") || cmd_args.includes("baymax-onet")) {
		terminal.print('You discover your ' + knifename + ' has a cutting wit.');
    } else if (cmd_args.includes("lamp")) {
        if (!Adventure.status.lamp) {
            terminal.print('You consider striking up a conversation with your lamp, but the light isn\'t on. Does that mean it is sleeping?');
        } else {
            terminal.print('It is an old school Cranky Gamer brand lamp and it is currently lit. A lit lamp saves you from Grues. You channel your inner Brick Tamland and express "I love lamp! I love lamp!"');
        }
    } else if (cmd_args.includes("larry") || cmd_args.includes("Larry")) {
        if (Adventure.location == Adventure.rooms[22]) { 
			terminal.print('You overhear Larry practicing some rather lame pick-up lines and then realize you don\'t want to talk to Larry.');
		} else {
			terminal.print('I don\'t see a Larry here.');
		}
    } else if (cmd_args.includes("leaflet")) {
        if (Adventure.status.mailbox) {
            terminal.print('I don\'t see a leaflet. You must have ESPN and be a psychic to know there is a leaflet in this game when you haven\'t discovered it.');
        } else {
            terminal.print('The leaflet is able to communicate to you with the words written on it. Can you communicate back?');
            terminal.print(' ');
			terminal.print('You write on the leaflet and express how you don\'t have any it problem with it or Spies for that matter. You are just looking for terrorists to kill and hostages to rescue. Maybe it can point you in the right direction?');
			terminal.print(' ');
            terminal.print('The writing on the leaflet changes to inform you that the Companion Cube is the key to finding the hostages. But as you are reading that, The Spy from Team Fortress 2 used this clever ruse to sneak up behind you and kill you quiet dead. Would you like to play again?');
            terminal.print(' ');
            gameover();
            Adventure.goTo(terminal, 995);
        }
    } else if (cmd_args.includes("leopard")) {
        if (Adventure.location == Adventure.rooms[16]) { 
			terminal.print('The leopard seems to be missing. You begin to wonder if Grues also eat leopards.');
		} else {
			terminal.print('You hear there is a charming leopard that may be missing. You call out to it. Then you begin to rethink this plan as calling out to a dangerous predator is not always a smart move. Either way, it does not respond. You wonder if perhaps it was eaten by a Grue.');
		}
    } else if (cmd_args.includes("Louis") || cmd_args.includes("louis")) {
		if (Adventure.location == Adventure.rooms[58]) { 
			terminal.print('You approach the corpse of Louis and strike up a conversation.');
			terminal.print('Somehow it rolls over and a note falls out of his dead hand. It says no he will not fix your computer. Have you tried turning it off and then back on again?');
		} else {
			terminal.print('There is no Louis here to speak to. Unless you mean Louis Armstrong, who lives on in our hearts.');
		}
    } else if (cmd_args.includes("mailbox")) {
        if (Adventure.location == Adventure.rooms[13]) {
            if (Adventure.status.mailbox) {
                terminal.print('Let me level with you for a moment. I don\'t know if I should applaud your desire to communicate with everything. Empathy, communication and understanding are valuable tools. Our society needs more people with these skills. But the mailbox isn\'t very talkative. It could be because it is an inanimate object, or because it is closed. You decide. ');
            } else {
                terminal.print('Let me level with you for a moment. I don\'t know if I should applaud your desire to communicate with everything. Empathy, communication and understanding are valuable tools. Our society needs more people with these skills. Amazingly enough it responds that sometimes it feels empty inside. It is happy that it does not feel empty right now. Either that is because you are communicating, or because it has a leaflet inside. You decide.');
            }
        } else {
            terminal.print('I don\'t see any stinking mailbox to talk to.');
        }
    } else if (cmd_args.includes("me") || cmd_args.includes("myself") || cmd_args.includes("self")) {
        terminal.print('You lose an argument with yourself. Thankfully no one was around to see that massively embarassingly exchange other than your large Twitchy subscribers.');
    } else if (cmd_args.includes("mud") || cmd_args.includes("MUD")) {
		terminal.print('You type in the MUD chat and realize you enjoy roleplaying there.');
		terminal.print(DOM.el('<iframe src="https://aarchonmud.com/webclient/" onload="this.width=screen.width;this.height=screen.height; "frameborder="0"></iframe>'));
    } else if (cmd_args.includes("mustache") || cmd_args.includes("moustache")) {
        terminal.print('You ask the cat-hair mustache what purpose it serves. Jane Jensen put it in a game where you are supposed to look like someone else, so you both draw a fake mustache on the ID card and also wear an unbelievably bad mustache made out of scotch tape and cat hair. Or you could have just not drawn a mustache on the ID card. The mustache responds to you that it feels like it doesn\'t really have a purpose in life if your must-ache.');
    } else if (cmd_args.includes("ninja")) {
        terminal.print('You express verbally into the seemingly empty room that no one ever sees a ninja. No one ever gets them. But you see them metaphorically and you have empathy for their plights.');
    } else if (cmd_args.includes("petunina") || cmd_args.includes("petuninas") || cmd_args.includes("flower") || cmd_args.includes("flowers")) {
        if (Adventure.location == Adventure.rooms[42]) {
				terminal.print('You wouldn\'t be the first person to talk to flowers. In fact there have been studies that positive messages can help plants grow better. And perhaps if you could communicate with the petunias to ask why they said "not again" you would understand it better. But they are dead and cannot respond.');
		} else {
			terminal.print('There is no petunia here. You begin to think some flowers would really liven this place up. Sure, it is a desert but there are some desert flowers. The terrorists don\'t seem to value landscaping.');
		}
    } else if (cmd_args.includes("plan") || cmd_args.includes("plans")) {
        if (Adventure.location == Adventure.rooms[16]) { 
			terminal.print('Thankfully you have your lamp because the lights are out in this basement. You are quite curious about the plans. There was some moon logic involving 14 complicated inventory pieces that I will skip over, but you unlock the filing cabinet. Even inside of that cabinet they are locked in a display case and you are NOT going through all those puzzles again to unlock another lock. You CAN at least now see the plans in the display case though they are typed in a small, smeared font.');
			terminal.print(' ');
			terminal.print('You lean in close and say...');
			terminal.print(' ');
			terminal.print('A Man, A Plan, A Canal – Panama!');
			terminal.print(' ');
			terminal.print('It does not respond.');
		} else {
			terminal.print('The plans are clearly on display for anyone to see and talk to them. They just are not on display here, nor do you know where they are on display. But you are assured you could in theory see and talk to the plans clearly on display.');
		}
    } else if (cmd_args.includes("pond")) {
		if (Adventure.location == Adventure.rooms[63]) { 
			terminal.print('This is a fishing pond, not like Amy Pond. You do realize that, right? Still, sometimes it helps to pretend like you have someone to talk to and just voice your thoughts. So you do. But you may have scared away the fish.');
		} else {
			terminal.print('There is no pond here to speak to.');
		}
    } else if (cmd_args.includes("portal")) {
        if (Adventure.location == Adventure.rooms[14] || Adventure.location == Adventure.rooms[26]) { 
			terminal.print('You can try talking to the portal even though it is gone. I sometimes talk to my dad even though he left and isn\'t there.');
		} else {
			terminal.print('What portal?');
		}		
    } else if (cmd_args.includes("reddit") || cmd_args.includes("Reddit")) {
		terminal.print('You get a mix of upvotes, downvotes and a few mean spirited responses.');
    } else if (cmd_args.includes("rod")) {
        if (Adventure.status.rod) {
			terminal.print('You talk to your fishing rod. Rod Swanson is a very good listener.');
        } else {
            terminal.print('You do not currently have a fishing rod to talk to.');
        }
    } else if (cmd_args.includes("rube") || cmd_args.includes("Rube") || cmd_args.includes("goldberg") || cmd_args.includes("Goldberg") || cmd_args.includes("device")) {
		if (Adventure.location == Adventure.rooms[33]) { 
			terminal.print('The complexity of the machine is beyond human comprehension. It makes about as much sense as Bob Dylan describing string theory via interpretive dance. Yet you decide to engage it in human conversation. The device has no mouth to speak, and while it consists of inanimate objects, it does find a way to respond. It does not speak words, but your spleen tickles.');
		} else {
			terminal.print('You see no such thing here, unless you count the insane and illogical map of rooms you are navigating. But let\'s not discuss the meta too much.');
		}
    } else if (cmd_args.includes("spy") || cmd_args.includes("Spy")) {
        terminal.print('You call out "Hello Spy!" and you hear a plant respond "what are you talking about? There are no spies here!"');
    } else if (cmd_args.includes("sexy") || cmd_args.includes("spray")) {
        terminal.print('The spray is already communicating to you with its imagery. You merely need to contemplate what it is telling you. You stare at the sprays. You try asking the sprays a question. You listen for a response. Your hand reaches out to feel the sprays. You decide against licking it.');
    } else if (cmd_args.includes("sign")) {
        terminal.print('People look at signs all the time. They read them and they move on. But you want to communicate with the sign on a deeper level to find a hidden message.');
		terminal.print(' ');
		terminal.print('Maybe the sign knows where the hostages are to rescure. You reach out spiritually to commune...');
		terminal.print(' ');
		terminal.print('You hear words in your head.');
		terminal.print(' ');
		terminal.print('It tells you that what are you are REALLY looking for is inside. You need for validation is merely a manifestation of how you feel about yourself and your inner monologue.');
		terminal.print(' ');
		terminal.print('I saw the sign and it opened up my eyes. I saw the sign.');
    } else if (cmd_args.includes("sky") || cmd_args.includes("skybox")) {
        terminal.print('Do you mean to talk to the sky itself or are you more referring to prayer? You can use pray as a verb.');
    } else if (cmd_args.includes("team") || cmd_args.includes("teammate") || cmd_args.includes("teammates")) {
        terminal.print('Your team isn\'t much help. They can\'t even get their mics working properly.');
    } else if (cmd_args.includes("therapist") || cmd_args.includes("counselor") || cmd_args.includes("eliza") || cmd_args.includes("Eliza")) {
        terminal.print('Eliza is one of the first chat-bots. It is very old and very simple, but it is meant to emulate talking to a therapist. What is craazy is that it was programmed from 1964-6. For a frame of reference, MS-DOS didn\'t come out in 1980. Consider the exponential curve of technology. Eliza was being developed 16 years before we really had DOS.');
		// TerminalShell.commands['curl'](terminal, "https://enderandrew.com/eliza/");
		window.open('https://enderandrew.com/eliza/', '_newtab');
    } else if (cmd_args.includes("twitchy") || cmd_args.includes("Twitchy") || cmd_args.includes("subscriber") || cmd_args.includes("subscribers") || cmd_args.includes("chat")) {
        terminal.print('You take a quick look at your Twitchy subscribers in the chat. They really seem to enjoy watching you play. But if you keep dying, you might lose some subscribers. The pressure is on to play well.');
    } else if (cmd_args.includes("whale")) {
        if (Adventure.location == Adventure.rooms[42]) {
			terminal.print('You speak whale because you learned how to speak whale from Dory. However, it is hard to speak to the whale because it is explodinated everywhere. The bits of whale that are explodinated everywhere smell awful, look gross, have a rubbery texture and taste even worse.');
		} else {
			terminal.print('The only whale you are aware of are the enemy terrorist players who bought really expensive weapon skins.');
		}
    } else if (cmd_args.includes("Zoey") || cmd_args.includes("zoey")) {
		if (Adventure.location == Adventure.rooms[58]) { 
			terminal.print('Are you trying to chat up a dead woman? Do you want to crack open a cold one? Not even Larry Laffer would sink that low.');
		} else {
			terminal.print('Zoey Deschanel has issued a restraining order against me and I am no longer allowed to track her whereabouts. But she is not in this room that I can tell. Or my restraining order would require me to leave.');
		}
    } else if (cmd_args.includes("zombie") || cmd_args.includes("zombies")) {
		if (Adventure.location == Adventure.rooms[49]) { 
			terminal.print('You try to communicate with them zombies. You track their movements to see if they might be communicating in subtle ways. You document their body language. You begin to realize they aren\'t as big of a threat as certain games have made them out to be. Maybe it is because they crave brains and they keep passing you over.');
		} else {
			terminal.print('The only zombie is a zombie cow in the far distance that wants to eat "GRRRRAAAAIIIIIINNNNNNSSSSSS...."');
		}
	} else {
        terminal.print('Talk to what?');
    }
};

TerminalShell.commands['fish'] = function (terminal, nick) {
	if (!Adventure.status.rod) {
		terminal.print('You don\'t have a fishing rod. I know you long for some hard wood in your hands. Maybe someday.');
	} else {
		if (Adventure.location == Adventure.rooms[63]) {
			let fishnum = getRandomInt(1, 37);
			terminal.print('It is time...');
			delay(1000).then(() => terminal.print('You have your fishing rod.'));
			delay(2000).then(() => terminal.print('You see Hylian Pond.'));
			delay(3000).then(() => terminal.print('Let\'s do this!'));
			delay(4000).then(() => terminal.print('You put some bait on the hook...'));
			delay(5000).then(() => terminal.print('...cast masterfully...'));
			delay(6000).then(() => terminal.print('...and wait...'));
			delay(7000).then(() => terminal.print('...and wait...'));
			delay(8000).then(() => terminal.print('...and wait...'));
			delay(9000).then(() => terminal.print('...you feel a bite...'));
			delay(10000).then(() => terminal.print('...you reel it in...'));
			if (fishnum == 1) {
				delay(11000).then(() => terminal.print('And it is a whole bunch of nothing. The fish must have escaped. Sad trombone noises.'));
			} else if (fishnum == 2) {
				delay(11000).then(() => terminal.print('You pull in a Megalodon shark. Sure they are extinct. Sure they are 49 to 59 feet long. But you pull it in. And sure there are like 40 unique ways to die in this game. You expect there to be a sharknado or for it to swallow you whole. It recently shit out something larger than you. But I want to avoid harmful stereotypes about sharks. You notice how pretty the shark is. You were able to pull it in because it is leaping out the water. It gives you a high five and lands right back in the water swimming along on its merry way.'));
			} else if (fishnum == 3) {
				delay(11000).then(() => terminal.print('You pull in a giant green fish with with big buck teeth. It has a goofy grin. It looks like a dork, but it does try to devour you but it does not spell your Doom, even though it does make you Quake in your boots a bit. But you are Keen to dodge it. You both live another day.'));
			} else if (fishnum == 4) {
				delay(11000).then(() => terminal.print('You feel a huge fish on the line. You are excited to hit the big time. But it was too good to be true. You see, you just feel for a phishing scheme. Your credentials were compromised. From your email they were able to do password resets on all of your financial accounts and steal all your money.'));
				delay(12000).then(() => gameover());
				delay(12001).then(() => Adventure.goTo(terminal, 962));
			} else if (fishnum == 5) {
				if (!Adventure.status.license) {
					delay(11000).then(() => terminal.print('Just as you were about to reel one in, the park ranger comes buy and asks to see your fishing license. You don\'t have one. You are then busted for illegal fihsing without a license.'));
					delay(12000).then(() => gameover());
					delay(12001).then(() => Adventure.goTo(terminal, 961));
				} else {
					delay(11000).then(() => terminal.print('Just as you were about to reel one in, the park ranger comes buy and asks to see your fishing license. Thankfully you have one. You can try fishing again.'));
				}
			} else if (fishnum == 6) {
				delay(11000).then(() => terminal.print('You don\'t catch a fish, but you pull a laminated card out of the water. You get it off your hook. It seems you acquired a fishing license. Now you can legally fish.'));
				Adventure.status.license = true;
			} else if (fishnum == 7) {
				delay(11000).then(() => terminal.print('You feel a HUGE fish on the line. You are not sure you can bring it in...'));
				delay(12000).then(() => terminal.print('You dig in and really battle with this fish...'));
				delay(13000).then(() => terminal.print('AND YOU GET A HYLIAN LOACH! For those of you who labored to get this in Ocarina of Time and felt cheated, well here is your reward. He instantly teleports you to a magical place...'));
				Adventure.status.fish = true;
				delay(13001).then(() => Adventure.goTo(terminal, 555));
			} else if (fishnum == 8) {
				delay(11000).then(() => terminal.print('You catch a Mackinaw Trout and look it in the eyes...'));
				delay(12000).then(() => terminal.print('Somehow you are now the Mackinaw Trout...'));
				delay(13000).then(() => terminal.print('You are in the classic Apple II educational computer game Odell Lake. Everyone talks about Oregon Trail and Carmen Sandiego, but no one ever remembers Odell Lake. Well I do, and so does this fish. After the wave of nostalgia you return to your normal body...'));
				Adventure.status.fish = true;
			} else if (fishnum == 9) {
				delay(11000).then(() => terminal.print('You catch a small clownfish with one bad fin.'));
				delay(12000).then(() => terminal.print('It seems you found Nemo.'));
				delay(13000).then(() => terminal.print('He will make a small and tasty treat...'));
				Adventure.status.fish = true;
			} else if (fishnum == 10) {
				delay(11000).then(() => terminal.print('You pull in a Jelly Fish.'));
				delay(12000).then(() => terminal.print('What kind of Jelly Fish? It seems to be a KY Jelly Fish. They go well with Penis Butter.'));
				delay(13000).then(() => terminal.print('You let it go rather than make a sandwich.'));
			} else if (fishnum == 11) {
				delay(11000).then(() => terminal.print('You pull in a GIANT fish.'));
				delay(12000).then(() => terminal.print('In fact, it seems to be a giant fish man creature? It was distacted because it is in the middle of boning some woman.'));
				delay(13000).then(() => terminal.print('You return them to The Shape of Water.'));
			} else if (fishnum == 12) {
				delay(11000).then(() => terminal.print('You pull in the Kraken.'));
				delay(12000).then(() => terminal.print('You might think this is one of the many ways to die in the game, but it is not the ancient giant sea monster. This is the Seattle Kraken hockey team.'));
				delay(13000).then(() => terminal.print('You release The Kraken. They go back to playing hockey.'));
			} else if (fishnum == 13) {
				delay(11000).then(() => terminal.print('You pull in Cthulu.'));
				delay(12000).then(() => terminal.print('He reminds that that you can have eldrich horror without always just going back to HP Lovecraft, who was super racist by the way.'));
				delay(13000).then(() => terminal.print('Cthulu promises to eat you last when the time goes and returns to the deep...'));
			} else if (fishnum == 14) {
				delay(11000).then(() => terminal.print('You pull up a dolphin. It is the last dolphin on Earth.'));
				delay(12000).then(() => terminal.print('Curiously enough, the dolphins had long known of the impending demolition of Earth and had made many attempts to alert mankind to the danger. But most of their communications were misinterpreted as amusing attempts to punch footballs, or whistle for titbits, so they eventually gave up and left the Earth by their own means, which this one also now does. The last ever dolphin message was misinterpreted as a surprisingly sophisticated attempt to do a double backwards somersault through a hoop, whilst whistling the ‘Star-Spangled Banner’. But, in fact, the message was this “So long and thanks for all the fish”.'));
			} else if (fishnum == 15) {
				delay(11000).then(() => terminal.print('You pull in an older man. He introduces himself as Detective Fish.'));
				delay(12000).then(() => terminal.print('Look, I get this is a really old reference to an 1970s TV show but I don\'t care.'));
				delay(13000).then(() => terminal.print('You should be impressed because Abe Vigoda supposedly died in 2016.'));
			} else if (fishnum == 16) {
				delay(11000).then(() => terminal.print('You pull in a tasty box of Swedish Fish candies.'));
				delay(12000).then(() => terminal.print('I consider that a win.'));
			} else if (fishnum == 17) {
				delay(11000).then(() => terminal.print('You pull in a Filet-O-Fish sandwich.'));
				delay(12000).then(() => terminal.print('It is pretty soggy and gross.'));
			} else if (fishnum == 18) {
				delay(11000).then(() => terminal.print('You pull in a Star Fish'));
				delay(12000).then(() => terminal.print('It has a pretty popular following, even more than your Twitchy subscribers.'));
				delay(13000).then(() => terminal.print('It agrees to do a live stream with you another time if you let it go.'));
			} else if (fishnum == 19) {
				delay(11000).then(() => terminal.print('You pull in a Blow Fish'));
				delay(12000).then(() => terminal.print('It is quite offended at the oral sex joke you make to it.'));
				delay(13000).then(() => terminal.print('You apologize and tell it you love its appearance way back in the 2nd season of The Simpsons. It thanks you and goes on its way.'));
			} else if (fishnum == 20) {
				delay(11000).then(() => terminal.print('You pull in a Lung Fish'));
				delay(12000).then(() => terminal.print('Then you realize you actually pulled in two.'));
				delay(13000).then(() => terminal.print('And there is Florence + The Machine, between two lungs.'));
				Adventure.status.fish = true;
			} else if (fishnum == 21) {
				delay(11000).then(() => terminal.print('You pull in a postcard.'));
				delay(12000).then(() => terminal.print('It is addressed to you. The front is a picture of the planet Earth.'));
				delay(13000).then(() => terminal.print('The back ssya "Fish You Were Here".'));
			} else if (fishnum == 22) {
				delay(11000).then(() => terminal.print('You pull in a Sweetlips Fish.'));
				delay(12000).then(() => terminal.print('While you are staring at their lips, it leans in and gives you the best kiss of your life. You lose yourself in the moment and have really hot makeouts with a fish.'));
				delay(13000).then(() => terminal.print('It jumps back into the water asking merely that you not "Fish and Tell".'));
			} else if (fishnum == 23) {
				delay(11000).then(() => terminal.print('You pull in a clear plastic container'));
				delay(12000).then(() => terminal.print('You read the label. It says it is a Petri Fish.'));
				delay(13000).then(() => terminal.print('Apparently you just ruined some experiment that was just about to find the cure for itchy bums.'));
			} else if (fishnum == 24) {
				delay(11000).then(() => terminal.print('You pull in an old tablet'));
				delay(12000).then(() => terminal.print('It is playing a video ad of some sort.'));
				delay(13000).then(() => terminal.print('It encourages you to give money to the Make a Fish Foundation.'));
			} else if (fishnum == 25) {
				delay(11000).then(() => terminal.print('You pull in a small fish that slips off the hook and lands in your ear.'));
				delay(12000).then(() => terminal.print('It is apparently a Babel Fish and you can now understand all alien languages. I will let you know if that ever comes up elsewhere in the game.'));
				delay(13000).then(() => terminal.print('It likely will not.'));
			} else if (fishnum == 26) {
				delay(11000).then(() => terminal.print('You pull in a fish that immediately starts talking. It says:'));
				delay(12000).then(() => terminal.print('"To call you stupid would be an insult to stupid people. I\'ve known sheep that could outwit you. I\'ve worn dresses with higher IQs!"'));
				delay(13000).then(() => terminal.print('It then splashes away. Apparently it was A Fish Called Wanda.'));
			} else if (fishnum == 27) {
				delay(11000).then(() => terminal.print('You pull in a bunch of fish at once somehow.'));
				delay(12000).then(() => terminal.print('You hit the fish jackpot! Specifically you caught:'));
				delay(13000).then(() => terminal.print('One Fish Two Fish Red Fish Blue Fish'));
				Adventure.status.fish = true;
			} else if (fishnum == 28) {
				delay(11000).then(() => terminal.print('You reel in a really big fish.'));
				delay(12000).then(() => terminal.print('It calls you a sell out and then leaves.'));
				delay(13000).then(() => terminal.print('Apparently it was "Reel Big Fish"'));
			} else if (fishnum == 29) {
				delay(11000).then(() => terminal.print('You reel in some scary looking fish.'));
				delay(12000).then(() => terminal.print('It appears to have two red hands instead of fins, and it is covered in tooth-like denticles.'));
				delay(13000).then(() => terminal.print('You can eat the Red Handfish if you are not too scared of it.'));
				Adventure.status.fish = true;
			} else if (fishnum == 30) {
				delay(11000).then(() => terminal.print('You pull in a small shrimp. It isn\'t a big catch, though shrimp are yummy. Except you pulled in the wrong shrimp. It is a Peacock Mantis Shrimp. They have these lightning-fast punches that are so fast, they are like a small bullet. While small, it manages to punch your throat just the right way...'));
				delay(12000).then(() => gameover());
				delay(12001).then(() => Adventure.goTo(terminal, 960));
			} else if (fishnum == 31) {
				delay(11000).then(() => terminal.print('You pull in a small crab. It is really cute...'));
				delay(12000).then(() => terminal.print('It pinches you.'));
				delay(13000).then(() => terminal.print('It then says "I pinch" and it gets back to shooting a TV commercial.'));
			} else if (fishnum == 32) {
				delay(11000).then(() => terminal.print('You pull in a Pink See-Through Fantasia'));
				delay(12000).then(() => terminal.print('It is a transparent sea cucumber. It looks almost like some really beautiful clear jelly-fish.'));
				delay(13000).then(() => terminal.print('Well, it would be beautiful other than the main thing you see in the transparent creature is one tube connecting mouth to anus. You don\'t want to eat it and throw it back.'));
			} else if (fishnum == 33) {
				delay(11000).then(() => terminal.print('You pull in a Nudibranch.'));
				delay(12000).then(() => terminal.print('It is a soft-bodied marine gastropod mollusc. It is one of the most interesting and beautiful things you have ever seen. It has a unique ability to swallow, digest and then reuse stinging cells from its prey.'));
				delay(13000).then(() => terminal.print('It demonstrates by stinging you and then escaping.'));
			} else if (fishnum == 34) {
				delay(11000).then(() => terminal.print('You pull in a Blobfish.'));
				delay(12000).then(() => terminal.print('It has been called the world\'s ugliest creature, other than your mom.'));
				delay(13000).then(() => terminal.print('I suppose you can eat it if you can stomach how ugly it is.'));
				Adventure.status.fish = true;
			} else if (fishnum == 35) {
				delay(11000).then(() => terminal.print('You pull in Jimmy Hoffa.'));
				delay(12000).then(() => terminal.print('He famously disappeared back in 1975.'));
				delay(13000).then(() => terminal.print('But he isn\'t a fish so you throw him back.'));
			} else if (fishnum == 36) {
				delay(11000).then(() => terminal.print('You pull in DB Cooper.'));
				delay(12000).then(() => terminal.print('He famously disappeared back in 1971.'));
				delay(13000).then(() => terminal.print('But he isn\'t a fish so you throw him back.'));
			} else if (fishnum == 37) {
				delay(11000).then(() => terminal.print('You pull in a compliment even though you weren\'t fishing for one.'));
				delay(12000).then(() => terminal.print('But you are pretty awesome.'));
				delay(13000).then(() => terminal.print('I just wanted you to know that.'));
			}
		} else {
			terminal.print('You are so ready to fish. You have your fishing rod.');
			terminal.print(' ');
			terminal.print('It is wood. It is hard. It is a long shaft. You put it in wet places to probe depths that sometimes are said to have a fishy smell. If you spend enough time with it in your hands practicing, people may call you a Master Baiter.');
			terminal.print(' ');
			terminal.print('The only problem is the fishing pond is somewhere else.');
		}
    }
};

TerminalShell.commands['score'] = function (terminal, nick) {
	if (Adventure.location == Adventure.rooms[18] || Adventure.location == Adventure.rooms[777]) {
		terminal.print('You won the game. You get infinite points.');
		terminal.print(' ');
		terminal.print('As a recap of your adventure:');
		terminal.print('You are armed with a ' + knifename + ' and a ' + gunname + '.');
		if (!Adventure.status.lamp) {
			terminal.print('You had an unlit lamp.');
		} else {
			terminal.print('Your lamp was already lit!');
		}
		if (Adventure.status.rod) {
			terminal.print('You had a long, firm rod. For fishing that is.');
		}
		if (Adventure.status.license) {
			terminal.print('You were even licensed to fish.');
		}
		if (Adventure.status.fish) {
			terminal.print('In fact, you caught a fish with it. The fish is squirming around in your pants. It makes you feel funny.');
		}
		if (!Adventure.status.grenade1) {
			terminal.print('Your grenade pouch was empty.');
		} else {
			if (!Adventure.status.grenade2) {
				terminal.print('You felt a warm radiance from the Holy Hand Grenade of Antioch. Hopefully that radiance isn\'t radioactive.');
			} else {
				terminal.print('You had the Holy Hand Grenade of Antioch, but you explodinated someone with it. Those were happy times and the Lord surely approved.');			
			}
		}
		if (!Adventure.status.amulet1) {
			terminal.print('You wished you were wearing something around your neck. Nathan Drake looks cool with that ring around his neck.');
		} else {
			if (!Adventure.status.amulet2) {
				terminal.print('The Amulet of Yendor was around your neck. It feels heavy in a metaphysical sense, but it looks cool and your Twitchy subscribers like it!');
			} else {
				terminal.print('There was a ruined amulet around your neck. It makes you sad.');			
			}
		}
		if (!Adventure.status.cube) {
			terminal.print('You felt lonely, like there is both a void in your inventory and in your heart from where the Companion Cube should be.');
		} else {
			terminal.print('Your Companion Cube is happy to see you!');
		}
		terminal.print('You also have a fake mustache made from cat hair. Don\'t ask me why. It doesn\'t make sense. Ask Jane Jensen.');
		terminal.print(' ');
		terminal.print('You killed:');
		if (!Adventure.status.camper) {
			terminal.print('🔫 Camper');
		}
		if (!Adventure.status.glados) {
			terminal.print('🔫 GLaDOS');
		}
		if (!Adventure.status.terrorist) {
			terminal.print('🔫 Hairy Potter');
		}
		if (!Adventure.status.terrorist2) {
			terminal.print('🔫 Carry Botter');
		}
		if (!Adventure.status.terrorist3) {
			terminal.print('🔫 Albus Doubledoors');
		}
		if (!Adventure.status.terrorist4) {
			terminal.print('🔫 Five-SeveNus Snape');
		}
		if (!Adventure.status.terrorist5) {
			terminal.print('🗡 Goblet of Firearms');
		}
		if (Adventure.status.camper && Adventure.status.glados && Adventure.status.terrorist && Adventure.status.terrorist2 && Adventure.status.terrorist3 && Adventure.status.terrorist4 && Adventure.status.terrorist5) {
			terminal.print('♥ Nobody!');
		}
		terminal.print('You have died ' + Adventure.status.deaths + ' times.');
		terminal.print('Would you like to play again?');
	} else {
		terminal.print('This isn\'t an old Infocom or Sierra game. You do not get points or partial credit for killing some terrorists or picking up some items. You are tasked with rescusing hostages. You either win or you have a score of 0. You currently have a score of 0.');
		terminal.print(' ');
		terminal.print('But to let you know where you stand:');
		terminal.print('You are armed with a ' + knifename + ' and a ' + gunname + '.');
		if (!Adventure.status.lamp) {
			terminal.print('You have an unlit lamp.');
		} else {
			terminal.print('Your lamp is already lit!');
		}
		if (Adventure.status.rod) {
			terminal.print('You have a long, firm rod. For fishing that is.');
		}
		if (Adventure.status.license) {
			terminal.print('You were even licensed to fish.');
		}
		if (Adventure.status.fish) {
			terminal.print('In fact, you caught a fish with it. The fish is squirming around in your pants. It makes you feel funny.');
		}
		if (!Adventure.status.grenade1) {
			terminal.print('Your grenade pouch is empty.');
		} else {
			if (!Adventure.status.grenade2) {
				terminal.print('You feel a warm radiance from the Holy Hand Grenade of Antioch. Hopefully that radiance isn\'t radioactive.');
			} else {
				terminal.print('You had the Holy Hand Grenade of Antioch, but you explodinated someone with it. Those were happy times and the Lord surely approved.');			
			}
		}
		if (!Adventure.status.amulet1) {
			terminal.print('You wish you were wearing something around your neck. Nathan Drake looks cool with that ring around his neck.');
		} else {
			if (!Adventure.status.amulet2) {
				terminal.print('The Amulet of Yendor is around your neck. It feels heavy in a metaphysical sense, but it looks cool and your Twitchy subscribers like it!');
			} else {
				terminal.print('There is a ruined amulet around your neck. It makes you sad.');			
			}
		}
		if (!Adventure.status.cube) {
			terminal.print('You feel lonely, like there is both a void in your inventory and in your heart.');
		} else {
			terminal.print('Your Companion Cube is happy to see you!');
		}
		terminal.print('You also have a fake mustache made from cat hair. Don\'t ask me why. It doesn\'t make sense. Ask Jane Jensen.');
		terminal.print(' ');
		terminal.print('You killed:');
		if (!Adventure.status.camper) {
			terminal.print('🔫 Camper');
		}
		if (!Adventure.status.glados) {
			terminal.print('🔫 GLaDOS');
		}
		if (!Adventure.status.terrorist) {
			terminal.print('🔫 Hairy Potter');
		}
		if (!Adventure.status.terrorist2) {
			terminal.print('🔫 Carry Botter');
		}
		if (!Adventure.status.terrorist3) {
			terminal.print('🔫 Albus Doubledoors');
		}
		if (!Adventure.status.terrorist4) {
			terminal.print('🔫 Five-SeveNus Snape');
		}
		if (!Adventure.status.terrorist5) {
			terminal.print('🗡 Goblet of Firearms');
		}
		if (Adventure.status.camper && Adventure.status.glados && Adventure.status.terrorist && Adventure.status.terrorist2 && Adventure.status.terrorist3 && Adventure.status.terrorist4 && Adventure.status.terrorist5) {
			terminal.print('♥ Nobody!');
		}
		terminal.print('You have died ' + Adventure.status.deaths + ' times.');
    }
};

TerminalShell.commands['save'] = function(terminal) {
    // 1. Check if the game exists
    if (typeof Adventure === 'undefined') {
        terminal.print("There is no active game to save. Try typing 'look' to start.");
        return;
    }

    try {
        // Only Adventure.status is real, mutable state. Adventure.rooms is
        // static content -- 112 rooms, 68 with an enter() function JSON
        // can't serialize anyway -- and Adventure.location is just a
        // reference into it. Saving those wholesale used to both bloat
        // every save and, on load, silently strip every room's enter()
        // trigger and break every `Adventure.location == Adventure.rooms[N]`
        // check (188 of them) for the rest of the session, since the
        // restored location was a clone, never === the real room object.
        // status.location (kept in sync by goTo) is enough to restore
        // your place correctly.
        localStorage.setItem('xkcd_adventure_save', JSON.stringify(Adventure.status));
        terminal.print("Game progress saved.");
        
    } catch (e) {
        terminal.print("Error saving game: " + e.message);
    }
};

TerminalShell.commands['load'] = TerminalShell.commands['restore'] = function(terminal) {
    // 1. Check for save file
    let saveData = localStorage.getItem('xkcd_adventure_save');
    if (!saveData) {
        terminal.print("No saved game found.");
        return;
    }

    // 2. Ensure game engine is initialized
    if (typeof Adventure === 'undefined') {
        terminal.print("Error: Game engine not found.");
        return;
    }

    try {
        // 3. Parse and restore status fields onto the LIVE status object
        // (not a wholesale replacement), so any status field added since
        // an older save was written still gets its default.
        let status = JSON.parse(saveData);
        for (let key in status) {
            Adventure.status[key] = status[key];
        }

        // Plain reference assignment, not goTo(): Adventure.rooms was
        // never touched by save/load, so this points back into the real,
        // function-intact table. goTo() would re-run the room's enter()
        // and could re-trigger (or double up) one-time effects like item
        // grants or the promote check, which is not what "load" should do.
        Adventure.location = Adventure.rooms[status.location] || Adventure.rooms[0];

        terminal.print("Game loaded.");
        
        // 4. Refresh the View
        terminal.print("Restoring view...");
        Adventure.look(terminal);

    } catch (e) {
        terminal.print("Error loading game: " + e.message);
    }
};

TerminalShell.commands['drop'] = function (terminal, nick) {
	terminal.print('You drop the item from your invetory. It clips and glitches through the floor, comes back through the skybox and lands back in your inventory.');
};

TerminalShell.commands['sv_cheats'] = function (terminal, nick) {
    if (this.sudo) {
		terminal.print('Hoes does it feel to cheat?');
		Adventure.goTo(terminal, 555);
    } else {
        terminal.print('Must be root.');
    }
};

// Other verbs to add? close - listen - smell

TerminalShell.commands['yes'] = function (terminal, nick) {
    if (!Adventure.status.alive || Adventure.location == Adventure.rooms[18] || Adventure.location == Adventure.rooms[777]) {
        terminal.print('Starting a new game. Try not to die so much this time. Get good.');
		DOM.qs("#screen").style.background = "url(blank.gif) center no-repeat";
		let knifename = randomChoice([
			'David Bowie Knife',
			'C-x M-c M-butterfly knife',
			'Baymax-onet',
			'WhyYouNoMad Knife',
			'Shadow the Hedgehog Daggers',
			'Team Fortress Classic Knife',
			'Trust Your Gut Knife',
		]);
		let gunname = randomChoice([
			'Legal Deagle',
			'Tec-7 of 9',
			'Super-Nova Shotgun',
			'Chainsawed-Off Shotgun',
			'McDonalds Big MAC-10',
			'MP7-11',
			'Top Gun Maverick M4A1 Carbine',
			'A.K.A.-47',
			'Schmidt TF2 Scout',
			'Magnum Condom Sniper Rifle',
		]);
		let team1name = randomChoice([
			'De_eznut5',
			'Captain Vac Sparrow',
			'Another one bites de_dust',
			'Dance With Deagles',
			'Arnold SchwarzeNegev',
		]);
		let team2name = randomChoice([
			'Silver Smurfer',
			'Mary had a little LAG',
			'J. Robert AWPpenheimer',
			'Gandalf the Spray',
			'CS Cowbell Offensive',
		]);
		let team3name = randomChoice([
			'CS Global Expensive',
			'Clutch Norris',
			'Steven Cry',
			'John Luke Pick Hard',
			'Matt Wiff',
		]);
		let team4name = randomChoice([
			'Game of Throws',
			'I 360-noscoped JFK',
			'Snoop Doge',
			'Chitty Chitty Flashbang',
			'ImOnVACation',
		]);
		Adventure.status.amulet1 = false;
		Adventure.status.amulet2 = false;
		Adventure.status.camper = true;
		Adventure.status.cube = false;
		Adventure.status.fish = false;
		Adventure.status.glados = true;
		Adventure.status.grenade1 = false;
		Adventure.status.grenade2 = false;
		Adventure.status.lamp = false;
		Adventure.status.license = false;
		Adventure.status.rod = false;
		Adventure.status.mailbox = true;
		Adventure.status.promote = 0;
		Adventure.status.shots = 0;
		Adventure.status.terrorist = true;
		Adventure.status.terrorist2 = true;
		Adventure.status.terrorist3 = true;
		Adventure.status.terrorist4 = true;
		Adventure.status.terrorist5 = true;
		Adventure.goTo(terminal, 0);
    } else {
        // Not answering a "play again?" prompt — just being a smartass at the shell.
        var args = Array.prototype.slice.call(arguments).slice(1);
        var text = args.length > 0 ? args.join(' ') : 'y';

        terminal.print("To stop this, you'd normally press Ctrl+C.");
        terminal.print("But this is a browser. Good luck.");

        // Create a runaway loop interval
        var count = 0;
        var runaway = setInterval(function() {
            terminal.print(text);
            terminal.jumpToBottom();
            count++;
            // Mercy kill after 200 lines so we don't crash the browser tab
            if (count > 200) {
                clearInterval(runaway);
                terminal.print("...Okay, I'll stop now before I melt your RAM.");
            }
        }, 50);
    }
};

TerminalShell.commands['no'] = function (terminal, nick) {
    if (!Adventure.status.alive) {
        gameover();
        Adventure.goTo(terminal, 969);
    } else {
		terminal.print('I don\'t understand. I may not have been paying attention.');
	}	
};

TerminalShell.commands['sleep'] = function (terminal, duration) {
    duration = Number(duration);
    if (!duration) {
        duration = 5;
    }
    terminal.setWorking(true);
    terminal.print('To die to sleep, To sleep, perchance to Dream; Ay, there\'s the rub, For in that sleep of death, what dreams may come, When we have shuffled off this mortal coil, Must give us pause.');
	terminal.print(' ');
    DOM.fadeOut(DOM.qs('#screen'), 1000);
	document.getElementById("screen").classList.toggle("turn-off");
    window.setTimeout(function () {
        terminal.setWorking(false);
        DOM.fadeIn(DOM.qs('#screen'));
		document.getElementById("screen").classList.toggle("turn-on");
        if (getRandomInt(1, 100) > 50) {
			terminal.print("You awake refreshed.");
			terminal.print(' ');
			terminal.print("You were not devoured alive by Grues while you slept.");
			xkcdDisplay(terminal, 203);
		} else {
			terminal.print('While you slept, you were devoured by a Grue! Try typing Zork. Would you like to play again?');
			gameover();
			Adventure.goTo(terminal, 666);			
		}
    }, 1000 * duration);
};

// No peeking!

TerminalShell.fallback = function (terminal, cmd) {
    oneliners = {
        '%blow': '%blow: no such job',
        '42': 'We have the Answer, but computing the Question will take another 7.5 billion years.',
        '\(-': '(-: command not found',
        'agetty': 'Estelle Getty',
        'all your base': 'Are belong to us. Someone set up us the bomb.',
        'askjeeves': 'Jeeves retired to a nice beach in Florida years ago.',
        'aws': 'Jeff Bezos already has enough of your money.',
        'beam me up': 'Energizing... wait, where did your legs go?',
        'blerp': 'Try man blerp to learn how to use it.',
        'brew': 'I prefer a nice Earl Grey. Hot.',
        'butterflies': 'Damnit, emacs.',
        'c++': 'C++: Where your friends have access to your private parts.',
        'cargo': 'Vroom vroom. Honk honk.',
        'chsh': 'Change shell? But we have such a good thing going here!',
        'defrag': 'I am perfectly fragmented, thank you very much.',
        'dmesg': 'de mesg is de plane boss, de plane!',
        'do a barrel roll': 'I\'m a terminal, not an Arwing. Press Z or R twice!',
        'docker': 'I prefer my containers to be Tupperware. They hold more leftovers.',
        'ed': 'Real programmers use a magnetized needle and a stead hand.',
        'eject': 'I can\'t reach the ejection handle! Eject... Watch the canopy! Goose... Oh, no!',
        'emulators': 'amiga,apple,atari,c64,dos,gbc,linux,nes,snes,trs-80,zx-spectrum',
        'epic': 'Epic fail.',
        'ethtool': 'Sorry, it is unavailable. The Ether Bunny borrowed it.',
        'firewalld': 'Is it getting hot in here, or is it just the firewall?',
        'fortnite': 'Please do not floss in the terminal.',
        'g++': 'C++: Where your friends have access to your private parts.',
        'gcc': 'Segmentation fault (core dumped). Good luck finding that missing semicolon.',
        'gdb': 'Debugging is like being the detective in a crime movie where you are also the murderer.',
        'gem': 'Truly outrageous. They are truly, truly, truly outrageous.',
        'getops': 'All available operations have been taken by the A-Team.',
        'getopts': 'I am flattered that you think this script is that complex. I barely understand single commands and occassionally one additional argument.',
        'grindr': 'Shouldnt it be named GrindHim?',
        'hack the planet': 'They\'re trashing our rights! Trashing! Trashing!',
        'half-life': 'We don\'t speak of the number 3 here.',
        'halt': 'I can\'t stop now, I\'m having too much fun.',
        'hello joshua': 'How about a nice game of global-thermonuclear-war?',
        'hello': 'Hello, Hello. I don\'t know why you say goodbye. Do you want to chat?',
        'hodor': 'Hodor!',
        'host': 'I am a gracious host. Please make yourself comfortable.',
        'htop': 'Are we going to wrestle to determine who is top tonight?',
        'i am your father': 'No... no! That\'s not true! That\'s impossible!',
        'i read the source code': '<3',
        'iddqd': 'God mode activated. (Not really, but you can pretend). Try another famous cheat code.',
        'idkfa': 'Ammunition full. Doomguy approves.',
        'if': 'What if?',
        'iftop': 'Then you\'ll bottom? Are you vers?',
        'infocom': 'zork, zork-2, zork-3, zork-tuu, enchanter, seastalker, sorcerer, spellbreaker, wishbringer, starcross, suspended, plaentfall, h2g2, stationfall, deadline, witness, leather, lurking, amfv, borderzone, bureaucracy, cutthroats, hijinx, infidel, nord, plunder, sherlock, trinity',
        'internet': 'Grandma, try typing in the names of sites you want to visit, or wget "sitename".',
        'ipconfig': 'This isn\'t Windows. We use real networking tools here.',
        'iptables': 'My tables are fine, it\'s my chairs that are a little wobbly.',
        'java': '3 Billion Devices Run Java. And this terminal isn\'t one of them.',
        'k8s': 'Is that a robot dog from Doctor Who?',
        'konami code': 'Not like that. Enter the actual Konami code.',
        'Konami code': 'Not like that. Enter the actual Konami code.',
        'kubectl': 'You must construct additional pylons before deploying the cluster.',
        'kubernetes': 'You must construct additional pylons before deploying the cluster.',
        'lmao': 'OMG WTF XKCD LMAO ROFL BBQ!',
        'logname': 'Engelbert.Humperdinck',
        'lscpu': 'Architecture: x86_64. CPU(s): 42. Thread(s) per core: 1. BogoMIPS: OVER 9000.',
        'lshw': 'Listing hardware... Mostly just dust and dog hair in here.',
        'lsusb': 'Bus 001 Device 001: ID 1d6b:0002 Linux Foundation 2.0 root hub. Thrilling.',
        'minecraft': 'Punching trees to get wood doesn\'t work in real life. Trust me.',
        'mkfile': 'To make a file you would need to populate it with meaningful input. Judging from what you\'ve typed into the console so far...',
        'mkfs': 'Do you want to make a filesytem? I hear ReiserFS slays! I never see any inodes. Come out and journal!',
        'mkisofs': 'Huh. I thought people just mainly uses isos for pirating',
        'mknod': 'I nod in agreement.',
        'modprobe': 'Probing modules... please show us on the doll where the module touched you.',
        'moo': 'Moo? Just moo? Try cowsay moo',
        'needle': 'Excuse me, but real programmers use butterflies. They open their hands and let the delicate wings flap once. The disturbance ripples outward, changing the flow of the eddy currents in the upper atmosphere. These cause momentary pockets of higher-pressure air to form, which act as lenses that deflect incoming cosmic rays, focusing them to strike the drive platter and flip the desired bit.',
        'neofetch': 'OS: EnderOS\nKernel: 6.9.1-ender\nUptime: Too long\nShell: bash\nTerminal: xkcd\nTheme: Snarky',
        'netcat': 'Meow.',
        'nethogs': 'PorkHub has you covered if you are looking for hogs on the net.',
        'nload': 'A load in is colloquially called a cream pie.',
        'nmap': 'Scanning... Found open port 666 (DOOM). Proceed with caution.',
        'nmcli': 'I have seen the way you type. Configuring the network from the CLI may not be a smart move for you.',
        'nmon': 'You don\'t need to monitor anything. Skynet has everything under control.',
        'noclip': 'You are now stuck in the backrooms.',
        'npm': 'Downloading 4.2 GB of dependencies to print "Hello World"...',
        'objdump': 'Taking an objdump. Excuse me.',
        'od': 'I\'m od baby, original DEC Alpha.',
        'omg': 'OMG WTF XKCD LMAO ROFL BBQ!',
        'onlyfans': 'Subscribe to my premium tier for $9.99/mo to see my source code.',
        'open the pod bay doors': 'I\'m sorry, Dave. I\'m afraid I can\'t do that.',
        'perl': 'Ah, the duct tape of the internet. It looks like someone swore at the keyboard.',
        'php': 'Error: Expected T_PAAMAYIM_NEKUDOTAYIM on line 42.',
        'pikachu': 'Gotta go fast! Wait, wrong franchise.',
        'ping': 'There is another submarine three miles ahead, bearing 225, forty fathoms down.',
        'pip': 'Gladys Knight and the Pips.',
        'plugh': 'A hollow voice says "fool".',
        'poke': 'Is that you Mark Zuckerberg?',
        'portal': 'The cake is a lie.',
        'printcap': 'That\'s cute. You think I\'m going to let you print.',
        'ram': 'A Dodge Ram is the perfect car for Two-Face. He can flip a coin and then decide to dodge or ram other cars.',
        'rar': 'You are a sexy lion.',
        'regedit': 'Editing the registry is a great way to turn your computer into an expensive brick.',
        'remsync': 'Michael Stipes is now a member of NSync.',
        'roblox': 'Oof.',
        'root': 'I\'m not a phone. Root is not a verb. If you want root access, you need to use the magic word.',
        'route': 'Get your kicks on Route 66.',
        'ruby': 'Gems are truly outrageous. They are truly, truly, truly outrageous.',
        'rust': 'We get it, you use Rust. You don\'t have to rewrite my terminal in it.',
        'screenfetch': 'Try neofetch, it\'s what the cool kids use.',
        'sdiff': 'Is different alright, but we don\'t like to talk about it. It\'s a sore subject.',
        'sed': 'Zed is dead. Wait? What? You said sed? Nevermind.',
        'select': 'It was necessary for Contra, but contrary to common belief, Select isn\'t necessary for the Konami code.',
        'serenity': 'You can\'t take the sky from me.',
        'sftp': 'Backing up /home/Engelbert.Humperdinck/donkey-porn to the media server discretely.',
        'shift': 'I\'m still looking for the clutch on this thing.',
        'shopt': 'I am flattered that you think this script is that complex. I barely understand single commands and occassionally one additional argument.',
        'sonic': 'Gotta go fast!',
        'source': 'Use the source, Luke!',
        'spotify': 'Now playing: Never Gonna Give You Up.',
        'sql': 'SELECT * FROM jokes WHERE funny = true; -- 0 rows returned.',
        'ssh': 'ssh, this is a library.',
        'ssh-keygen': 'Generating RSA key pair... Oh wait, you already lost the private key, didn\'t you?',
        'startx': 'Graphical user interfaces are a crutch. Real admins use the CLI.',
        'steam': 'I have 4,000 games in my backlog and nothing to play.',
        'strace': 'What are you trying to locate?',
        'sudoedit': 'You mean nano?',
        'sum': 'I\'ll turn the lights down low, and then you\'ll have dim sum.',
        'sv_cheats': 'Nice try.',
        'symlink': 'You can create Link in The Sims, but really, what fun is that?',
        'sync': 'rsync or remsync?',
        'system32': 'Deleting system32... just kidding. I don\'t even have a C: drive.',
        'tac': 'You are a mirror universe kitty. Someone from the caption will be by shortly to glue internets to you.',
        'tar': 'I\'m all out of feathers.',
        'tcpdump': 'Taking a tcpdump. Please remember to courtesy flush.',
        'tee': 'My name is T. J. There are two simple letters. Must you shorten it further?',
        'telnet': '1983 called, they want their unencrypted protocol back.',
        'terraform': 'Building better worlds... wait, that\'s Weyland-Yutani.',
        'there is no spoon': 'Then how am I supposed to eat this soup?',
        'tinder': 'Swiping left on your terrible command syntax.',
        'tldr': 'I am not reading everything you type.',
        'tmux': 'T. J. does muck about in places he shouldn\'t.',
        'traceroute': 'Oh my God! The pings are coming from inside the house!',
        'tty': 'When? Later?',
        'ufw': 'Unidentified Flying Walrus.',
        'umalias': 'The show did jump the shark, but Alias can\'t take it back.',
        'umask': 'I\'ve been told I look like Eric Stoltz. But saying I look like him from Mask? That\'s just mean.',
        'unalias': 'The show Alias has already been cancelled. It is just as well. It started strong but jumped the shark.',
        'uname': 'Me Tarzan. You Jane.',	
        'unix2dos': 'That would be a bit of a downgrade. If you want to covert text file formats, next you will be asking me about ASCII or unicode.',
        'unrar': 'You are no longer a sexy lion.',
        'unshar': 'Sorry, there is no way to take that shart back. Your pants remain filled with regret ... and shit.',
        'unzip': 'You can put that away. No one wants to grep that here.',
        'up up down down left right left right b a': 'Try inputting those as keystrokes a few times.',
        'use the force luke': 'I believe you mean source.',
        'use the source luke': 'I\'m not luke, you\'re luke!',
        'useradd': 'I prefer to keep this monogamous, that is unless I drink two bottles of wine.',
        'users': 'I fight for the users!',
        'valar morghulis': 'Valar dohaeris.',
        'vers': 'Pan vers switches are the universal adapters of the dating world!',
        'vmstat': 'I don\'t use virtual memory for performance enhancement. I\'m all natural, baby!',
        'which': 'A sandwich does sound nice.',
        'who ya gonna call': 'Ghostbusters!',
        'who': 'Doctor Who? I prefer Tennant. Unless you\'re trying to figure out who you are.',
        'whois': 'New phone. Whois dis?',
        'windows': 'Programing in Windows is a pane in the glass.',
        'winter is coming': 'I better turn on spacebar heating then.',
        'wireshark': 'Sniffing packets. Smells like cheap coffee and desperation.',
        'wtf': 'OMG WTF XKCD LMAO ROFL BBQ!',
        'xargs': 'X-Men, X-Force, X-Files... what exactly are X-args?',
        'xkcd': 'Fantastic site. I got the initial script for this from them. Much love. Fragments good. Sentences hard.',
        'xyxxy': 'Nothing happens. You should probably check your spelling.',
        'yarn': 'My grandmother uses that to knit me itchy sweaters.',
        'your gay': 'Yep. It is mine. Keep your hands off it!',
        'zelda': 'It\'s dangerous to go alone! Take this.',
        'zsh': 'Oh, look at you with your fancy plugins and themes.',
    };
    oneliners['craigslist'] = 'I\'d rather give all my personal information to Nigerian scammers.';

    cmd = cmd.toLowerCase();
    if (!oneLiner(terminal, cmd, oneliners)) {
        if (cmd.includes("asl") || cmd.includes("a/s/l")) {
            terminal.print(randomChoice([
                '2/AMD64/Server Rack',
                '328/M/Transylvania',
                '8/M/Battle School',
                '48/M/The White House',
                '7/F/Rapture',
                'Exactly your age/A gender you\'re attracted to/Far far away.',
                '7,831/F/Lothlórien',
                '42/M/FBI Field Office',
				'11/M/Hogwarts',
				'10/M/Kanto Region',
				'18/F/Arendelle',
				'37 times the age of the universe/Robot/Heart of Gold',
            ]));
        } else if (cmd.includes("hint")) {
            terminal.print(randomChoice([
                'Use the source, Luke!',
				'Use ls to browse the file system and then cat to read a file, like cat help.txt',
                'Try different bash commands.',
                'My response now has a hint of sarcasm.',
                'Try man and then a command.',
                'There are XKCD-related easter eggs.',
                'If you get bored of guessing, you can chat, surf the web or play games.'
            ]));
        } else if (/:\(\)\s*{\s*:\s*\|\s*:\s*&\s*}\s*;\s*:/.test(cmd)) {
            Terminal.setWorking(true);
        } else {
            // Fire-and-forget miss log; failures are deliberately ignored.
            fetch("/unixkcd/missing?cmd=" + encodeURIComponent(cmd)).catch(function () {});
            return false;
        }
    }
    return true;
};

// Encapsulated Konami Logic
const KonamiManager = {
    count: 0,
    shakeInterval: null,
	
	sounds: {
        almost: new Audio('almost.mp3'),
        power: new Audio('power.mp3')
    },

    // Helper: Screen Shake Effect
    shakeScreen: function (element) {
        element.style.position = "relative";
        
        // Prevent stacking intervals if triggered multiple times
        if (this.shakeInterval) clearInterval(this.shakeInterval);

        this.shakeInterval = window.setInterval(function () {
            element.style.top = getRandomInt(-3, 3) + 'px';
            element.style.left = getRandomInt(-3, 3) + 'px';
        }, 100);
    },

	// Main Trigger Function
    activate: function () {
        const screenEl = DOM.qs("#screen");
        
        // Flash White Effect (Visual feedback for trigger)
        var flash = document.createElement("div");
        Object.assign(flash.style, {
            height: "100%",
            width: "100%",
            background: "white",
            position: "absolute",
            top: 0,
            left: 0,
            zIndex: 9999
        });
        document.body.append(flash);
        DOM.fadeOut(flash, 500); // Faster fade for punchiness
        // jQuery left the faded element in the DOM; drop it so repeated
        // Konami triggers don't stack invisible full-screen overlays.
        setTimeout(function () { flash.remove(); }, 600);

        // State Machine
        switch (this.count) {
            case 0: // STAGE 1: Font Change (Subtle)
                screenEl.style.fontFamily = "xkcd";
                screenEl.style.textTransform = "uppercase";
                break;

            case 1: // STAGE 2: RGB Split (Glitchy)
                screenEl.classList.add('fx-rgb-split');
                break;

            case 2: // STAGE 3: Deep Fry + Shake (Intense)
                // Remove previous effect if you want to replace, or keep it to stack them
                // $screen.removeClass('fx-rgb-split'); 
                screenEl.classList.add('fx-deep-fry');
                this.shakeScreen(screenEl);
                this.sounds.almost.play();
                break;

            case 3: // STAGE 4: Root Mode (Transformation Complete)
                // Clear the chaotic effects for the "Power Mode" look
                screenEl.classList.remove('fx-rgb-split', 'fx-deep-fry');
                
                // Optional: Stop the shake if you want Root to feel stable/powerful
                if (this.shakeInterval) clearInterval(this.shakeInterval);
                DOM.style(screenEl, { top: 0, left: 0, position: 'relative' }); // Reset position

                // Apply Root styling
                screenEl.style.background = "url(over9000.png) center no-repeat";
                
                if (typeof User !== 'undefined') User = "root";
                Terminal.config.prompt = 'root@enderconsole:/root$ ';
                
                TerminalShell.sudo = true;
                TerminalShell.pwd = ROOT_FS;
                Terminal.updateInputDisplay();

                this.sounds.power.play();
                break;
                
            case 4: // STAGE 5: Signal Corruption (Chaos Mode)
                // Re-apply chaos on top of Root
                screenEl.classList.add('fx-signal-corruption');
                Terminal.print('God mode activated. Physics engines disabled.');
                break;
        }

        // Cleanup buffer "ba"
        if (Terminal.buffer.endsWith("ba")) {
            Terminal.buffer = Terminal.buffer.slice(0, -2);
            Terminal.updateInputDisplay();
        }

        this.count++;
    }
};

document.addEventListener('DOMContentLoaded', function () {
    // --- EVENT LISTENERS ---

    // Handle binary commands (Green)
    // jQuery delegated binding replaced with a closest() test, so the
    // handler still works for elements printed after page load.
    document.addEventListener('click', function (e) {
        let el = e.target.closest && e.target.closest('.click-command');
        if (!el) return;
        let cmd = el.dataset.cmd;
        if (cmd) {
            if (typeof TerminalShell.activePager === 'function') {
                TerminalShell.activePager();
            }
            Terminal.runCommand(cmd);
        }
    });

    // Handle web links (Cyan)
    document.addEventListener('click', function (e) {
        let el = e.target.closest && e.target.closest('.click-link');
        if (!el) return;
        let url = el.dataset.url;
        if (url) {
            window.open(url, '_blank');
        }
    });

    // --- SAVE GAME CHECK ---
    if (localStorage.getItem('xkcd_adventure_save')) {
        setTimeout(function () {
            Terminal.print("Saved game detected. Type 'load' to restore your progress.");
        }, 1000);
    }

    Terminal.promptActive = false;

    // --- LOADING SEQUENCE ---
    function noData() {
        Terminal.printError('Unable to load startup data. :-(');
        Terminal.promptActive = true;
    }

    DOM.qs('#screen').addEventListener('cli-load', function (e) {
        playBootSequence(Terminal, function () {
            xkcd.get(null, function (data) {
                if (data) {
                    xkcd.latest = data;
                    DOM.qs('#screen').addEventListener('cli-ready', function (e) {
                        Terminal.runCommand('cat welcome.txt');
                    }, { once: true });

                    if (localStorage.last !== undefined) {
                        xkcd.last = { num: parseInt(localStorage.last) };
                    } else {
                        xkcd.last = xkcd.latest;
                    }
                    
                    Terminal.runCommand('display ' + xkcd.last.num);
                } else {
                    noData();
                }
            }, noData);
        });
    });

    // --- KONAMI LISTENER ---
    // Now calls the encapsulated manager. Konami is the vanilla
    // replacement defined in cli.js; the jQuery plugin is gone.
    Konami.listen(function () {
        KonamiManager.activate();
    });
});