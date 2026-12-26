/**
 * robots.txt parsing, shared by the crawler and the render worker (which re-checks
 * robots itself). No dependencies, so the worker image can copy this file as is.
 */
/** Parse the rules that apply to us (our own UA group, else `*`). Longest matching rule wins; Allow beats Disallow on ties. */
const parseRobots = (text, ua = "chatflowbot") => {
  const groups = [];
  let cur = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase(), val = m[2].trim();
    if (key === "user-agent") {
      if (!cur || cur.rules.length) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(val.toLowerCase());
    } else if ((key === "allow" || key === "disallow") && cur) cur.rules.push({ allow: key === "allow", path: val });
  }
  const mine = groups.filter((g) => g.agents.some((a) => a !== "*" && ua.includes(a)));
  const chosen = mine.length ? mine : groups.filter((g) => g.agents.includes("*"));
  return chosen.flatMap((g) => g.rules);
};

const ruleToRegex = (path) => new RegExp("^" + path.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$"));
const robotsAllows = (rules, pathAndQuery) => {
  let best = null;
  for (const r of rules) {
    if (r.path === "") continue; // "Disallow:" (empty) = allow everything
    if (ruleToRegex(r.path).test(pathAndQuery)) {
      if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
    }
  }
  return !best || best.allow;
};


module.exports = { parseRobots, robotsAllows };
