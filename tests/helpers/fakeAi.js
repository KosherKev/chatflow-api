/**
 * Deterministic fake language-model adapter for tests (AI plan A3/A4). It
 * implements the adapter interface of src/services/aiReplyService.js and
 * records every call so tests can assert what would have been sent to a real
 * provider. Default behaviour: answer with the first sentence of the first
 * excerpt found in the prompt, prefixed "Answer: ".
 */
const createFakeAi = () => {
  const calls = [];
  let behaviour = null;
  const adapter = {
    calls,
    configured: true,
    isConfigured() { return this.configured; },
    /** Next-and-following calls use fn({system,userContent,signal}) → {text}|throws. Pass null to reset. */
    script(fn) { behaviour = fn; },
    async generate(args) {
      calls.push(args);
      if (behaviour) return behaviour(args);
      const m = args.userContent.match(/<excerpt[^>]*>\n([\s\S]*?)\n<\/excerpt>/);
      // Excerpts begin with their heading line ("Shipping\n..."); answer from the body.
      const body = m ? (m[1].includes("\n") ? m[1].split("\n").slice(1).join(" ") : m[1]) : "";
      const first = body.split(/(?<=[.!?])\s/)[0];
      return { text: `Answer: ${first}`, usage: { inputTokens: 100, outputTokens: 20 } };
    },
  };
  return adapter;
};

// A stand-in for the Socket.IO server that records emits.
const createFakeIo = () => {
  const emitted = [];
  const io = {
    emitted,
    to(room) { const rooms = [room]; const chain = { to(r) { rooms.push(r); return chain; }, emit(event, payload) { emitted.push({ rooms, event, payload }); } }; return chain; },
  };
  return io;
};

module.exports = { createFakeAi, createFakeIo };
