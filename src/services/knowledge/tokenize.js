/**
 * Tokenisation for keyword retrieval. Index-time and query-time MUST use the
 * same function or matching silently degrades. Deliberately simple and
 * dependency-free: lowercase, split on non-letters/digits, drop stopwords and
 * 1-char tokens, light suffix stripping for plural/verb forms.
 */
const STOP = new Set((
  "a an and are as at be but by can could do does did for from had has have how i if in into is it its me my of on or our " +
  "please so than that the their them then there these they this to us was we were what when where which who why will with would you your " +
  "hi hello hey thanks thank " +
  // conversational filler that carries no topic ("I also want to know about any ..."), plus the stubs left
  // when apostrophes split "don't" -> "don" "t"
  "about above after again against all also am any because been before being both cannot could did do does doing down during each few " +
  "get got give gave go going had has have here hers him his how i just know let like look make many may might more most much must need " +
  "no nor not now off once only other out over own really same say see she should some such tell than too under until up upon very want " +
  "well which while whom yes yet don doesn didn isn aren wasn weren won wouldn couldn shouldn hasn haven hadn ve ll re ok okay pls kindly ask asked " +
  "question questions information info"
).split(/\s+/));

// "shipping" -> "shipp" -> "ship"; "stopped" -> "stopp" -> "stop" (but keep "call", "miss", "buzz").
const undouble = (w) => (w.length > 3 && w[w.length - 1] === w[w.length - 2] && !"lsz".includes(w[w.length - 1]) ? w.slice(0, -1) : w);

// A trailing "e" is dropped last so price / prices / priced / pricing all meet at "pric",
// and prize / prizes at "priz" (previously "prizes" -> "priz" but "prize" stayed "prize").
const dropE = (w) => (w.length > 3 && w.endsWith("e") ? w.slice(0, -1) : w);

// Likewise a trailing "y", so delivery / deliveries / deliver / delivered / delivering all meet at
// "deliver" (a visitor asking "do you deliver?" must find the "Delivery" section).
const dropY = (w) => (w.length > 4 && w.endsWith("y") ? w.slice(0, -1) : w);
const finish = (w) => dropY(dropE(w));

const stem = (w) => {
  if (w.length > 4 && w.endsWith("ies")) return finish(w.slice(0, -3) + "y");
  if (w.length > 5 && w.endsWith("ing")) return finish(undouble(w.slice(0, -3)));
  if (w.length > 4 && w.endsWith("ed")) return finish(undouble(w.slice(0, -2)));
  if (w.length > 4 && /(ss|x|ch|sh)es$/.test(w)) return finish(w.slice(0, -2)); // boxes, matches, dishes, classes
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return finish(w.slice(0, -1));
  return finish(w);
};

const tokenize = (text) =>
  String(text || "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 1 && !STOP.has(t))
    .map(stem);

module.exports = { tokenize, stem };
