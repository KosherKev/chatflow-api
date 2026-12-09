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
    isRead:  { type: Boolean, default: false },
    readAt:  { type: Date, default: null },
    // AI auto-reply messages are stored as senderType "agent" (every client already
    // renders that side) and flagged here so clients can label them.
    isAi:   { type: Boolean, default: false },
    aiKind: { type: String, enum: ["answer", "fallback", "greeting", null], default: null },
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

const Message = mongoose.model("Message", messageSchema);
module.exports = Message;
