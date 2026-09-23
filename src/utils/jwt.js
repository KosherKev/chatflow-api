const jwt = require("jsonwebtoken");

/**
 * Generate a short-lived access token
 */
const generateAccessToken = (payload) => {
  return jwt.sign(payload, process.env.JWT_ACCESS_SECRET, {
    expiresIn: process.env.JWT_ACCESS_EXPIRES || "15m",
  });
};

/**
 * Generate a long-lived refresh token
 */
const generateRefreshToken = (payload) => {
  return jwt.sign(payload, process.env.JWT_REFRESH_SECRET, {
    expiresIn: process.env.JWT_REFRESH_EXPIRES || "7d",
  });
};

/**
 * Verify an access token
 */
const verifyAccessToken = (token) => {
  return jwt.verify(token, process.env.JWT_ACCESS_SECRET);
};

/**
 * Verify a refresh token
 */
const verifyRefreshToken = (token) => {
  return jwt.verify(token, process.env.JWT_REFRESH_SECRET);
};

/**
 * Generate a short-lived one-time token (for invites, password resets)
 * Default: 1 hour. Signed with the ACCESS secret, so it carries a `purpose`
 * claim that protect() refuses and verifyOnetimeToken() requires — a one-time
 * token must never double as a session.
 */
const generateOnetimeToken = (payload, purpose, expiresIn = "1h") => {
  if (!purpose) throw new Error("one-time tokens need a purpose");
  return jwt.sign({ ...payload, purpose }, process.env.JWT_ACCESS_SECRET, { expiresIn });
};

/**
 * Verify a one-time token for one specific purpose. Throws like jwt.verify on a
 * bad/expired token, and on a token minted for a different purpose. Tokens issued
 * before `purpose` existed are accepted only if `legacy(decoded)` says so.
 */
const verifyOnetimeToken = (token, purpose, { legacy = () => false } = {}) => {
  const decoded = jwt.verify(token, process.env.JWT_ACCESS_SECRET);
  if (decoded.purpose === purpose || (decoded.purpose === undefined && legacy(decoded))) return decoded;
  throw new jwt.JsonWebTokenError("token purpose mismatch");
};

module.exports = {
  generateAccessToken,
  generateRefreshToken,
  verifyAccessToken,
  verifyRefreshToken,
  generateOnetimeToken,
  verifyOnetimeToken,
};
