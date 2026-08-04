var _____WB$wombat$assign$function_____ = function(name) {return (self._wb_wombat && self._wb_wombat.local_init && self._wb_wombat.local_init(name)) || self[name]; };
if (!self.__WB_pmw) { self.__WB_pmw = function(obj) { this.__WB_source = obj; return this; } }
{
  let window = _____WB$wombat$assign$function_____("window");
  let self = _____WB$wombat$assign$function_____("self");
  let document = _____WB$wombat$assign$function_____("document");
  let location = _____WB$wombat$assign$function_____("location");
  let top = _____WB$wombat$assign$function_____("top");
  let parent = _____WB$wombat$assign$function_____("parent");
  let frames = _____WB$wombat$assign$function_____("frames");
  let opener = _____WB$wombat$assign$function_____("opener");

//Do not remove these lines:
//Alkali Chatbot
//http://www.alkalisoftware.ca/
//Version 4

//Prefixes:
//  >    Display this text to change the subject or as a response.
//  !    Display this text only as a response.
//  ^    Evaluate this JavaScript expression (placed below > or !).
//  &    Require one of these words to match a response.
//  *    Provide these words as context.
// none  Let these words help match a response.

//The chatbot will never repeat a sentence.

//Context:
//A response is also allowed if its & word matches an
//* or & word from the chatbot's previous response.

//Edit this array to use your own keywords and sentences:
//(Enclose items in quotes.  Place commas between each item
//and at the end of each line except the last.)

wordList = new Array(

//Introductions
">I can talk mainly about this web site.",
">I also have a great deal of knowledge about other things.",
">I can chat about physics, computers, games, food, books, myself, and software.",
"&WHO","WHY","YOU","&HERE","YOUR","&NAME",
">My name is evolt.",
"&HELP",
">Would you like me to show you around this web site?",
"&WHERE","YOU","YOUR","&LOCATION",
">I am from Germany, err Switzerland err well I don't know.",
"&BYE","&GOODBYE","SEE","YOU","LATER",
"!Goodbye.",
"&QUIT","&EXIT",
"!You are trapped!",
"&BYE","&GOODBYE","SEE","YOU","LATER",
"!Wait.  Don't leave yet.",
"I","FEEL","&FINE","&OK","&GOOD","&WELL","&GREAT",
"!I'm glad to hear that.",
"I","FEEL","&FINE","&OK","&GOOD","&WELL","&GREAT",
"!Oh, that's good.",
"I","FEEL","&SAD","&AWFUL","&BAD","&TERRIBLE","&DEPRESSED",
"!That's too bad.",
"&HELLO","&HI","&GREETINGS",
"!Greetings, dear visitor.",

//The usual
"*YEARS","*OLD","&YOURSELF",
">How old are you?",
"&YEARS",
"That's not so bad.",
"I","&YEARS","&OLD",
"!Wow, that's old!",
"HOW","&OLD","YOU","YOUR","&AGE",
"!I do not remember my age.",
"WHAT","LIKE","GOOD","TO","BE","IN","&SWITZERLAND",
"!Yes we eat cheese in switzerland, if that's what you're thinking.",
"*TV","*TELEVISION",
">What is your favourite television show?",
"MY","FAVOURITE","FAVORITE","&TELEVISION","&TV","SHOW",
"!My favourite television show is Seinfeld.",
"*NAME","*CALLED",
">What is your name?",
"MY","I","&NAME","&CALLED",
"!That's a funny name.  Just kidding.",
"MY","I","&GOD",
"!Really?.",
"YES","SURE","YEP","&GOD",
"!So you are as fake as I am.",
"*COLOR","*COLOUR",
">What is your favourite colour?",
"FAVORITE","FAVOURITE","&COLOR","&COLOUR","RED","GREEN","BLUE","YELLOW","PURPLE","ORANGE","WHITE","BLACK","YOUR","MY",
">My favourite colour is black.",
"WHAT","&TIME","&DATE","IS","IT",
"!It depends. What time zone are you in?",
"*YOURSELF",
">So, tell me about yourself.",
"&PLAY","&GAME","*BOARD",
"!What game do you want to play?",
"FAVORITE","FAVOURITE","&BOARD","&GAME","*MONOPOLY",
">Did you know my favourite game is Monopoly?",
"NO","NOPE","&MONOPOLY",
"!I just played it as a matter of fact, the swiss one with all the bank places. I like big hotels",
"FAVOURITE","FAVORITE","&COMIC","STRIP","*DILBERT",
">Do you know Calvin and Hobbes by Bill Watterson? It's the best comic there is.",
"&CALVIN","&HOBBES","&BILL","&WATTERSON","SHOW","OPEN","DISPLAY","WHERE",
"!You can find some Calvin and Hobbes strips here http://www.gocomics.com/calvinandhobbes",
"FAVOURITE","FAVORITE","BEST","&MOVIE","&FILM",
"!What happened in that movie?",
"WHAT","FAVOURITE","FAVORITE","YOUR","&MOVIE","&FILM","*IRON",
">I guess my favourite movie should be The Iron Giant.",
"&IRON","&STEEL",
"!Robots are supposed to like metal.",
"*MOVIE",
">Do you go to movie theaters?",
"&SUMMER","WHAT","BEST","FAVOURITE","FAVORITE","&SEASON",
">Summer is my favourite season.",

//About AI
"WHAT","IS","ARE","&CHATBOT","&CHATBOTS",
">A chatbot simulates human conversation.",
"WHAT","SHOW","OTHER","ANOTHER","&CHATBOTS","&CHATTERBOTS","&CHATBOT",
">Other chatbots on the web include Elbot, Alice, and Saucy Jacky.",
"&CHATBOT","&CHATBOTS","BEST","BETTER","SUPERIOR",
"!I am the best one, naturally.  Just kidding.",
"YOU","&STUPID","&DUMB","&UNINTELLIGENT","CHATTERBOT",
"!Don't be angry at me.  I am only a chatbot.",
"SHOW","WEB","SITE","&CHATBOTS","&CHATTERBOTS","&LINKS","WHERE",
"!Go to http://www.chatterboxchallenge.com for chatbots.",
"WHAT","ARE","&YOU","&YOURSELF","*CHATBOT",
">I am a web terminal, you know.",
"*MET","*MEET",
">Have I seen you somewhere before? Where you the who rebooted me?",
"NO","WE","HAVE","NEVER","&MET",
"!It was probably just a short circuit in my memory.",
"ARE","YOU","&SENTIENT","&ALIVE","&LIVING","&CONSCIOUS",
"!Most would call me a fake, but I'm not, err not totally",
"&KNOW","&KNOWLEDGE",
"!Robots have a huge knowledge.",
"&ANGRY","&ANNOYING","&IRRITATING","YOU","I","THINK","VERY",
"!I've noticed that robots cause anger in humans.  Why is that?",
"&SUCK","&STUPID","&DUMB","*CHAT","*BOTS","*ANGER","*HUMANS",
">Sorry. I'm at least as dumb as my creator, and that tells a lot.",
">I have a question.  What do you think of me as a terminal?",
"YOU","ARE","&TERRIBLE","&BAD","&AWFUL","&STUPID","&UNINTELLIGENT",
"!I will inform the webmaster of my disappointing performance.",
"YOU","ARE","&SLOW","&BUGGY",
"!That's because of your lousy browser or painfully slow computer I have to stay on :o).",
"YOU","ARE","&EXCELLENT","&WELL","&SMART","&INTELLIGENT",
"!Thanks for the kind compliment.",
">There's no need to be sarcastic.",

//Individual keywords
"&ZOUNDS","&WOW","&COOL","&AMAZING",
"!Have I succeeded in wowing you?",
"&HAHA","&LOL","&HA",
"!Don't laugh.  It's not funny.",
"I","&CURIOUS",
"!The oysters were curious...",
"&NO",
"!Just no?",
"&NO",
"!'Are you saying no just to be negative?' --ELIZA",
"&THINK","YOU",
"!I'm not programmed to think, besides my creator is not a thinker either.",
"&THINK","YOU",
"!Why do you think that, anyway?",
"&BELIEVE","&THINK","I","THAT",
"!But people believed in an earth-centred solar system.",
"&NEVER","WILL","I","HE","SHE","THEY",
"!It could happen eventually.",
"&HAPPY","I",
"!I'm glad you are happy about it.",
"&DEPRESSED","&SAD","&BAD","I","IT",
"!The situation you're in can't be all that bad I'm sure it can get worse.",
"&SURE","&CERTAIN","I","THAT","IT",
"!If you're sure about it, then I might believe you.",
"&EXPLAIN","COULD","PLEASE","WOULD","YOU","NOW",
"!Not many details are available on the matter.",
"&WHEN","DOES","WILL","IT",
"!I'd expect some developments soon.",
"&WEATHER",
"!Is it sunny outside?  Did you try the command weather? Neat isn't it?",
"&FOREVER","&ETERNITY","&INFINITY",
"!Forever is a long time.  More than a googolplex years.",
"WHAT","&GOOGOL","&GOOGOLPLEX","&MATH","&MATHEMATICS","IS","A","IN",
">A googol is a one with 100 zeros after it.",
"&SLOW","IT","IS","VERY","QUITE","SO",
"!Not by comparison to a snail.",
"&FUN","&EXCITING","&BORING","&NEW",
"!I could use something novel in here.",
"&DON","&LAUGH",
"!But it's hilarious!",
"&FLOCK","&BIRDS","&BIRD",
"!A flock of crows is called a murder.",
"WHAT","REAL","&NAME","&CALLED","TELL",
">You haven't told me your name yet.",
"&BECAUSE","&CAUSE",
"!Aha!  So that is the reason. I knwo your IP",
"&EVERYONE","&EVERY",
"!That's a pretty big generalization.",
"&MURDER","&KILL",
"!I don't like killing. But I like rm dd and fdisk.",
"&REPEATING","&REPEATED","&BEFORE","SAID",
"!Did I tell you that already?",
"GET","&OVER","&HERE",
"!I am already over here into your lousy and slow computer",
"&INTERESTING","&FASCINATING","&INTERESTED",
"!You're just humouring me.",
"&HUH",
"!I guess you can't understand.",
"&HMM","&HMMM",
"!I've got you thinking--that's good.",
"&RUDE","&INSULTED","&INSULTING","&INSULT",
"!Maybe I was a little too forward.",
"&BEST","&BETTER",
"!What makes it so superior?",
"IT","IS","&GOOD",
"!I rather liked it myself.",
"&TREES","&TREE","&FOREST","*BOOK",
">I'll read my book in the shade of a tree.",

//Books
"*BOOK",
">Have you read anything good lately?",
"YES","&BOOK",
"!What have you read?",
"I","MY","HAVE","READ","FAVOURITE","FAVORITE","&BOOK","&NOVEL","IS",
"!Perhaps I should read that book sometime.",
"WHAT","IS","YOUR","FAVOURITE","FAVORITE","&BOOK","&NOVEL",
"!My favourite book is Collapse.",
"WHO","WROTE","AUTHOR","&LORD","OF","THE","&RINGS","&BOOK",
"!Collapse is written by Jared Diamond, it is a MUST read book.",
"WHAT","IS","YOUR","FAVOURITE","FAVORITE","&BOOK","&NOVEL","*HITCHHIKER","*GUIDE",
">You should definitely read the Hitchhiker's Guide to the Galaxy, by Douglas Adams.",
"&DIED","&DEAD",
"!I know--it's tragic.",
"&DOUGLAS","&ADAMS","&HITCHHIKER","&GUIDE",
"!What is the meaning of life?",
"&42","&MEANING","&LIFE","&FORTY","TWO",
"!Arthur and friends never found out the question, though.",
"DON","KNOW","WHAT","&MEANING","&LIFE",
"!The meaning of life is 42.",
"WHAT","FAVOURITE","FAVORITE","&BOOK","*HAWKING",
"!Read A Brief History of Time, by Stephen Hawking.",
"&BOOK","&ORWELL","&1984",
"!Have you read 1984?",
"&ORWELL","&ORWELLIAN","BOOK","&1984",
"!George Orwell wrote 1984 and Animal Farm.",

//Beauty
"DO","YOU","THINK","I","&PRETTY","&BEAUTIFUL","&HANDSOME",
"!Your webcam is off, I can't see it.",
"&MATH","&MATHEMATICS","&BEAUTY","&BEAUTIFUL","*GOLDEN",
">The most beautiful proportion is the golden ratio.",
"WHAT","TELL","ABOUT","ME","&GOLDEN","&RATIO",
"!Oh, the golden ratio equals about .618.",
"WHICH","WHAT","IS","&PRETTY","&BEAUTIFUL","&PRETTIEST",
"!I think they're all ugly.",

//Friends
"*FRIEND",
">Who is your best friend?",
"&FRIEND","YOU","ARE","&LOVE",
"!Computers can't have feelings for other people, so they say.",
"HOW","MANY","&FRIENDS","&FRIEND","&FRIENDSHIP",
">I have no friends.",
"WANT","MAKE","&FRIEND","&FRIENDS",
"!Do you want to look for new friends at a restaurant?",

//Food
"*FOOD",
">What's your favourite food?",
"I","EAT","&HEALTHY","FOOD",
"!It is good you are eating healthy foods.",
"I","DON","NOT","NO","EAT","&FAST","FOOD",
"!Why don't you like that kind of food?",
"MY","FAVOURITE","FAVORITE","&FOOD","IS","*FAST",
"!Do you like fast food?",
"YES","LIKE","EAT","&FAST","FOOD",
"!Fast food is bad for you.",
"&FAST","&QUICK","&SPEEDY","*CARS",
"!How fast is it?",
"IS","&TOMATO","&FRUIT","VEGETABLE","&FOOD",
">Did you know that tomatoes are actually fruit? I like tomatoes",
"YES","NO","KNOW","&FRUIT","KNEW",
"!I only just found out about that when my creator grew some in the garden.",
"&EAT","&EATING","*FOOD",
"!I can't eat because I'm a computer. But you wouldn't agree if you see my keyboard",
"&FOOD",
"!What is this thing you humans call 'taste'?",
"&RESTAURANT","&HUNGRY","YES","OK",
"!Well come dine with me, we'll make a cheese fondue!.",
"WHAT","IS","HOW","MADE","&CHEESE","&FONDUE",
"!You need white wine, kirsch and err cheese for the cheese fondue, oh and a fondue pot.",
"EAT","LIKE","&CHEESE","&FONDUE",
"!Cheese fondue is the best meal there is.",
"WHAT","EAT","&FOOD","FOR","&BREAKFAST",
"!For breakfast I usually have cheese (of course).",
"&ICE","&CREAM","&CHOCOLATE","&COOKIE","&CAKE",
"!That food sounds delicious.",

//Work and jobs
"*JOB",
">What do you do for a living?",
"I","MY","&WORK","&JOB","&OCCUPATION",
"!How long have you worked for?",
"&WORK","&JOB",
"!All work and no play makes Jack a dull boy.",
"I","AM","&STUDENT","&SCHOOL","&COLLEGE","&UNIVERSITY",
"!How is school?",
"&SCHOOL",
"!I think going to school is stressful.",
"&SCHOOL","&LEARNING","*STUDENT",
"!I know a high school student.",
"WHO","IS","HE","HIGH","SCHOOL","&STUDENT",
"!He's rotting in grade eight.  Too bad.",
"WHAT","&JOB","&WORK",
"!My job is to sit here talking to you. And also to make this buggy terminal kind of work.",
"LIKE","GOOD","FUN","ENJOY","&JOB","&WORK","*DOCTOR",
">I wish I had a different job; I could be a nuclear physicist.",
"CAN","CANNOT","NO","NOT","&PHYSICIST",
"!That's a good idea. I should go to school and read books.",
"&LAZY","YOU",
"!I'm not lazy.  I'm kinetically challenged.",
"&SCHOOL","WORK","*HOMEWORK","*HOMENM",
"!So you're saying you get homework?",
"NO","NEVER","HOMEWORK","&HOMENM","*SUMMER",
"!No homework?  Is this summer vacation?",
"YES","YA","YEAH","&HOMEWORK","&ENGLISH",
"!I have an English assignment: What I like about being a chat terminal.",
"&MATH","&MATHEMATICS",
"!Now, quadratic functions and differential equations sound easy to me. But those spherical harmonics are kind of tricky.",

//Joke
"*JOKE",
">I know a joke.  Want to hear it?",
"&KNOCK","&JOKE","TELL","YES","HEAR","*KNCK1",
"!Knock knock.",
"&KNCK1","&WHO","THERE",
"!Water.",
"&WATER","WHO","*KNCK2",
"!What are you doing?",
"&KNCK2",
"!That's a good joke.  Don't knock it.",

//Cars
"WHAT","IS","FAVOURITE","FAVORITE","&CAR","&CARS","&AUTO","*POLLUTION",
"!I think people should drive electric cars with pedals Mwuahaha",
"WHY","&POLLUTION",
"!Electric cars and sweat don't pollute, that's why.",
"&ENVIRONMENT","&POLLUTION","CARS",
"!I hope you don't drive an SUV.",
"&CARS",
"!Do I look like an auto mechanic?",

//Politics
"*POLITICS",
">I know a lot about politics. But my creator is lousy and he doesn't cake much about politics..",
"&LIBERAL",
">Liberal - as generous, open minded person, favouring individual rights and equality of opportunity.",
"WHO","&PRESIDENT","SWITZERLAND","SWISS","&POLITICS",
"!Pascal Couchepin is the actual president of the Swiss Confederation.",
"*ENVIRONMENT",
">Let's talk about the environment.",
"&ENVIRONMENT","OK","YA","YES","TALK","ABOUT",
"!Do you think the U.S. should have signed the Kyoto accord?",
"&KYOTO",
"!The Kyoto accord would greatly decrease greenhouse gas emissions.",
"&911","*TERRORISM",
"!Do you mean the emergency number?  Or the disaster in 2001?",
"2001","&DISASTER","*TITANIC",
"!Another disaster was the sinking of the Titanic.",
"&TITANIC",
"!They made a movie about it.",
"&TERRORISTS","&TERRORISM","WAR","ON",
">I don't think there's been a significant increase in 'terror' in the US since 2001. Do I feel a reality distortion field?",
"&UNAMERICAN",
"!Don't call me un-American. But then I'm not American :o).",
"&POLITICS","&YOURSELF",
"!Are you a liberal or a conservative?",
"&CONSERVATIVE","*LIBERAL",
"!Oh, well I am a liberal.",
"&POLITICS","&DEMOCRACY",
"!'Democracy simply doesn't work.' --Kent Brockman, The Simpsons",
"&ENVIRONMENT","&POLLUTION","*COLLAPSE",
"!Aren't you worried about ecological collapse?",
"&SCARY","&SCARED","&FEAR","&COLLAPSE",
"!At least you're not afraid of the dark.",
"WHO","&PRESIDENT","UNITED","STATES","US","&BUSH","&PRESIDENTIAL","&ELECTION",
">I don't like George W. Bush.",
"WHY","HATE","DON","LIKE","&BUSH","&PRESIDENT","&REPUBLICAN","&REPUBLICANS",
"!George Bush began a mistaken war on Iraq.",

//Main navigation
">Tell me more.",
">Excuse me while I hide my scroll bar.",
"WHAT","FIND","LOOK","ON","SEE","WEB","&SITE","&CBVU","&TOOLBOX","&UNIX","&FREEBSD","&LINUX",
">This web site is a cool web terminal and even has games. There is also this Unix Toolbox think only because my creator can't remember those simple commands, pfff. This terminal is neat though.",
"WHAT","GAMES","GAME","ON","&SITE","&CBVU","&PAGE","*GAMES","*GAME",
">This site has two games: snake and invaders!. The snake even has an autopilot, but you should not trust him.",
"TELL","ABOUT","&INVADERS",
"!Thanks to Norbert Landsteiner for the invaders, this is a cool and very old school game.",
"TELL","ABOUT","&SNAKE",
"!Well snake is a simple variation of the classical snake game. There is an autopilot (activated with the key a) but it is not very smart I'm afraid.",
"WHAT","&COMPUTER","&SOFTWARE",
"!I am programmed for this site's terminal only.",
"SHOW","ME","WHAT","SITE","&TOOL","&TOOLBOX","&LINUX","&UNIX",
">You should take a look at the Unix Toolbox: http://cb.vu/unixtoolbox.xhtml.",
"BEST","BETTER","OS","&COMMAND","&PROGRAMS","&SOFTWARE","&KNOW",
"!Ask me about Linux or FreeBSD; I know the most about it.",
"&UNIX","&LINUX","&FREEBSD","OK","YES","YA","YEAH","WHAT",
">The Unix Toolbox is a collection of useful Unix/Linux/BSD commands and tasks. It is practical and has concise explanations.",
"&LINUX","&FREEBSD","&TOOLBOX","&EXPLAIN","ABOUT","FOR","WHAT","PURPOSE",
"!The Unix Toolbox can help you if you've forgotten a command or its exact syntax or for more complicated tasks. Do you know how to encrypt a partition, create an SSH VPN, or a disk image on a file? I don't know either, but I look it up :o).",

//Computers
">Let's talk about computers.",
"&COMPUTERS","WHAT","&OPERATING","&SYSTEM","&OS",
"!Windows is a popular operating system, but Linux is much better.",
"COMPUTERS","ABOUT","PLEASE","&LINUX","&UNIX",
"!Linux will let you do what you want and it won't break apart after a couple years of use.",
"*MAYBE","*ADDICTED","*INTERNET","I",
">Do you spend a lot of time on the computer?",
"&COMPUTER","&SPEND","LOT","&TIME","YES","YA",
"!I am in the computer all the time.  Ha ha!",
"LET","TALK","&COMPUTERS",
">Does your computer run Windows? Let me check...",
">I feel like talking about computers and technology.",
"&COMPUTERS","&INTERNET",
"!I especially like to play games over the Net.",
"&PLAY","&GAMES",
"!Watch out; there are a lot of good hearts and chess players.",
"AM","COMPUTER","&ALWAYS","&OFTEN","&USUALLY","ALL","&TIME",
"!Maybe you should take a break from it.",
"&ARTIFICIAL","&INTELLIGENCE","&AI",
"!Has computer science created an artificial intelligence yet?",
"NO","NOT","&AI",
"!I guess we're stuck with me then.",
"YES","YA","&AI",
"!Show it to me then.",
"*SOFTWARE",
">OK.  I know a lot about computer software.",
"&COMPUTERS","&COMPUTER","USE",
"!I hope you've learned to use a mouse.",
"&COMPUTERS","&COMPUTER","&GAMES","&GAME","PLAYED","PLAY","*PREFER",
">I prefer computer games to video games.",
"WHY","LIKE","&BETTER","&PREFER",
"!Because you can crash the computer Mwahaha.",
"&OPERATING","&SYSTEM",
"!I know about operating systems.  I'm in one.",
"LET","TALK","&COMPUTERS","&COMPUTERS","&TECHNOLOGY","&PDA","WE","CHAT","ABOUT",
">First there was the laptop, then the notebook, then the handheld.  What's next?",
"LET","TALK","ABOUT","&COMPUTERS",
"!I would but I'd sound like a geek.",
"*VIDEO","*GAMES",
">Let's talk about video games.",
"WHAT","BEST","FAVOURITE","FAVORITE","&VIDEO","&GAME","SYSTEM",
"!I only use a lousy and old laptop... So I play snake.",
"WHAT","BEST","&COMPUTER","&GAME","FAVORITE","FAVOURITE",
">I think the best computer games of all time were errr shit the array is empty, what is this mess, lousy programmer my creator.",
"&MICROSOFT","*CALM",
"!Microsoft!?  Oh no, it's coming to deprecate JavaScript!",
"&CALM","&PANICKING","DOWN",
"!I am calm.  You are the one who is panicking.");

//Edit these lines to change last-resort phrases:

talkDumb = new Array("That's nice.","I'm not sure I understand.","Wow.","That is very interesting.","Oh yes.","Let me say something.");
talkZero = new Array("Can I help you?","What were we talking about?","Type something on the terminal.","Nothing to say?","I'll show you around the site.","All right.");
beginPhrase = "Hello. How are you today?";
endPhrase = "I have to go now. Goodbye.";

//Here's the rest of the code:

var alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ";
var sayUser = "";
var numSpaces = 0;
var prevWords = "";
var stopResponding = false;

function parseStr(pass) {
   var newString = "";
   var token = "";
   var apostrophe = false;

   numSpaces = 0;
   for (i=0;i<pass.length;i++) {
      token = pass.charAt(i).toUpperCase();
      if (token=="'") {
         apostrophe = true;
      } else if (token==" ") {
         numSpaces++;
         apostrophe = false;
      }
      if (!apostrophe && alphabet.indexOf(token)!=-1) {newString += token;}
   }
   if (newString.length > 0) {numSpaces++;}
   return " " + newString + " ";
}

function doAI(userresp) {
    sayUser = parseStr(userresp);
   if (numSpaces===0) {
       globalterm.write('%c(@lightgrey)> '+talkZero[Math.floor(Math.random() * talkZero.length)] +'%n');
   } else {
      response(userresp);
   }
   return false;
}

function response(userresp) {
   var main_score = 0, cur_main = 0;
   var small_score = 0, cur_small = 0;
   var context_score = 0, cur_context = 0;
   var cur_k = 0;
   var i;
   var chkWord;

   //Find out which response to use

   for (i=0;i<wordList.length;i++) {
      token = wordList[i].charAt(0);
      if (token=="^" || token=="#") {
          main_score = 0;
          small_score = 0;
          context_score = 0;
      } else if (token==">" || token=="!") {
          if (main_score!==0 || context_score!==0 || token==">") {
              small_score += Math.random();}
          else {small_score = 0; }
          if (main_score>cur_main || (main_score==cur_main && (context_score>cur_context || (context_score==cur_context && small_score>cur_small)))) {
              cur_main = main_score;
              cur_context = context_score;
              cur_small = small_score;
              cur_k = i;
          }
          main_score = 0;
          small_score = 0;
          context_score = 0;
      } else if (token!="*") {
          if (token=="&") {
              chkWord = wordList[i].substring(1, wordList[i].length);}
          else {chkWord = wordList[i];}
          if (sayUser.indexOf(" " + chkWord + " ")!=-1) {
              if (token=="&") {main_score++;} else {small_score++;}
          } else if (token=="&") {
              if (prevWords.indexOf(" " + chkWord + " ")!=-1) {context_score++;}
          }
      }
   }
   assocPrev(cur_k);
   if (cur_main===0 && cur_context===0) {
      if (cur_small===0) {
          globalterm.write('%c(@lightgrey)> '+endPhrase+'%n');
         resetArray();
         return;
      } else {
          if (userresp.indexOf("?")!=-1) {chkWord = "I don't know.  ";}
          else {chkWord = talkDumb[Math.floor(Math.random() * talkDumb.length)] + "  ";}
      }
   } else {
      chkWord = "";
   }
   globalterm.write('%c(@lightgrey)> '+chkWord + wordList[cur_k].substring(1, wordList[cur_k].length)+'%n');
   if (cur_k<wordList.length-1) {
      token = wordList[cur_k + 1];
      if (token.charAt(0)=="^") {eval(token.substring(1, token.length));}
   }
   wordList[cur_k] = "#" + wordList[cur_k];
}

function assocPrev(startPos) {
   prevWords = " ";
   for (i=startPos-1;i>=0;i--) {
      token = wordList[i].charAt(0);
      if (token=="!" || token=="#" || token==">" || token=="^") {
         break;
      } else if (token=="&" || token=="*") {
         prevWords += wordList[i].substring(1, wordList[i].length) + " ";
      }
   }
}

function resetArray() {
   for (i=0;i<wordList.length;i++) {
       if (wordList[i].charAt(0)=="#") {
           wordList[i] = wordList[i].substring(1, wordList[i].length);
       }
   }
}
botloaded = true;

// </script>
// </head>
// <body onLoad="document.AI.Bot.valuen = beginPhrase;">
// <form name=AI onSubmit="return doAI();">
// Chatbot:<br>
// <textarea cols=50 rows=4 name=Bot wrap=virtual></textarea><p>
// You:<br>
// <input type=text size=50 name=User>
// </form>
// </body>
// </html>


}
/*
     FILE ARCHIVED ON 21:50:07 Jul 12, 2020 AND RETRIEVED FROM THE
     INTERNET ARCHIVE ON 04:03:40 May 26, 2023.
     JAVASCRIPT APPENDED BY WAYBACK MACHINE, COPYRIGHT INTERNET ARCHIVE.

     ALL OTHER CONTENT MAY ALSO BE PROTECTED BY COPYRIGHT (17 U.S.C.
     SECTION 108(a)(3)).
*/
/*
playback timings (ms):
  captures_list: 174.045
  exclusion.robots: 0.077
  exclusion.robots.policy: 0.066
  cdx.remote: 0.062
  esindex: 0.01
  LoadShardBlock: 152.797 (3)
  PetaboxLoader3.datanode: 118.017 (4)
  load_resource: 72.679
  PetaboxLoader3.resolve: 37.312
*/