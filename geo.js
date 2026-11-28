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
	var locPromise = null, locExpires = 0;
	var TTL = 30 * 60 * 1000;
	function validLoc(loc) { return loc && typeof loc.lat === "number" && Number.isFinite(loc.lat) && Math.abs(loc.lat) <= 90 && typeof loc.lon === "number" && Number.isFinite(loc.lon) && Math.abs(loc.lon) <= 180; }

	/* ---------- tiny fetch helper with a timeout ---------- */

	function getJSON(url, ms) {
		var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
		var timer;
		var request = fetch(url, ctrl ? { signal: ctrl.signal } : {}).then(function (res) {
			if (!res.ok) throw new Error('HTTP ' + res.status + ' from ' + url);
			return res.json();
		});
		var timeout = new Promise(function (_, reject) {
			timer = setTimeout(function () { if (ctrl) ctrl.abort(); reject(new Error('Request timed out')); }, ms || 6000);
		});
		return Promise.race([request, timeout]).finally(function () { clearTimeout(timer); });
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
			if (!validLoc(loc)) throw new Error(p.name + ' returned no usable data');
			loc.source = p.name;
			return loc;
		}).catch(function () {
			return tryProviders(i + 1);
		});
	}

	function locate() {
		if (locPromise && (!locExpires || Date.now() < locExpires)) return locPromise;
		locPromise = null; locExpires = 0;

		try {
			var cached = sessionStorage.getItem(LOC_CACHE);
			if (cached) {
				var record = JSON.parse(cached);
				if (validLoc(record.loc) && record.expires > Date.now()) {
					locExpires = record.expires;
					locPromise = Promise.resolve(record.loc);
					return locPromise;
				}
			}
		} catch (e) { /* private browsing, storage disabled — fall through */ }

		locPromise = tryProviders(0).then(function (loc) {
			locExpires = Date.now() + TTL;
			try { sessionStorage.setItem(LOC_CACHE, JSON.stringify({loc: loc, expires: locExpires})); } catch (e) {}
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
