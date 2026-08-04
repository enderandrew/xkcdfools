/*
 * Super Star Trek - JavaScript Port for Web CLI
 * Original Concept: Mike Mayfield (1971)
 * Ported/Adapted for this specific Terminal architecture
 */

var StarTrek = {
    state: null,
    
    // Configuration
    config: {
        galaxySize: 8,
        sectorSize: 8,
        energyStart: 3000,
        torpedoStart: 10,
        shieldStart: 0,
        klingonEnergy: 200
    },

    // Wrappers to handle command-line arguments correctly
    gameCommands: {
        'nav': function(term) { 
            // Join all extra arguments back into a string (e.g., "1 5")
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
        'com': function(term) { StarTrek.cmdComputer(term); },
        'quit': function(term) { StarTrek.endGame(term); },
        'help': function(term) { 
            term.print("TACTICAL COMPUTER COMMANDS:");
            term.print("  NAV [1-9] [warp] : Navigate (1-9 is direction, 5 is hold)");
            term.print("  SRS              : Short Range Scan (Sector)");
            term.print("  LRS              : Long Range Scan (Quadrant)");
            term.print("  PHA [energy]     : Fire Phasers");
            term.print("  TOR [1-9]        : Fire Photon Torpedo");
            term.print("  SHE [energy]     : Set Shield Energy");
            term.print("  COM              : Library Computer (Galactic Record)");
            term.print("  QUIT             : Resign Commission");
        }
    },

    init: function(term) {
        term.print("Initializing USS Enterprise...");
        
        this.state = {
            energy: this.config.energyStart,
            torpedoes: this.config.torpedoStart,
            shields: this.config.shieldStart,
            docked: false,
            destroyed: false,
            condition: "GREEN",
            quadrant: { x: Math.floor(Math.random() * 8), y: Math.floor(Math.random() * 8) },
            sector: { x: Math.floor(Math.random() * 8), y: Math.floor(Math.random() * 8) },
            galaxy: [], // 8x8 grid of {klingons, bases, stars}
            klingonsTotal: 0,
            stardate: 3000 + Math.floor(Math.random() * 1000)
        };

        // Generate Galaxy
        for(var x=0; x<8; x++) {
            this.state.galaxy[x] = [];
            for(var y=0; y<8; y++) {
                var k = 0; var b = 0; var s = 0;
                if (Math.random() < 0.05) { k = Math.floor(Math.random()*3) + 1; } // Klingons
                if (Math.random() < 0.02) { b = 1; } // Starbase
                s = Math.floor(Math.random() * 8) + 1; // Stars
                
                this.state.galaxy[x][y] = { k:k, b:b, s:s, scanned: false };
                this.state.klingonsTotal += k;
            }
        }

        // Inject Commands
        for (var cmd in this.gameCommands) {
            TerminalShell.commands[cmd] = this.gameCommands[cmd];
        }

        term.print("STARDATE " + this.state.stardate);
        term.print("MISSION: DESTROY " + this.state.klingonsTotal + " KLINGON BATTLE CRUISERS.");
        term.print("TYPE 'help' FOR COMMANDS.");
        this.cmdSRS(term);
    },

    endGame: function(term) {
        term.print("Mission ended.");
        // Remove Commands
        for (var cmd in this.gameCommands) {
            delete TerminalShell.commands[cmd];
        }
    },

    // --- GAME ACTIONS ---

    cmdSRS: function(term) {
        var q = this.state.galaxy[this.state.quadrant.x][this.state.quadrant.y];
        q.scanned = true;
        
        // BUG FIX: Ensure map is exactly 8x8
        var map = [];
        for(var i=0; i<8; i++) {
            map[i] = [".",".",".",".",".",".",".","."];
        }

        // Place Enterprise
        map[this.state.sector.y][this.state.sector.x] = "<E>";

        // Place Stars
        for(var i=0; i<q.s; i++) this.placeRandom(map, "*");
        
        // Place Bases
        if(q.b > 0) this.placeRandom(map, ">B<");

        // Place Klingons
        for(var i=0; i<q.k; i++) this.placeRandom(map, "+K+");

        // Print Display
        term.print("---------------------------------");
        for(var y=0; y<8; y++) {
            var line = "";
            for(var x=0; x<8; x++) {
                line += map[y][x] + " ";
            }
            // Add Stats to the right side
            var stat = "";
            if (y===0) stat = "STARDATE: " + this.state.stardate;
            if (y===1) stat = "CONDITION: " + this.state.condition;
            if (y===2) stat = "QUADRANT: " + (this.state.quadrant.x+1) + "," + (this.state.quadrant.y+1);
            if (y===3) stat = "SECTOR: " + (this.state.sector.x+1) + "," + (this.state.sector.y+1);
            if (y===4) stat = "ENERGY: " + Math.floor(this.state.energy);
            if (y===5) stat = "SHIELDS: " + Math.floor(this.state.shields);
            if (y===6) stat = "PHOTON TORPEDOES: " + this.state.torpedoes;
            if (y===7) stat = "KLINGONS REMAINING: " + this.state.klingonsTotal;
            
            term.print(line + "   " + stat);
        }
        term.print("---------------------------------");
    },

    // BUG FIX: Added missing Computer command
    cmdComputer: function(term) {
        term.print("COMPUTER RECORD OF GALAXY (Long Range Sensors):");
        term.print("Format: [Klingons][Bases][Stars]");
        term.print("---------------------------------");
        for(var y=0; y<8; y++) {
            var line = "";
            for(var x=0; x<8; x++) {
                // Check bounds just in case, though 8x8 is fixed
                if (this.state.galaxy[x] && this.state.galaxy[x][y]) {
                    var q = this.state.galaxy[x][y];
                    if (q.scanned) {
                        line += " " + q.k + "" + q.b + "" + q.s + " ";
                    } else {
                        line += " . . ";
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
            if (map[ry][rx] === ".") {
                map[ry][rx] = char;
                placed = true;
            }
            attempts++;
        }
    },

    cmdNav: function(term, args) {
        // BUG FIX: Handle empty arguments gracefully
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

        // Direction Map (Numpad style: 8 is up, 2 is down, 4 left, 6 right)
        var vectors = {
            8: [0, -1], 2: [0, 1], 4: [-1, 0], 6: [1, 0],
            7: [-1, -1], 9: [1, -1], 1: [-1, 1], 3: [1, 1],
            5: [0, 0]
        };

        var v = vectors[dir];
        if (!v) { term.print("Invalid direction. Use numpad keys (1-9)."); return; }

        this.state.energy -= Math.floor(warp * 20);
        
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
        
        this.klingonTurn(term);
    },

    cmdPhasers: function(term, args) {
        var amount = parseInt(args);
        if (isNaN(amount)) { term.print("Usage: PHA [energy amount]"); return; }
        if (amount > this.state.energy) { term.print("Insufficient energy."); return; }
        
        this.state.energy -= amount;
        
        var q = this.state.galaxy[this.state.quadrant.x][this.state.quadrant.y];
        if (q.k > 0) {
            var damage = Math.floor(amount / q.k); 
            term.print("Phasers fired! " + damage + " units hit each Klingon.");
            
            if (damage > 200) {
                term.print(q.k + " Klingon(s) destroyed.");
                this.state.klingonsTotal -= q.k;
                q.k = 0;
                this.state.condition = "GREEN";
            } else {
                term.print("Sensors show Klingons damaged but operational.");
                this.state.condition = "RED";
            }
        } else {
            term.print("Phasers fired into empty space.");
        }
        
        this.klingonTurn(term);
    },

    cmdTorpedo: function(term, args) {
        if (this.state.torpedoes <= 0) { term.print("No torpedoes remaining."); return; }
        this.state.torpedoes--;
        
        var q = this.state.galaxy[this.state.quadrant.x][this.state.quadrant.y];
        if (q.k > 0) {
            if (Math.random() > 0.4) {
                term.print("Torpedo hit! Klingon destroyed.");
                q.k--;
                this.state.klingonsTotal--;
                if(q.k <= 0) this.state.condition = "GREEN";
            } else {
                term.print("Torpedo missed.");
            }
        } else {
            term.print("Torpedo missed.");
        }
        
        this.klingonTurn(term);
    },

    cmdShields: function(term, args) {
        var amount = parseInt(args);
        if (isNaN(amount)) { term.print("Usage: SHE [energy]"); return; }
        
        var diff = amount - this.state.shields;
        
        if (this.state.energy < diff) {
            term.print("Insufficient energy reserves.");
            return;
        }
        
        this.state.energy -= diff;
        this.state.shields = amount;
        term.print("Shields set to " + amount);
    },

    cmdLRS: function(term) {
        term.print("LONG RANGE SENSOR SCAN");
        term.print("Format: [Klingons][Bases][Stars]");
        term.print("---------------------------------");
        // Print 3x3 grid around current quadrant
        for (var y = this.state.quadrant.y - 1; y <= this.state.quadrant.y + 1; y++) {
            var line = "";
            for (var x = this.state.quadrant.x - 1; x <= this.state.quadrant.x + 1; x++) {
                if (x >= 0 && x < 8 && y >= 0 && y < 8) {
                    var q = this.state.galaxy[x][y];
                    q.scanned = true; // Mark as known for Computer
                    line += " " + q.k + "" + q.b + "" + q.s + " ";
                } else {
                    line += " *** ";
                }
            }
            term.print(line);
        }
        term.print("---------------------------------");
    },

    klingonTurn: function(term) {
        if (this.state.klingonsTotal <= 0) {
            term.print("CONGRATULATIONS CAPTAIN! THE GALAXY IS SAFE.");
            this.endGame(term);
            return;
        }

        var q = this.state.galaxy[this.state.quadrant.x][this.state.quadrant.y];
        if (q.k > 0) {
            this.state.condition = "RED";
            term.print("RED ALERT! Klingons firing!");
            var damage = q.k * (Math.random() * 100 + 50);
            
            if (this.state.shields >= damage) {
                this.state.shields -= damage;
                term.print("Shields absorbed " + Math.floor(damage) + " units.");
            } else {
                var hullDamage = damage - this.state.shields;
                this.state.shields = 0;
                this.state.energy -= hullDamage;
                term.print("Shields failed! " + Math.floor(hullDamage) + " damage to hull.");
                
                if (this.state.energy <= 0) {
                    term.print("CRITICAL FAILURE. SHIP DESTROYED.");
                    this.endGame(term);
                }
            }
        } else {
            this.state.condition = "GREEN";
        }
    }
};

// Register the start command
TerminalShell.commands['trek'] = function(term) {
    StarTrek.init(term);
};