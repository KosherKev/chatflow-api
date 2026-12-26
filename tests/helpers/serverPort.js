/**
 * Port the API under test is actually listening on.
 *
 * Test files set PORT=0 so the OS picks a free port. They used to pin fixed
 * ports, and four of those were shared by two files each (58741-58744). A stray
 * or concurrent process (another `npm test`, a leaked server) holding the same
 * port made a socket test talk to someone else's server and DB, producing
 * failures like "Widget not found" that pass when the file runs alone.
 */
exports.serverPort = () => require("../../server.js").httpServer.address().port;
