const { v4: uuidv4 } = require("uuid");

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
 * Generates a unique visitor ID (UUID v4)
 */
const generateVisitorId = () => {
  return `v_${uuidv4()}`;
};

module.exports = { generateWidgetId, generateVisitorId };
