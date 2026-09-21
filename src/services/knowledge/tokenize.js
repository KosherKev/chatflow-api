/**
 * Tokenisation for keyword retrieval. Index-time and query-time MUST use the
 * same function or matching silently degrades. Deliberately simple and
 * dependency-free: lowercase, split on non-letters/digits, drop stopwords and
 * 1-char tokens, light suffix stripping for plural/verb forms.
 */
const STOP = new Set((
  "a an and are as at be but by can could do does did for from had has have how i if in into is it its me my of on or our " +
  "please so than that the their them then there these they this to us was we were what when where which who why will with would you your " +
  "hi hello hey thanks thank"
).split(/\s+/));

// "shipping" -> "shipp" -> "ship"; "stopped" -> "stopp" -> "stop" (but keep "call", "miss", "buzz").
const undouble = (w) => (w.length > 3 && w[w.length - 1] === w[w.length - 2] && !"lsz".includes(w[w.length - 1]) ? w.slice(0, -1) : w);

const stem = (w) => {
  if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length > 5 && w.endsWith("ing")) return undouble(w.slice(0, -3));
  if (w.length > 4 && w.endsWith("ed")) return undouble(w.slice(0, -2));
  if (w.length > 4 && w.endsWith("es")) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
};

const tokenize = (text) =>
  String(text || "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 1 && !STOP.has(t))
    .map(stem);

module.exports = { tokenize, stem };
