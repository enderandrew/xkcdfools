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
};