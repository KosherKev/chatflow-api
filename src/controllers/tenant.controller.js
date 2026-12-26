const { validationResult } = require("express-validator");
const Tenant = require("../models/Tenant");
const inlet = require("../services/inlet.service");
const { success, error, badRequest, notFound } = require("../utils/apiResponse");

// ─── Get Own Tenant Profile ───────────────────────────────────────────────────

const getProfile = async (req, res) => {
  try {
    const tenant = await Tenant.findById(req.tenant._id);
    if (!tenant) return notFound(res, "Tenant not found");
    return success(res, { tenant: tenant.toSafeObject() });
  } catch (err) {
    console.error("getProfile error:", err);
    return error(res);
  }
};

// ─── Update Tenant Profile ────────────────────────────────────────────────────

const updateProfile = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return badRequest(res, "Validation failed", errors.array());

    const { name } = req.body;
    const updates = {};
    if (name) updates.name = name;

    const tenant = await Tenant.findByIdAndUpdate(req.tenant._id, updates, { returnDocument: "after" });
    return success(res, { tenant: tenant.toSafeObject() }, "Profile updated successfully");
  } catch (err) {
    console.error("updateProfile error:", err);
    return error(res);
  }
};

// ─── Change Password ──────────────────────────────────────────────────────────

const changePassword = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return badRequest(res, "Validation failed", errors.array());

    const { currentPassword, newPassword } = req.body;

    const tenant = await Tenant.findById(req.tenant._id).select("+password +tokenVersion");
    const isMatch = await tenant.comparePassword(currentPassword);
    if (!isMatch) return badRequest(res, "Current password is incorrect");

    tenant.password = newPassword;
    tenant.tokenVersion += 1; // invalidate all existing sessions
    await tenant.save();

    return success(res, {}, "Password changed successfully. Please login again.");
  } catch (err) {
    console.error("changePassword error:", err);
    return error(res);
  }
};

// ─── Delete Account ───────────────────────────────────────────────────────────

const deleteAccount = async (req, res) => {
  try {
    const { password } = req.body;
    if (!password) return badRequest(res, "Password is required to delete your account");

    const tenant = await Tenant.findById(req.tenant._id).select("+password");
    const isMatch = await tenant.comparePassword(password);
    if (!isMatch) return badRequest(res, "Incorrect password");

    // Soft delete — deactivate rather than hard delete to preserve conversation history
    await Tenant.findByIdAndUpdate(req.tenant._id, { isActive: false });
    inlet.audit({
      type: "admin_action", actorLabel: inlet.actorFromRequest(req), action: "tenant.account_deactivated",
      targetType: "tenant", targetId: req.tenant._id, before: { isActive: true }, after: { isActive: false },
    });

    return success(res, {}, "Account deactivated successfully");
  } catch (err) {
    console.error("deleteAccount error:", err);
    return error(res);
  }
};

module.exports = { getProfile, updateProfile, changePassword, deleteAccount };
