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
                        tbl = jQuery('<table border="0">');
                        tr = jQuery('<tr>').addClass('odd');
                        tbl.append(tr);
                        tr.append( jQuery('<th>').text("Command") )
                          .append( jQuery('<th>').text("Description") )
                        ;
                        for( key = 0; key < ar.length; ++key )
                        {
                            tr = jQuery('<tr>').addClass( (key%2) ? 'odd' : 'even' );
                            tbl.append(tr);
                            var a = jQuery('<a href="#">');
                            var obj = ar[key];
                            a.text(obj.name);
                            a.click( function click() {
                                term.runCommand( jQuery(this).text() );
                            } );
                            td = jQuery('<td>');
                            tr.append( td.append(a) );
                            td = jQuery('<td>');
                            tr.append(td);
                            if( 'shortHelp' in obj.func )
                            {
                                td.append(obj.func.shortHelp);
                            }
                        }
			term.print(tbl,'<br>');
		}, 
		clear: function(terminal) {
			terminal.clear();
			$('#screen').css('background', 'url(blank.gif) center no-repeat');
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
			$.each(this.filters, (index, filter) => {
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
			terminal.printError('Command "'+cmd+'" threw: '+e);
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
			$.each(this.tabSuggestions(), function(name) {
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
			$.each(files, function(index, name) {
				if (name.startsWith(lastPart)) {
					suggestions.push(name);
				}
			});
		}
	
		// 3. Handle Results
		if (suggestions.length > 1) {
			// Multiple matches: print them all
			terminal.print($('<p>').addClass('command').text(terminal.config.prompt + terminal.buffer));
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
                        this._indicators[key] = jQuery('#' + key + '-indicator');
                    }
                    return this._indicators[key];
                },
		
		set: function(key, state) {
			if (this.keys[key] === state) {
				return; // already in this state — nothing to touch
			}
			this.keys[key] = state;
			this._indicator(key).toggle(state);
		},
		
		toggle: function(key) {
			this.set(key, !this.keys[key]);
		},
		
		reset: function(key) {
			this.set(key, false);
		},
		
		resetAll: function(key) {
			$.each(this.keys, (name, value) => {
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
		jQuery(document)
			.keypress(ifActive((e) => {	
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
			.bind('keydown', 'return', ifActive(function(e) {
				if (term._searchActive) {
					term._acceptReverseSearch();
				} else {
					term.processInputBuffer();
				}
			}))
			.bind('keydown', 'esc', ifActive(function(e) {
				if (term._searchActive) {
					term._cancelReverseSearch();
				}
			}))
			.bind('keydown', 'backspace', ifActive(function(e) {
				e.preventDefault();
				if (term._searchActive) {
					term._searchQuery = term._searchQuery.slice(0, -1);
					term._searchMatchIndex = term.history.length - 1;
					term._reverseSearch();
				} else {
					term.deleteCharacter(e.shiftKey);
				}
			}))
			.bind('keydown', 'del', ifActive(function(e) { term.deleteCharacter(true); }))
			.bind('keydown', 'left', ifActive(function(e) { term.moveCursor(-1); }))
			.bind('keydown', 'right', ifActive(function(e) { term.moveCursor(1); }))
			.bind('keydown', 'up', ifActive(function(e) {
				e.preventDefault();
				if (e.shiftKey || term.sticky.keys.scroll) {
					term.scrollLine(-1);
				} else if (e.ctrlKey || term.sticky.keys.ctrl) {
					term.scrollPage(-1);
				} else {
					term.moveHistory(-1);
				}
			}))
			.bind('keydown', 'down', ifActive(function(e) {
				e.preventDefault();
				if (e.shiftKey || term.sticky.keys.scroll) {
					term.scrollLine(1);
				} else if (e.ctrlKey || term.sticky.keys.ctrl) {
					term.scrollPage(1);
				} else {
					term.moveHistory(1);
				}
			}))
			.bind('keydown', 'pageup', ifActive(function(e) { term.scrollPage(-1); }))
			.bind('keydown', 'pagedown', ifActive(function(e) { term.scrollPage(1); }))
			.bind('keydown', 'home', ifActive(function(e) {
				e.preventDefault();
				if (e.ctrlKey || term.sticky.keys.ctrl) {
					term.jumpToTop();
				} else {
					term.setPos(0);
				}
			}))
			.bind('keydown', 'end', ifActive(function(e) {
				e.preventDefault();
				if (e.ctrlKey || term.sticky.keys.ctrl) {
					term.jumpToBottom();
				} else {
					term.setPos(term.buffer.length);
				}
			}))
/*			.bind('keydown', 'tab', function(e) {
				e.preventDefault();
			})*/
            .bind('keydown', 'tab', ifActive(function(e) {
                e.preventDefault();
                term.tabComplete();
            }))
			.keyup(function(e) {
				var keyName = $.hotkeys.specialKeys[e.which];
				if (keyName in {'ctrl':true, 'alt':true, 'scroll':true}) {
					term.sticky.toggle(keyName);
				} else if (!(keyName in {'left':true, 'right':true, 'up':true, 'down':true})) {
					term.sticky.resetAll();
				}
			});

                var jqscr = jQuery(this.config.select.screen);
		jQuery(window).resize(function(e) { jqscr.scrollTop(jqscr.prop('scrollHeight')); });

		this.setCursorState(true);
		this.setWorking(false);
		this.setPrompt(this.config.prompt);
		// 1. Add the animation class
		jqscr.addClass('crt-turn-on');
		
		// 2. Wait 100ms for race condition
		setTimeout(function() {
			jqscr.triggerHandler('cli-load');
		}, 100);
		
		// 3. Listen for the end of the animation to clean up
		jqscr.one('animationend webkitAnimationEnd oAnimationEnd MSAnimationEnd', function() {
			jqscr.removeClass('crt-turn-on');
			// Force CSS to stay clean after animation
			jqscr.css({
				'opacity': '1',
				'transform': 'none',
				'filter': ''
			});
		});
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
            jQuery(this.config.select.prompt).empty().append(p);
            this._lastRenderedPrompt = p;
        },
	setCursorState: function(state, fromTimeout) {
		this.cursorBlinkState = state;
                var jqcurs = jQuery(this.config.select.cursor);
		if (this.config.cursor_style == 'block') {
			if (state) {
				jqcurs.css({color:this.config.bg_color, backgroundColor:this.config.fg_color});
			} else {
				jqcurs.css({color:this.config.fg_color, background:'none'});
			}
		} else {
			if (state) {
				jqcurs.css('textDecoration', 'underline');
			} else {
				jqcurs.css('textDecoration', 'none');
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

                var jqcurs = jQuery(this.config.select.cursor);
		jQuery(this.config.select.lCommand).text(left);
		jqcurs.text(underCursor);
		if (underCursor == ' ') {
			jqcurs.html('&nbsp;');
		}
		jQuery(this.config.select.rCommand).text(right);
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
		jQuery(this.config.select.display).html('');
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
                var jqscr = jQuery(this.config.select.screen);
		// Snap any animation already in flight to its end and drop anything
		// queued behind it, rather than stacking another animation on top.
		// Without this, a burst of print() calls (ASCII art, multi-line
		// output) queues one scrollTop animation per call.
		jqscr.stop(true, true);
		jqscr.animate({scrollTop: jqscr.prop('scrollHeight')}, this.config.scrollSpeed, 'linear');
	},

	jumpToTop: function() {
                var jqscr = jQuery(this.config.select.screen);
		jqscr.animate({scrollTop: 0}, this.config.scrollSpeed, 'linear');
	},
	
	scrollPage: function(num) {
                var jqscr = jQuery(this.config.select.screen);
		jqscr.animate({scrollTop: jqscr.scrollTop() + num * (jqscr.height() * .75)}, this.config.scrollSpeed, 'linear');
	},

	scrollLine: function(num) {
                var jqscr = jQuery(this.config.select.screen);
		jqscr.scrollTop(jqscr.scrollTop() + num * this.config.scrollStep);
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
                else if( ! (item instanceof jQuery) ) item = ''+item;
                if( item ) jout.append(item);
            }
            function pr(obj) {
                jQuery(self.config.select.display).append(obj);
                self.jumpToBottom();
            }
            var out = jQuery('<p>');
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
                else if( ! (item instanceof jQuery) ) item = ''+item;
                if( item ) jout.append(item);
            }
            function pr(obj) {
                jQuery(self.config.select.display).append(obj);
                self.jumpToBottom();
            }
            var out = jQuery('<p>').addClass('error');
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
                    var prompt = (this.config.prompt instanceof jQuery)
                        ? this.config.prompt.html(/*clone needed to avoid event-handling weirdness*/)
                        : ''+this.config.prompt;
                    this.print(jQuery('<p>').addClass('command').append(prompt).append(this.buffer));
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
		jQuery(this.config.select.inLine).toggle(this.promptActive);
	},

        /** When the terminal is 'working', it displays a "waiting..." animation
            defined in this.config.spinnerCharacters. When the terminal is
            not "working", the animation is disabled.
        */
	setWorking: function(working) {
		if (working && !this._spinnerTimeout) {
                    jQuery(this.config.select.display+' .command:last-child')
                        .add(jQuery(this.config.select.bottomLine))
                        .last()
                        .append(jQuery(this.config.select.spinner));
                    this._spinnerTimeout = window.setInterval(() => {
				if (!jQuery(this.config.select.spinner).is(':visible')) {
					jQuery(this.config.select.spinner).fadeIn();
				}
				this.spinnerIndex = (this.spinnerIndex + 1) % this.config.spinnerCharacters.length;
				jQuery(this.config.select.spinner).text(this.config.spinnerCharacters[this.spinnerIndex]);
			}, this.config.spinnerSpeed);
			this.setPromptActive(false);
			jQuery(this.config.select.screen).triggerHandler('cli-busy');
		} else if (!working && this._spinnerTimeout) {
			clearInterval(this._spinnerTimeout);
			this._spinnerTimeout = null;
			jQuery(this.config.select.spinner).fadeOut();
			this.setPromptActive(true);
			jQuery(this.config.select.screen).triggerHandler('cli-ready');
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
            jQuery.getScript( src, function() {
                                  self.debug("Loaded command set ["+name+"].");
                              });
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
jQuery(document).ready(function() {
    $('#welcome').show();
    document.onkeydown = function(e) {
        typeSound();
        var inTextField = /^(textarea|input)$/i.test(e.target.nodeName) || $(e.target).attr('contenteditable');
        if (!inTextField && $.hotkeys.specialKeys[e.keyCode] == 'backspace') {
            // Outside real inputs, only block the browser's back-navigation.
            return false;
        }
    };
    Terminal.init();
	
	// --- MONITOR CONTROLS ---

    // 1. POWER BUTTON
    var isPowerOn = true;
    $('.switch').click(function() {
        var $screen = $('#screen');
        var $led = $('.led');
        
			if (isPowerOn) {
            // --- TURN OFF ---
            if (typeof click === 'function') click();
            
            // 1. Kill the LED
            $led.addClass('off');
            
            // 2. Trigger Animation
            $screen.addClass('turn-off');
            
            // 3. Wait for animation to finish, then hard-hide
            // Using 'one' ensures this listener runs only once for this specific event
            $screen.one('animationend webkitAnimationEnd oAnimationEnd MSAnimationEnd', function() {
                $screen.css('opacity', 0);
            });
            
            isPowerOn = false;
        } else {
            // TURN ON
            // 1. Play Click Sound
            if (typeof click === 'function') click();
            
            // 2. Light the LED
            $led.removeClass('off');
            
            // 3. Reset Screen State
            $screen.removeClass('turn-off');
            $screen.css('opacity', 1);
            
            // 4. Trigger Turn-On Animation
            $screen.addClass('crt-turn-on');
            $screen.one('animationend webkitAnimationEnd oAnimationEnd MSAnimationEnd', function() {
                $screen.removeClass('crt-turn-on');
            });
            
            isPowerOn = true;
        }
    });

    // 2. BRIGHTNESS KNOB (3 States: Normal -> High -> Low)
    var brtState = 0; 
    var brtClasses = ['', 'brt-high', 'brt-low'];
    var brtAngles = [0, 45, -45]; // Center, Right, Left

    $('.knob[title="Brightness"]').click(function() {
        // Increment state
        brtState = (brtState + 1) % brtClasses.length;
        
        // Rotate Knob
        $(this).css('transform', 'rotate(' + brtAngles[brtState] + 'deg)');
        
        // Apply FX to Screen
        var $screen = $('#screen');
        $screen.removeClass(brtClasses.join(' ')); // Remove all brightness classes
        if (brtClasses[brtState]) {
            $screen.addClass(brtClasses[brtState]);
        }
        
        if (typeof click === 'function') click();
    });

    // 3. CONTRAST KNOB (3 States: Normal -> High -> Low)
    // We start at state 1 (45deg) because you liked that look in the screenshot
    var conState = 1; 
    var conClasses = ['', 'con-high', 'con-low'];
    var conAngles = [0, 45, -45];

    // Initialize the visual state to match your screenshot
    $('.knob[title="Contrast"]').css('transform', 'rotate(' + conAngles[conState] + 'deg)');

    $('.knob[title="Contrast"]').click(function() {
        conState = (conState + 1) % conClasses.length;
        
        $(this).css('transform', 'rotate(' + conAngles[conState] + 'deg)');
        
        var $screen = $('#screen');
        $screen.removeClass(conClasses.join(' '));
        if (conClasses[conState]) {
            $screen.addClass(conClasses[conState]);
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
            $('#phosphor-knob').css('transform', 'rotate(' + phosAngles[palette.id] + 'deg)');
        });
        $('#phosphor-knob').css('transform', 'rotate(' + phosAngles[Phosphor.current().id] + 'deg)');
    }

    $('#phosphor-knob').click(function() {
        if (!window.Phosphor) return;
        var palette = Phosphor.next();

        if (typeof Terminal !== 'undefined' && Terminal.print) {
            Terminal.print('Phosphor: ' + palette.label + ' \u2014 ' + palette.blurb);
        }

        if (typeof click === 'function') click();
    });

// --- MOBILE KEYBOARD SUPPORT ---
		
		var $clipboard = $('.clipboard');

		// Only steal focus into the hidden textarea on touch devices. Doing
		// this unconditionally breaks desktop: once focus sits inside a
		// textarea, jQuery.hotkeys silently ignores every keydown-bound
		// shortcut (backspace, left/right, home/end, tab...) because it
		// assumes a real text input should handle those keys itself.
		var isTouchDevice = ('ontouchstart' in window) || (navigator.maxTouchPoints > 0);

		if (isTouchDevice) {

		// 1. Force Focus on Tap
		// When the user taps the CRT screen, focus the hidden textarea to show the keyboard.
		jQuery(Terminal.config.select.screen).click(function(e) {
			// Only force focus if we are not clicking a clickable link/button
			if (!$(e.target).closest('.click-link, .click-command, .switch, .knob').length) {
				$clipboard.focus();
			}
		});

		// 2. Handle Virtual Keyboard Input
		// Mobile keyboards trigger 'input', not 'keypress'.
		$clipboard.on('input', function(e) {
			var val = $(this).val();
			
			// Detect Backspace (modern browsers)
			// 'deleteContentBackward' is the standard event for backspace on mobile
			if (e.originalEvent.inputType === 'deleteContentBackward') {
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
					}
				}
			}
			
			// Clear the trap so it's ready for the next character
			$(this).val('');
		});

		// 3. Fallback for "Go/Enter" keys on some Android keyboards
		$clipboard.on('keydown', function(e) {
			if (e.keyCode === 13) {
				e.preventDefault();
				Terminal.processInputBuffer();
				$(this).val('');
			}
		});

		} // isTouchDevice

    // Handle Paste Events for the Command Line
    $(document).bind('paste', function(e) {
        // 1. If we are in Nano (or any real textarea), let the browser handle it naturally.
        if ($(e.target).is('textarea, input')) {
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
