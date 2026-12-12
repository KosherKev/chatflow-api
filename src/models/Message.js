const mongoose = require("mongoose");

const messageSchema = new mongoose.Schema(
  {
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Conversation",
      required: true,
    },
    tenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      required: true,
    },
    // senderId holds either a visitorId string or an agent ObjectId
    senderId: {
      type: String,
      required: true,
    },
    senderType: {
      type: String,
      enum: ["visitor", "agent"],
      required: true,
    },
    type: {
      type: String,
      enum: ["text", "image", "file"],
      default: "text",
    },
    content: {
      type: String,
      default: "",
      maxlength: 5000,
    },
    // Pro plan only: file/image attachments (populated via Cloudinary in Phase 7)
    attachments: [
      {
        url:       { type: String },
        publicId:  { type: String },
        type:      { type: String }, // image | file
        name:      { type: String },
        size:      { type: Number }, // bytes
      },
    ],
    // Set when an agent edits / deletes their own message (soft delete: the row
    // stays so the thread keeps its shape; content and attachments are cleared).
    editedAt:  { type: Date, default: null },
    deletedAt: { type: Date, default: null },
    // Client-generated id of a send attempt. A retry of the same attempt carries
    // the same id, so the server returns the first message instead of a duplicate.
    clientId: { type: String, default: null, maxlength: 64 },
    // Snapshot of the message this one replies to (kept even if the original is
    // later edited or deleted, like a quoted reply in any chat app).
    replyTo: {
      messageId:  { type: mongoose.Schema.Types.ObjectId, default: null },
      senderType: { type: String, default: null },
      type:       { type: String, default: null },
      content:    { type: String, default: null, maxlength: 200 },
    },
    // One reaction per agent per message. agentId is "system" for the tenant owner.
    reactions: [
      {
        _id: false,
        emoji:   { type: String, required: true },
        agentId: { type: String, required: true },
      },
    ],
    isRead:  { type: Boolean, default: false },
    readAt:  { type: Date, default: null },
    // AI auto-reply messages are stored as senderType "agent" (every client already
    // renders that side) and flagged here so clients can label them.
    isAi:   { type: Boolean, default: false },
    aiKind: { type: String, enum: ["answer", "fallback", "greeting", null], default: null },
    // Id of the Helply reply this message was created from (replies written in Helply, polled
    // by helplyReplies.service). Unique per conversation so a replayed or concurrently polled
    // reply is stored once; its presence also marks the message as "came from Helply".
    helplyReplyId: { type: String, default: undefined, maxlength: 100 },
    // Token usage of the model call behind an AI answer (cost visibility). No content.
    aiUsage: {
      inputTokens: { type: Number, default: null },
      outputTokens: { type: Number, default: null },
      model: { type: String, default: null },
    },
  },
  {
    timestamps: true,
  }
);

messageSchema.index({ conversationId: 1, createdAt: 1 });
// Idempotent sends: one message per (conversation, sender, clientId).
messageSchema.index(
  { conversationId: 1, senderId: 1, clientId: 1 },
  { unique: true, partialFilterExpression: { clientId: { $type: "string" } } }
);

messageSchema.index(
  { conversationId: 1, helplyReplyId: 1 },
  { unique: true, partialFilterExpression: { helplyReplyId: { $type: "string" } } }
);

const Message = mongoose.model("Message", messageSchema);
module.exports = Message;
