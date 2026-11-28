/*
 * The Oregon Trail - JavaScript Port for Web CLI
 * Based on the 1978 BASIC code by Don Rawitsch
 * Adapted for this specific Terminal architecture
 */

var OregonTrail = {
    state: null,

    // Game Constants
    TOTAL_MILES: 2040,
    
    init: function(term) {
        this.activate(term);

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
            inputBuffer: null, // For multi-stage questions
            starving: false, hungryDays: 0, landmarkIndex: 0, riverDepth: null, atFort: false, pace: 'steady', finished: false
        };

        // 3. clear screen and Start
        term.clear();
        term.setPrompt('TRAIL> ');
        term.print("--------------------------------------------------");
        term.print("           T H E   O R E G O N   T R A I L        ");
        term.print("--------------------------------------------------");
        term.print("You are in Independence, Missouri.");
        term.print("It is 1848. You have $700 saved for the trip.");
        term.print("You need to buy supplies.");
        this.shopMenu(term);
    },

    activate: function(term) {
        EnderApplications.enter(term,'oregon','TRAIL> ',function(t,c){return OregonTrail.handleInput(t,c);});
    },
    quit: function(term) {
        EnderApplications.leave(term);
        term.printText("Game ended. Welcome back to Linux.");
    },
    landmarks: [
        [105,'Kansas River','river'], [145,'Council Grove','fort'], [250,'Big Blue River','river'],
        [350,'Fort Kearny','fort'], [560,'Chimney Rock','landmark'], [640,'Fort Laramie','fort'],
        [820,'Independence Rock','landmark'], [950,'South Pass','landmark'], [1050,'Green River','river'],
        [1160,'Fort Bridger','fort'], [1330,'Soda Springs','landmark'], [1420,'Fort Hall','fort'],
        [1600,'Snake River','river'], [1770,'Fort Boise','fort'], [1890,'Blue Mountains','landmark'],
        [1980,'The Dalles','fort']
    ],
    redraw: function(t) {
        var s=this.state;
        if(s.step==='SHOP'||s.step==='START'){var pending=s.inputBuffer;this.shopMenu(t);if(pending)t.printText('Enter quantity for '+pending+'.');}
        else if(s.step==='RIVER')this.riverMenu(t);
        else if(s.step==='HUNT')this.huntMenu(t);
        else if(s.step==='EAT')this.eatMenu(t);
        else this.startTurn(t);
    },

    // --- INPUT ROUTER ---
    handleInput: function(term, cmd) {
        cmd = cmd.trim().toLowerCase();
        
        if (cmd === 'save' || cmd === 'suspend') { if(EnderGameSaves.save(term,'oregon',this)&&cmd==='suspend')this.quit(term);return; }
        if (cmd === 'help') { term.printText('Choose a menu number. SAVE saves, SUSPEND saves and exits, QUIT exits.');return; }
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
            default: this.startTurn(term); break;
        }
    },

    // --- SHOPPING LOGIC ---
    shopMenu: function(term) {
        this.state.step = 'SHOP';
        term.print(" ");
        term.print("You have " + this.dollars(this.state.money));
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
            // A negative quantity used to *pay* you (cost < 0 passes the
            // "not enough money" check and money -= cost adds to it).
            if (!/^\d+$/.test(cmd)) { term.print("Please enter a whole number (0 or more)."); return; }
            var val = parseInt(cmd, 10);
            if(!Number.isSafeInteger(val)){term.printText("Quantity is too large.");return;}
            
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
            term.print("Bought. Remaining: " + this.dollars(this.state.money));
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
        else { term.print("Please choose 1-6."); }
    },

    // --- MAIN GAME LOOP ---
    startTurn: function(term) {
        this.state.step = 'MENU';
        
        // Check Win
        if (this.state.mileage >= this.TOTAL_MILES) {
            term.print("******************************************");
            term.print(" CONGRATULATIONS! YOU MADE IT TO OREGON!  ");
            term.print("******************************************");
            this.state.finished = true;
            this.quit(term);
            return;
        }
        
        // Check Loss
        if (this.state.food < 0) this.state.food = 0;
        if (this.state.oxen <= 0) { this.die(term, "You have no oxen left. You are stranded."); return; }
        // The original BASIC game ends the trip at winter, December 20th.
        if (this.state.year > 1848 || (this.state.month === 12 && this.state.day >= 20)) {
            this.die(term, "You were caught in the snows of the Blue Mountains.");
            return;
        }
        if (this.state.food <= 0) term.printText('YOU HAVE RUN OUT OF FOOD. Hunt, or you will starve.');
        var next=this.landmarks[this.state.landmarkIndex];
        if(next)term.printText('Next landmark: '+next[1]+' ('+(next[0]-this.state.mileage)+' miles)');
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
        term.printText("5. Rest 2 days");
        term.printText("6. Change pace (steady / grueling)");
        if(this.state.atFort)term.printText("7. Resupply at the fort");
        term.printText("SAVE / SUSPEND / QUIT");
        term.print("What is your choice?");
    },

    processMenu: function(term, cmd) {
        if (cmd === '1') { this.travel(term); }
        else if (cmd === '2') { 
            term.print("Oxen: " + this.state.oxen);
            term.print("Ammo: " + this.state.ammo + " bullets");
            term.print("Clothes: " + this.state.clothes);
            term.print("Parts: " + this.state.parts);
            term.print("Money: " + this.dollars(this.state.money));
            this.startTurn(term);
        }
        else if (cmd === '3') { this.huntMenu(term); }
        else if (cmd === '4') { this.eatMenu(term); }
        else if (cmd === '5') { if(this.advanceTime(term,2)){if(this.state.food>0)this.state.health='GOOD';this.startTurn(term);} }
        else if (cmd === '6') { this.state.pace=this.state.pace==='steady'?'grueling':'steady';term.printText('Pace: '+this.state.pace);this.startTurn(term); }
        else if (cmd === '7' && this.state.atFort) this.shopMenu(term);
        else { term.print("Invalid choice."); }
    },

    // --- TRAVEL LOGIC ---
    travel: function(term) {
        var s=this.state, next=this.landmarks[s.landmarkIndex];
        s.atFort=false;
        var daily=(10+Math.random()*4)*Math.min(1,0.75+s.oxen/24)*(s.pace==='grueling'?1.25:1);
        if(Math.random()<0.2){daily*=0.8;term.printText('Bad weather slows you down.');}
        var limit=next?next[0]:this.TOTAL_MILES;
        var move=Math.min(limit-s.mileage,Math.floor(daily*10));
        var days=Math.max(1,Math.ceil(move/daily));
        if(!this.advanceTime(term,days))return;
        s.mileage+=move;
        if(Math.random()<0.045){s.oxen--;term.printText('One of your oxen died.');}
        if(Math.random()<(s.pace==='grueling'?0.18:0.09)){
            if(s.parts>0){s.parts--;term.printText('A wagon axle broke. A spare part saved the day.');}
            else {term.printText('A wagon axle broke. Repairs cost three days.');if(!this.advanceTime(term,3))return;}
        }
        if(Math.random()<0.12){
            var diseases=['Dysentery','Cholera','Exhaustion','Typhoid'];var d=diseases[Math.floor(Math.random()*diseases.length)];
            term.printText('You have fallen ill with '+d+'.');
            if(s.health==='POOR'&&(s.eating==='POOR'||s.clothes<2)&&Math.random()<0.35){this.die(term,'You died of '+d);return;}
            s.health='POOR';
        }
        if(s.oxen<=0){this.die(term,'You have no oxen left.');return;}
        if(next&&s.mileage===next[0]){
            s.landmarkIndex++;term.printText('You have reached '+next[1]+'.');
            if(next[2]==='river'){s.riverDepth=Number((2+Math.random()*5).toFixed(1));this.riverMenu(term);return;}
            s.atFort=next[2]==='fort';
        }
        this.startTurn(term);
    },

    // Every action that consumes time uses the same daily food and health accounting.
    advanceTime: function(term, days) {
        var s=this.state, rate={POOR:5,MODERATE:8,WELL:12}[s.eating];
        for(var i=0;i<days;i++){
            this.advanceDays(1);
            if(s.food<rate){s.hungryDays++;s.health='POOR';}else{s.hungryDays=0;}
            s.food=Math.max(0,s.food-rate);s.starving=s.hungryDays>0;
            if(s.hungryDays>=7){this.die(term,'You ran out of food and starved.');return false;}
            if(s.year>1848||(s.month===12&&s.day>=20)){this.die(term,'You were caught in the snows of the Blue Mountains.');return false;}
        }
        if(s.eating==='WELL'&&s.food>0&&s.hungryDays===0)s.health='GOOD';
        return true;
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
                this.state.ammo = Math.max(0, this.state.ammo - (10 + Math.floor(Math.random()*20)));
                var yield = Math.floor(Math.random() * 300);
                term.print("You killed " + yield + " lbs of bison.");
                this.state.food += yield;
            }
        }
        // Advance 2 days for hunting
        if(this.advanceTime(term,2))this.startTurn(term);
    },

    // --- RIVER LOGIC ---
    riverMenu: function(term) {
        this.state.step = 'RIVER';
        if(this.state.riverDepth===null)this.state.riverDepth=Number((Math.random()*5+2).toFixed(1));
        var depth = this.state.riverDepth.toFixed(1);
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
            if (Math.random() < Math.min(0.55,0.08+this.state.riverDepth*0.045)) {
                this.riverDisaster(term);
                return;
            } else {
                term.print("You floated across successfully.");
            }
        }
        else if (cmd === '1') {
             if (Math.random() < Math.min(0.95,0.05+Math.max(0,this.state.riverDepth-2)*0.15)) {
                 this.riverDisaster(term);
                 return;
             } else {
                 term.print("You splattered through the mud to the other side.");
             }
        } else {
            term.print("Choose 1, 2 or 3.");
            return;
        }
        this.state.riverDepth=null;
        if(this.advanceTime(term,1))this.startTurn(term);
    },

    riverDisaster: function(term) {
        term.print("DISASTER! The wagon tipped over!");
        this.state.food = Math.floor(this.state.food / 2);
        this.state.ammo = Math.floor(this.state.ammo / 2);
        this.state.money = Math.floor(this.state.money / 2);
        term.print("You lost half your supplies.");
        this.state.riverDepth=null;
        if(this.advanceTime(term,3))this.startTurn(term);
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
        else if (cmd === '2') this.state.eating = 'MODERATE';
        else if (cmd === '3') this.state.eating = 'WELL';
        else { term.print("Choose 1, 2 or 3."); return; }
        this.startTurn(term);
    },

    // --- HELPERS ---
    advanceDays: function(n) {
        var lengths = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
        this.state.day += n;
        while (this.state.day > lengths[(this.state.month - 1) % 12]) {
            this.state.day -= lengths[(this.state.month - 1) % 12];
            this.state.month++;
            if (this.state.month > 12) { this.state.month = 1; this.state.year++; }
        }
    },

    dollars: function(n) {
        return "$" + (Math.round(n * 100) / 100).toFixed(2);
    },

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
        this.state.finished=true;
        this.quit(term);
    }
};

