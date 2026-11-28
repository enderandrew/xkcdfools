/* Conservative classic-script lexical minifier. Uses Acorn to preserve literal
 * and regex contents and every significant line terminator (ASI). No renaming,
 * compression transforms, or changes to globals. Developer-only dependency. */
const fs = require('node:fs');
const path = require('node:path');
let acorn;
for (const name of ['acorn', process.env.ACORN_PATH, path.join(path.dirname(process.execPath),'../lib/node_modules/ts-node/node_modules/acorn'), '/usr/local/slides_js/node_modules/acorn'].filter(Boolean)) {
  try { acorn = require(name); break; } catch (_) {}
}
if (!acorn) throw Error('Acorn not found; install it or set ACORN_PATH, or use Terser.');
const source = fs.readFileSync(process.argv[2], 'utf8');
const opts = {ecmaVersion:'latest',sourceType:'script',allowHashBang:true};
const tokens = Array.from(acorn.tokenizer(source,opts));
let output = '', end=0, prev='';
for (const token of tokens) {
  const raw = source.slice(token.start, token.end), gap=source.slice(end, token.start);
  if (gap) {
    if (/[\r\n\u2028\u2029]/.test(gap)) output += '\n';
    // Keep a separator unless at least one side is a reliably non-merging
    // delimiter. In particular preserve +/- and regex/comment boundaries.
    else if (!(/[;{},()[\]:]$/.test(prev) || /^[;{},()[\]:]/.test(raw))) output += ' ';
  }
  output += raw; end=token.end; prev=raw;
}
output+='\n';
// Verify the exact raw token sequence and parse trees (without positions).
function rawTokens(s){return Array.from(acorn.tokenizer(s,opts),t=>s.slice(t.start,t.end));}
function ast(s){return JSON.stringify(acorn.parse(s,opts),(k,v)=>k==='start'||k==='end'?undefined:typeof v==='bigint'?String(v):v);}
if(JSON.stringify(rawTokens(source))!==JSON.stringify(rawTokens(output)) || ast(source)!==ast(output))throw Error('Minification would change the JavaScript token stream or AST');
fs.writeFileSync(process.argv[3],output);
console.log(`Acorn verified lexical minification: ${Buffer.byteLength(source)} -> ${Buffer.byteLength(output)} bytes`);
