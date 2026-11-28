/*
 * Super Star Trek - JavaScript Port for Web CLI
 * Original Concept: Mike Mayfield (1971)
 * Ported/Adapted for this specific Terminal architecture
 *
 * Updates: Map alignment fixed via HTML encoding, Mirror Universe mode added,
 *          Wormholes, Romulans, Vulcans, and Docking mechanics added.
 *
 *          Each quadrant's sector map is generated once and then kept, so
 *          SRS shows the same positions every time and torpedoes fly in
 *          the direction you aim them. Enemies keep their own energy, so
 *          phaser damage accumulates. Docking requires being next to the
 *          starbase. Phase 6 keeps tactical commands in a dedicated foreground application.
 */

// Shared foreground lifecycle for the two BASIC-style games. No command-table mutation.
window.EnderApplications = (function () {
    var active = null;
    function leave(term) {
        if (!active) return false;
        var a = active; active = null;
        if (TerminalShell.process === a.route) TerminalShell.process = a.previous;
        term.setPrompt(a.prompt);
        return true;
    }
    function enter(term, name, prompt, input) {
        if (active) leave(term);
        var a = {name:name, previous:TerminalShell.process, prompt:term.config.prompt};
        a.route = function(t, command) {
            if (active !== a) return 1;
            try { return input(t, String(command).trim()); }
            catch (e) { leave(t); t.printError(name + ': ' + e.message); return 1; }
        };
        active = a; TerminalShell.process = a.route; term.setPrompt(prompt);
    }
    return {enter:enter, leave:leave, current:function(){return active && active.name;},
        interrupt:function(term){if(!leave(term))return false;term.printText('Application interrupted. Use resume to restore a saved game.');return true;}};
}());

