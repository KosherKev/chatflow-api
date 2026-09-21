/**
 * Split text into ~150–250-word chunks with a little overlap, keeping the
 * nearest heading as a prefix so a chunk about "Refunds" still says so.
 * CSV is converted row-by-row into "Header: value; Header: value" lines first.
 */
const TARGET_WORDS = 200;
const OVERLAP_WORDS = 30;

// Minimal RFC-4180-ish line parser (quoted fields, escaped quotes).
const parseCsvLine = (line) => {
  const out = [];
  let cur = "", inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQ) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') inQ = false;
      else cur += c;
    } else if (c === '"') inQ = true;
    else if (c === ",") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
};

const csvToText = (raw) => {
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return raw;
  const headers = parseCsvLine(lines[0]);
  return lines.slice(1).map((l) => {
    const cells = parseCsvLine(l);
    return headers.map((h, i) => (cells[i] ? `${h || `col${i + 1}`}: ${cells[i]}` : null)).filter(Boolean).join("; ");
  }).filter(Boolean).join("\n");
};

// Normalise newlines and replace control characters (other than tab/newline)
// with spaces. Done by code point rather than a regex of escapes.
const clean = (input) => {
  let out = "";
  for (const ch of String(input).replace(/\r\n?/g, "\n")) {
    const c = ch.codePointAt(0);
    out += c === 9 || c === 10 || c >= 32 ? ch : " ";
  }
  return out;
};

/** @returns {string[]} chunk texts */
const chunkText = (rawInput, { format = "text" } = {}) => {
  let raw = clean(rawInput);
  if (format === "csv") raw = csvToText(raw);

  // Split into blocks on blank lines; track the latest markdown heading.
  const blocks = raw.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  const units = []; // { heading, text }
  let heading = "";
  for (const b of blocks) {
    const lines = b.split("\n");
    const h = lines[0].match(/^#{1,6}\s+(.*)$/);
    if (h) {
      heading = h[1].trim();
      const rest = lines.slice(1).join("\n").trim();
      if (rest) units.push({ heading, text: rest });
    } else if (format === "csv") lines.forEach((l) => units.push({ heading, text: l }));
    else units.push({ heading, text: b });
  }

  const chunks = [];
  let curWords = [], curHeading = "";
  const emit = () => chunks.push(curHeading ? `${curHeading}\n${curWords.join(" ")}` : curWords.join(" "));
  for (const u of units) {
    if (u.heading !== curHeading && curWords.length) { emit(); curWords = []; }
    curHeading = u.heading;
    for (const w of u.text.split(/\s+/).filter(Boolean)) {
      curWords.push(w);
      if (curWords.length >= TARGET_WORDS + OVERLAP_WORDS) { emit(); curWords = curWords.slice(-OVERLAP_WORDS); }
    }
  }
  // Skip a trailing chunk that is nothing but the overlap tail of the previous one.
  if (curWords.length && !(chunks.length && curWords.length <= OVERLAP_WORDS && chunks[chunks.length - 1].endsWith(curWords.join(" ")))) emit();
  return chunks;
};

module.exports = { chunkText, csvToText, parseCsvLine, TARGET_WORDS };
