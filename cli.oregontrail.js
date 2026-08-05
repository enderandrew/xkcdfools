/*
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
};