var StarTrek = {
    state: null,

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

    // Numpad-style course vectors: [dx, dy] in sector cells.
    vectors: {
        8: [0, -1], 2: [0, 1], 4: [-1, 0], 6: [1, 0],
        7: [-1, -1], 9: [1, -1], 1: [-1, 1], 3: [1, 1]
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
            term.print("  NAV [1-9] [warp] : Navigate (numpad direction; warp below 1 moves within the quadrant)");
            term.print("  SRS              : Short Range Scan (Sector)");
            term.print("  LRS              : Long Range Scan (Quadrant)");
            term.print("  PHA [energy]     : Fire Phasers (split between every enemy in the quadrant)");
            term.print("  TOR [1-9]        : Fire Photon Torpedo in a numpad direction");
            term.print("  SHE [energy]     : Set shield energy (taken from, or returned to, ship energy)");
            term.print("  DOCK             : Restock at a Starbase you are next to");
            term.print("  COM              : Library Computer (Galactic Record)");
            term.print("  HAIL             : Request energy from an adjacent Vulcan vessel (once)");
            term.print("  WAIT             : Hold position and advance time");
            term.print("  SAVE / SUSPEND   : Save mission / save and exit");
            term.print("  QUIT             : Resign Commission");
            term.print(" ");
            term.print("      7 8 9");
            term.print("      4 &lt;E&gt; 6     Directions are relative to the ship, like a numpad.");
            term.print("      1 2 3");
            term.print(" ");
            term.print("LEGEND: &lt;E&gt; You  &gt;B&lt; Starbase  * Star  (@) Wormhole  (V) Vulcan");
            term.print("        +K+ Klingon/Fed Enemy  +R+ Romulan/Rebel Enemy");
        }
    },

    start: function(term) {
        term.print("Choose your universe:");
        term.print("  1. Prime Universe (USS Enterprise)");
        term.print("  2. Mirror Universe (ISS Enterprise)");
        term.print("Selection (1 or 2)?");

        term.printText("Type resume to load a saved mission.");
        EnderApplications.enter(term, 'trek-menu', '? ', function(t, cmd) {
            var c = cmd.toLowerCase();
            if (c === 'resume') { if (EnderGameSaves.load(t, 'trek', StarTrek)) { EnderApplications.leave(t); StarTrek.activate(t); StarTrek.cmdSRS(t); } }
            else if (c === '1' || c === 'prime' || c === '2' || c === 'mirror') {
                EnderApplications.leave(t); StarTrek.init(t, c === '2' || c === 'mirror' ? 'mirror' : 'prime');
            } else if (['quit','exit','q'].includes(c)) { EnderApplications.leave(t); t.printText('Launch sequence aborted.'); }
            else t.printText('Please select 1, 2, resume or quit.');
        });
    },

    activate: function(term) {
        EnderApplications.enter(term, 'trek', 'LCARS> ', function(t, command) {
            var a = command.trim().split(/\s+/), name = a.shift().toLowerCase();
            if (!name) return;
            if (name === 'save' || name === 'suspend') { if (EnderGameSaves.save(t,'trek',StarTrek) && name === 'suspend') StarTrek.endGame(t); return; }
            if (name === 'exit') name = 'quit';
            if (name === 'hail') {
                var q=StarTrek.currentQuadrant(), s=StarTrek.state, v=q.layout.find(function(o){return o.kind==='vulcan'&&Math.max(Math.abs(o.x-s.sector.x),Math.abs(o.y-s.sector.y))<=1;});
                if(!v){t.printText('No Vulcan vessel in short-range communications distance.');return;}
                s.energy=Math.min(StarTrek.config.energyStart,s.energy+300);s.stardate+=0.2;StarTrek.removeObject(q,v);
                t.printText('Vulcan vessel transfers 300 energy units (up to capacity). Live long and prosper.');
                if(!StarTrek.checkWinLoss(t))StarTrek.enemyTurn(t);return;
            }
            if (name === 'wait') { StarTrek.state.stardate += 0.2; if (!StarTrek.checkWinLoss(t)) StarTrek.enemyTurn(t); return; }
            if (!Object.prototype.hasOwnProperty.call(StarTrek.gameCommands,name)) { t.printText('Unknown tactical command. Type help.'); return 1; }
            return StarTrek.gameCommands[name].apply(StarTrek,[t].concat(a));
        });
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

                this.state.galaxy[x][y] = { k:k, b:b, s:s, r:r, v:v, w:w, scanned: false, layout: null };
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
        term.print("restocking torpedoes, and repairs (Use DOCK when next to one).");
        term.print("==================================================================");
        term.print("TYPE 'help' FOR COMMANDS. GOOD LUCK, CAPTAIN.");

        this.activate(term);
        this.enterQuadrant();
        this.cmdSRS(term);
    },

    endGame: function(term) {
        EnderApplications.leave(term);
        term.printText("Terminal access restored to standard Linux operations.");
    },

    checkWinLoss: function(term) {
        if (this.state.enemiesTotal <= 0) {
            term.print("**************************************************");
            term.print(" CONGRATULATIONS CAPTAIN! THE GALAXY IS SAFE.");
            term.print(" You have saved the " + (this.state.isMirror ? "Terran Empire" : "Federation") + "!");
            term.print("**************************************************");
            this.state.finished = true;
            this.endGame(term);
            return true;
        }
        if (this.state.stardate >= this.state.endStardate) {
            term.print("**************************************************");
            term.print(" TIME HAS RUN OUT. YOU HAVE FAILED.");
            term.print(" The region has been overrun by enemy forces.");
            term.print("**************************************************");
            this.state.finished = true;
            this.endGame(term);
            return true;
        }
        if (this.state.energy <= 0 && this.state.shields <= 0) {
            term.print("**************************************************");
            term.print(" CRITICAL FAILURE. SHIP DESTROYED.");
            term.print("**************************************************");
            this.state.finished = true;
            this.endGame(term);
            return true;
        }
        return false;
    },

    /* ---------- sector map ---------- */

    currentQuadrant: function() {
        return this.state.galaxy[this.state.quadrant.x][this.state.quadrant.y];
    },

    objectAt: function(layout, x, y) {
        for (var i = 0; i < layout.length; i++) {
            if (layout[i].x === x && layout[i].y === y) return layout[i];
        }
        return null;
    },

    // Builds the quadrant's sector map the first time you arrive and keeps
    // it, then makes sure the ship isn't parked on top of anything.
    enterQuadrant: function() {
        var q = this.currentQuadrant();
        var self = this;
        if (!q.layout) {
            q.layout = [];
            var taken = {};
            taken[this.state.sector.x + ',' + this.state.sector.y] = true;
            var free = [];
            for (var xx=0;xx<8;xx++) for(var yy=0;yy<8;yy++) if(!taken[xx+','+yy]) free.push([xx,yy]);
            var place = function(obj) { var pos=free.splice(Math.floor(Math.random()*free.length),1)[0];obj.x=pos[0];obj.y=pos[1];q.layout.push(obj); };
            for (var s = 0; s < q.s; s++) place({ kind: 'star' });
            if (q.b > 0) place({ kind: 'base' });
            for (var k = 0; k < q.k; k++) place({ kind: 'K', energy: this.config.klingonEnergy });
            for (var r = 0; r < q.r; r++) place({ kind: 'R', energy: this.config.romulanEnergy });
            for (var v = 0; v < q.v; v++) place({ kind: 'vulcan' });
            for (var w = 0; w < q.w; w++) place({ kind: 'wormhole' });
        }
        // Arriving on an occupied cell (a revisit, or a wormhole exit):
        // nudge the ship to the nearest free one.
        if (this.objectAt(q.layout, this.state.sector.x, this.state.sector.y)) {
            for (var y2 = 0; y2 < 8; y2++) {
                for (var x2 = 0; x2 < 8; x2++) {
                    if (!self.objectAt(q.layout, x2, y2)) {
                        this.state.sector.x = x2;
                        this.state.sector.y = y2;
                        return;
                    }
                }
            }
        }
    },

    // Keeps the per-quadrant counts (used by LRS/COM) in step with the map.
    syncCounts: function(q) {
        q.k = q.layout.filter(function (o) { return o.kind === 'K'; }).length;
        q.r = q.layout.filter(function (o) { return o.kind === 'R'; }).length;
        q.b = q.layout.filter(function (o) { return o.kind === 'base'; }).length;
        q.v = q.layout.filter(function(o){return o.kind==='vulcan';}).length;
        q.w = q.layout.filter(function(o){return o.kind==='wormhole';}).length;
    },

    removeObject: function(q, obj) {
        var i = q.layout.indexOf(obj);
        if (i !== -1) q.layout.splice(i, 1);
        this.syncCounts(q);
    },

    cmdSRS: function(term) {
        var q = this.currentQuadrant();
        q.scanned = true;

        // Map padding perfectly aligns the grid since &lt; and &gt;
        // are processed as HTML but rendered visually as single characters.
        var map = [];
        for(var i=0; i<8; i++) {
            map[i] = [" . "," . "," . "," . "," . "," . "," . "," . "];
        }

        var enemyIcon = this.state.isMirror ? "+F+" : "+K+";
        var altEnemyIcon = "+R+";
        var icons = { star: " * ", base: "&gt;B&lt;", K: enemyIcon, R: altEnemyIcon, vulcan: "(V)", wormhole: "(@)" };

        q.layout.forEach(function (o) { map[o.y][o.x] = icons[o.kind]; });
        // Place Enterprise (HTML Entity safe)
        map[this.state.sector.y][this.state.sector.x] = "&lt;E&gt;";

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

    // A starbase is usable only from one of the eight cells around it.
    adjacentBase: function() {
        var q = this.currentQuadrant();
        var sx = this.state.sector.x, sy = this.state.sector.y;
        for (var i = 0; i < q.layout.length; i++) {
            var o = q.layout[i];
            if (o.kind === 'base' && Math.abs(o.x - sx) <= 1 && Math.abs(o.y - sy) <= 1) return o;
        }
        return null;
    },

    cmdDock: function(term) {
        var q = this.currentQuadrant();
        if (q.b === 0) {
            term.print("Sensors detect no starbases in this quadrant.");
            return;
        }
        if (!this.adjacentBase()) {
            term.print("Starbase is out of docking range. Maneuver next to it first (NAV with warp below 1).");
            return;
        }
        term.print("Docking sequence initiated...");
        this.state.stardate += 0.2;
        if(this.checkWinLoss(term))return;
        this.state.energy = this.config.energyStart;
        this.state.shields = 0;
        this.state.torpedoes = this.config.torpedoStart;
        term.print("Energy and Torpedoes restored to maximum capacity.");
        term.print("Starbase shields now protect the Enterprise.");
        this.state.docked = true;
        this.state.condition = "DOCKED";
    },

    cmdNav: function(term, args) {
        if (!args || args.trim() === "") {
             term.print("Usage: NAV [direction 1-9] [warp factor 0.1-8.0]");
             return;
        }

        var argsArray = args.trim().split(/\s+/);
        var dir = /^[1-9]$/.test(argsArray[0]) ? Number(argsArray[0]) : NaN;
        var warp = argsArray.length === 2 && /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(argsArray[1]) ? Number(argsArray[1]) : NaN;

        if (isNaN(dir) || isNaN(warp)) {
            term.print("Usage: NAV [direction 1-9] [warp factor 0.1-8.0]");
            return;
        }

        if (warp > 8) { term.print("Engineer Scott: 'She won't take it captain!'"); return; }
        // Zero or negative warp used to *refund* energy (energy -= warp*20).
        if (warp < 0.1) { term.print("Warp factor must be between 0.1 and 8.0."); return; }

        var v = this.vectors[dir];
        if (dir === 5) { term.print("Holding position."); this.state.stardate += 0.2; if (!this.checkWinLoss(term)) this.enemyTurn(term); return; }
        if (!v) { term.print("Invalid direction. Use numpad keys (1-9)."); return; }

        if (this.state.energy < (warp * 20)) { term.print("Insufficient Energy."); return; }

        this.state.energy -= Math.floor(warp * 20);
        this.state.docked = false; // Undock on movement

        var q = this.currentQuadrant();

        // Wormhole hazard check
        if (q.w > 0 && Math.random() < 0.15) {
            term.print("WARNING! Caught in gravitational anomaly! Pulled into Wormhole!");
            this.state.quadrant.x = Math.floor(Math.random() * 8);
            this.state.quadrant.y = Math.floor(Math.random() * 8);
            this.state.sector.x = Math.floor(Math.random() * 8);
            this.state.sector.y = Math.floor(Math.random() * 8);
            this.state.stardate += 0.5;
            this.enterQuadrant();
            this.cmdSRS(term);
            if (!this.checkWinLoss(term)) this.enemyTurn(term);
            return;
        }

        if (warp < 1) {
            // Intra-quadrant move, one cell at a time; anything in the way
            // stops the ship in front of it.
            var steps = Math.max(1, Math.round(warp * 10));
            var moved = 0;
            var blocked = null;
            for (var i = 0; i < steps; i++) {
                var nx = this.state.sector.x + v[0];
                var ny = this.state.sector.y + v[1];
                if (nx < 0 || nx > 7 || ny < 0 || ny > 7) { blocked = 'edge'; break; }
                var obstacle = this.objectAt(q.layout, nx, ny);
                if (obstacle) { blocked = obstacle; break; }
                this.state.sector.x = nx;
                this.state.sector.y = ny;
                moved++;
            }
            if (blocked === 'edge') {
                term.print("Warp engines cut out at sector limit.");
            } else if (blocked) {
                var names = { star: 'a star', base: 'the starbase', K: 'an enemy vessel', R: 'an enemy vessel', vulcan: 'a Vulcan ship', wormhole: 'a wormhole' };
                term.print("Navigation halted after " + moved + " sector" + (moved === 1 ? "" : "s") + ": " + names[blocked.kind] + " is in the way.");
            } else {
                term.print("Maneuver complete.");
            }
            this.state.stardate += 0.1;
            this.cmdSRS(term);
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
            this.enterQuadrant();

            term.print("Entering Quadrant " + (this.state.quadrant.x+1) + "," + (this.state.quadrant.y+1));
            this.state.stardate += 1;
            this.cmdSRS(term);
        }

        if (!this.checkWinLoss(term)) {
            this.enemyTurn(term);
        }
    },

    cmdPhasers: function(term, args) {
        var amount = /^\d+$/.test(args) && Number.isSafeInteger(Number(args)) ? Number(args) : NaN;
        if (isNaN(amount)) { term.print("Usage: PHA [energy amount]"); return; }
        if (amount > this.state.energy) { term.print("Insufficient energy."); return; }
        if (amount <= 0) { term.printText("Phaser energy must be positive."); return; }

        this.state.energy -= amount;
        this.state.stardate += 0.1;

        var q = this.currentQuadrant();
        var targets = q.layout.filter(function (o) { return o.kind === 'K' || o.kind === 'R'; });

        if (targets.length > 0) {
            var damagePerEnemy = Math.floor(amount / targets.length);
            term.print("Phasers fired! " + damagePerEnemy + " units hit each enemy.");

            var kills = 0;
            var self = this;
            targets.forEach(function (t) {
                t.energy -= damagePerEnemy;
                var label = (t.kind === 'K' ? "Primary" : "Secondary") + " enemy vessel at sector " + (t.x + 1) + "," + (t.y + 1);
                if (t.energy <= 0) {
                    term.print(label + " destroyed.");
                    self.removeObject(q, t);
                    kills++;
                } else {
                    term.print(label + " damaged, " + Math.ceil(t.energy) + " units remaining.");
                }
            });

            if (kills > 0) this.state.enemiesTotal -= kills;
            this.state.condition = (q.k + q.r > 0) ? "RED" : (this.state.docked ? "DOCKED" : "GREEN");
        } else {
            term.print("Phasers fired into empty space.");
        }

        if (!this.checkWinLoss(term)) {
            this.enemyTurn(term);
        }
    },

    cmdTorpedo: function(term, args) {
        var dir = /^[1-9]$/.test(args) ? Number(args) : NaN;
        var v = this.vectors[dir];
        if (!v) { term.print("Usage: TOR [direction 1-9, not 5]"); return; }
        if (this.state.torpedoes <= 0) { term.print("No torpedoes remaining."); return; }
        this.state.torpedoes--;
        this.state.stardate += 0.1;

        var q = this.currentQuadrant();
        var x = this.state.sector.x, y = this.state.sector.y;
        var track = [];
        var hit = null;
        for (;;) {
            x += v[0];
            y += v[1];
            if (x < 0 || x > 7 || y < 0 || y > 7) break;
            track.push((x + 1) + "," + (y + 1));
            hit = this.objectAt(q.layout, x, y);
            if (hit) break;
        }
        if (track.length) term.print("Torpedo track: " + track.join("  "));

        if (!hit) {
            term.print("Torpedo missed. It detonates in the void.");
        } else if (hit.kind === 'K' || hit.kind === 'R') {
            term.print("Torpedo hit! Enemy vessel destroyed.");
            this.removeObject(q, hit);
            this.state.enemiesTotal--;
            if ((q.k + q.r) <= 0) this.state.condition = this.state.docked ? "DOCKED" : "GREEN";
        } else if (hit.kind === 'star') {
            term.print("Star at sector " + track[track.length - 1] + " absorbed the torpedo energy.");
        } else if (hit.kind === 'base') {
            term.print("*** STARBASE DESTROYED *** Command is not going to like this, Captain.");
            this.removeObject(q, hit);
            this.state.basesTotal--;
            this.state.docked = false;
        } else if (hit.kind === 'vulcan') {
            term.print("The torpedo strikes a Vulcan ship. They find this... illogical. They warp away.");
            this.removeObject(q, hit);
        } else if (hit.kind === 'wormhole') {
            term.print("The torpedo vanishes into the wormhole. Someone, somewhere, is about to have a bad day.");
        }

        if (!this.checkWinLoss(term)) {
            this.enemyTurn(term);
        }
    },

    cmdShields: function(term, args) {
        var amount = /^\d+$/.test(args) && Number.isSafeInteger(Number(args)) ? Number(args) : NaN;
        if (isNaN(amount)) { term.print("Usage: SHE [target energy]"); return; }
        if (amount < 0) { term.print("Shield energy cannot be negative."); return; }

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

        var q = this.currentQuadrant();
        var totalE = q.k + q.r;

        if (totalE > 0) {
            if (this.state.docked) {
                term.print("Enemy vessels open fire! Starbase shields absorb the attack.");
                return;
            }
            this.state.condition = "RED";
            term.print("RED ALERT! Enemy vessels firing!");

            // Romulans hit harder
            var damage = Math.round((q.k * (Math.random() * 80 + 40)) + (q.r * (Math.random() * 120 + 80)));

            if (this.state.shields >= damage) {
                this.state.shields -= damage;
                term.print("Shields absorbed " + Math.floor(damage) + " units of damage.");
            } else {
                var hullDamage = damage - this.state.shields;
                this.state.shields = 0;
                this.state.energy = Math.max(0,this.state.energy-hullDamage);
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
TerminalShell.commands['trek'] = TerminalShell.commands['startrek'] = function(term, arg) {
    if(term!==Terminal||TerminalShell._capturing){term.printError('trek: requires interactive terminal');return 1;}
    if(arg==='resume'){if(EnderGameSaves.load(term,'trek',StarTrek)){StarTrek.activate(term);StarTrek.cmdSRS(term);}else return 1;}
    else if(arg==='prime'||arg==='mirror') StarTrek.init(term,arg);
    else StarTrek.start(term);
};
