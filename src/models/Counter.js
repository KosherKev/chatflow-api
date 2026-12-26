const mongoose = require("mongoose");

// Tiny atomic sequence generator (used for receipt numbers).
const counterSchema = new mongoose.Schema({ _id: String, seq: { type: Number, default: 0 } });
const Counter = mongoose.model("Counter", counterSchema);

Counter.next = async (key) => {
  const doc = await Counter.findByIdAndUpdate(key, { $inc: { seq: 1 } }, { returnDocument: "after", upsert: true });
  return doc.seq;
};

module.exports = Counter;
