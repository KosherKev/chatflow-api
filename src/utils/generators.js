const { randomUUID } = require("crypto");

/**
 * Generates a unique 16-character widget ID
 * Format: cf_ + 13 random alphanumeric chars
 */
const generateWidgetId = () => {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let result = "cf_";
  for (let i = 0; i < 13; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
};

/**
 * Generates a unique visitor ID (UUID v4 via Node crypto)
 */
const generateVisitorId = () => {
  return `v_${randomUUID()}`;
};

module.exports = { generateWidgetId, generateVisitorId };
