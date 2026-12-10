/**
 * How a visitor is named in the inbox, pushes and emails: name, then email, then phone,
 * else "Anonymous visitor" plus a short id so two anonymous people are tellable apart.
 * "Visitor" on its own is a placeholder some embeds used to send; it is never a real name.
 */
const PLACEHOLDER_NAME = /^\s*visitor\s*$/i;
const isPlaceholderName = (n) => typeof n === "string" && PLACEHOLDER_NAME.test(n);

const visitorLabel = (visitor) => {
  const md = (visitor && visitor.metadata) || {};
  const name = typeof md.name === "string" && md.name.trim() && !isPlaceholderName(md.name) ? md.name.trim() : null;
  if (name) return name;
  if (typeof md.email === "string" && md.email.trim()) return md.email.trim();
  if (typeof md.phone === "string" && md.phone.trim()) return md.phone.trim();
  const id = String((visitor && visitor.visitorId) || "").replace(/^v_/, "");
  return id ? `Anonymous visitor ${id.slice(-4)}` : "Anonymous visitor";
};

module.exports = { visitorLabel, isPlaceholderName };