// --- LAUNCHER: ask text or graphics before starting anything ---
function launchOregonTrail(term) {
    term.printText('THE OREGON TRAIL');
    term.printText('Play in (t)ext, (g)raphics in a new tab, or (r)esume?');
    EnderApplications.enter(term,'oregon-menu','[t/g/r/q]> ',function(t,cmd){
        var c=cmd.toLowerCase();
        if(['t','text','1'].includes(c)){EnderApplications.leave(t);OregonTrail.init(t);}
        else if(['r','resume'].includes(c)){if(EnderGameSaves.load(t,'oregon',OregonTrail)){EnderApplications.leave(t);OregonTrail.activate(t);OregonTrail.redraw(t);}}
        else if(['g','graphics','2'].includes(c)){EnderApplications.leave(t);t.printText('Opening the graphical Oregon Trail in a new tab...');window.open('https://enderandrew.com/oregon-trail','_blank','noopener');}
        else if(['q','quit','exit'].includes(c)){EnderApplications.leave(t);t.printText('Maybe next time, pioneer.');}
        else t.printText('Please type t, g, r, or q.');
    });
}

// Register command
TerminalShell.commands['oregon'] =
TerminalShell.commands['oregontrail'] =
TerminalShell.commands['oregon-trail'] = function(term,arg) {
    if(term!==Terminal||TerminalShell._capturing){term.printError('oregon: requires interactive terminal');return 1;}
    if(arg==='resume'){if(EnderGameSaves.load(term,'oregon',OregonTrail)){OregonTrail.activate(term);OregonTrail.redraw(term);}else return 1;}
    else if(arg==='text') OregonTrail.init(term);
    else launchOregonTrail(term);
};