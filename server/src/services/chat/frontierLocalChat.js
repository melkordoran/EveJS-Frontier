"use strict";

const { randomBytes, timingSafeEqual } = require("node:crypto");
const net = require("node:net");
const { isCycle8Build } = require("../../common/frontierBuilds");
const registry = require("./sessionRegistry");

const LOOPBACK = "127.0.0.1";
const pending = new WeakMap();

function localChatEnabled(config, env = process.env) {
  if (env.EVEJS_FRONTIER_LOCAL_DEV_GATEWAY !== "1") return false;
  if (config.clientCompatibilityProfile !== "frontier" || !isCycle8Build(config.clientBuild) ||
      config.serverPort !== 26000 || config.xmppServerPort !== 5222 ||
      [config.gameServerBindHost, config.gameServerHost, config.microservicesBindHost,
        config.xmppServerBindHost, config.xmppConnectHost].some(host => host !== LOOPBACK)) {
    throw new Error("Local chat requires the loopback-only Cycle 8 development server");
  }
  return true;
}

function activeLocalSession(session, characterID) {
  return Number.isSafeInteger(characterID) && characterID > 0 &&
    session?.socket?.remoteAddress === LOOPBACK &&
    registry.findSessionByCharacterID(characterID) === session;
}

// The client's GetAuthenticationToken RPC precedes SASL PLAIN on a second
// socket. Bind it to the current game session, never a launcher/session token.
function issueChatTicket(session, now = Date.now()) {
  const characterID = registry.resolveSessionCharacterID(session);
  if (!activeLocalSession(session, characterID)) return null;
  const secret = randomBytes(32).toString("hex");
  pending.set(session, { characterID, secret, expires: now + 30000 });
  return secret;
}

function consumeChatTicket(userName, password, now = Date.now()) {
  if (!/^[1-9]\d{0,15}$/.test(userName) || !/^[a-f0-9]{64}$/.test(password)) return null;
  const characterID = Number(userName);
  const session = registry.findSessionByCharacterID(characterID);
  const ticket = pending.get(session);
  if (!ticket || ticket.characterID !== characterID || ticket.expires <= now ||
      !activeLocalSession(session, characterID) ||
      !timingSafeEqual(Buffer.from(ticket.secret), Buffer.from(password))) return null;
  pending.delete(session);
  return session;
}

// The client fixes the port at 5222 and opens either direct TLS or an XML
// stream. Dispatch once, before any XML, and never retry a TLS failure as XML.
function createLocalChatListener(tlsServer, acceptXml) {
  return net.createServer(socket => {
    if (socket.remoteAddress !== LOOPBACK || socket.localAddress !== LOOPBACK) {
      socket.destroy();
      return;
    }
    const timeout = () => socket.destroy();
    socket.on("error", timeout);
    socket.setTimeout(10000, timeout);
    socket.once("readable", () => {
      const first = socket.read(1);
      if (!first || (first[0] !== 0x16 && first[0] !== 0x3c)) {
        socket.destroy();
        return;
      }
      socket.setTimeout(0);
      socket.off("timeout", timeout);
      socket.unshift(first);
      if (first[0] === 0x16) {
        tlsServer.emit("connection", socket);
      } else {
        acceptXml(socket);
      }
    });
  });
}

module.exports = {
  activeLocalSession, consumeChatTicket, createLocalChatListener, issueChatTicket, localChatEnabled,
};
