"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const tls = require("node:tls");
const registry = require("../src/services/chat/sessionRegistry");
const {
  createLocalChatListener, issueChatTicket, consumeChatTicket, localChatEnabled,
} = require("../src/services/chat/frontierLocalChat");

const local = "127.0.0.1";
const development = { EVEJS_FRONTIER_LOCAL_DEV_GATEWAY: "1" };
const config = {
  clientCompatibilityProfile: "frontier", clientBuild: 3862672,
  gameServerBindHost: local, gameServerHost: local, microservicesBindHost: local,
  xmppServerBindHost: local, xmppConnectHost: local, serverPort: 26000, xmppServerPort: 5222,
};

function register(t) {
  const session = {
    characterID: 990000098, socket: { remoteAddress: local, destroyed: false },
  };
  registry.register(session);
  t.after(() => registry.unregister(session));
  return session;
}

test("local XML requires explicit development mode, exact build and loopback endpoints", () => {
  assert.equal(localChatEnabled(config, {}), false);
  assert.equal(localChatEnabled(config, development), true);
  for (const [key, value] of Object.entries(config)) {
    const other = typeof value === "number" ? 1 : "0.0.0.0";
    assert.throws(() => localChatEnabled({ ...config, [key]: other }, development), /loopback/);
  }
});

test("local chat tickets expire, are single-use and follow the live game session", t => {
  const s = register(t);
  const id = String(s.characterID);
  const first = issueChatTicket(s, 1);
  assert.equal(consumeChatTicket(id, first, 30001), null);
  const second = issueChatTicket(s, 31000);
  const valid = issueChatTicket(s, 31001);
  assert.equal(consumeChatTicket(id, second, 31002), null);
  assert.equal(consumeChatTicket(id + "1", valid, 31002), null);
  assert.equal(consumeChatTicket(id, valid, 31003), s);
  assert.equal(consumeChatTicket(id, valid, 31004), null);
  s.socket.remoteAddress = "::1";
  assert.equal(issueChatTicket(s), null);
  s.socket.remoteAddress = local;
  const last = issueChatTicket(s);
  registry.unregister(s);
  assert.equal(consumeChatTicket(id, last), null);
  assert.equal(issueChatTicket(s), null);
});

function expectStanza(socket, pattern) {
  return new Promise((resolve, reject) => {
    let xml = "";
    function finish(err) {
      clearTimeout(timer);
      socket.off("data", read);
      socket.off("error", finish);
      socket.off("close", closed);
      if (err) reject(err);
      else resolve();
    }
    const closed = () => finish(new Error("Chat closed before " + pattern));
    const timer = setTimeout(() => finish(new Error("Timeout waiting for " + pattern)), 4000);
    function read(data) {
      xml += data;
      if (pattern.test(xml)) finish();
    }
    socket.on("data", read).once("close", closed).once("error", finish);
  });
}

test("one development port handles verified TLS and plain XML through session, presence and ping", async t => {
  const { ensureXmppTlsCertificate } = require("../src/_secondary/express/localTlsCertificate");
  const { handleSocket } = require("../src/services/chat/xmppStubServer").__test__;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "frontier chat "));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const files = {
    outCertPath: path.join(temp, "chat.crt"), outKeyPath: path.join(temp, "chat.key"),
    caCertPath: path.join(temp, "ca.crt"), caKeyPath: path.join(temp, "ca.key"),
  };
  ensureXmppTlsCertificate(files);
  const accept = socket => handleSocket(socket, true);
  const secure = tls.createServer({
    cert: fs.readFileSync(files.outCertPath), key: fs.readFileSync(files.outKeyPath),
  }, accept);
  const listener = createLocalChatListener(secure, accept);
  listener.listen(0, local);
  await once(listener, "listening");
  t.after(() => listener.close());
  const session = register(t);
  const endpoint = { host: local, port: listener.address().port };
  const start = "<?xml version='1.0'?><stream:stream xmlns='jabber:client' version='1.0'>";
  for (const mode of ["xml", "tls", "invalid"]) {
    const socket = mode === "tls"
      ? tls.connect({ ...endpoint, ca: fs.readFileSync(files.caCertPath) })
      : net.connect(endpoint);
    t.after(() => socket.destroy());
    await once(socket, mode === "tls" ? "secureConnect" : "connect");
    if (mode === "tls") assert.equal(socket.authorized, true);
    const exchange = (request, pattern) => {
      const response = expectStanza(socket, pattern);
      socket.write(request);
      return response;
    };
    await exchange(start, /<mechanism>PLAIN<\/mechanism>/);
    const secret = mode === "invalid" ? "invalid" : issueChatTicket(session);
    const auth = Buffer.from("\0" + session.characterID + "\0" + secret).toString("base64");
    socket.write("<auth xmlns='urn:ietf:params:xml:ns:xmpp-sasl' mechanism='PLAIN'>");
    await new Promise(resolve => setTimeout(resolve, 20));
    await exchange(auth + "</auth>", mode === "invalid" ? /<not-authorized/ : /<success/);
    if (mode !== "invalid") {
      await exchange(start, /<bind /);
      await exchange("<iq id='b'><bind><resource>eveclient</resource></bind></iq>", /\/eveclient<\/jid>/);
      await exchange("<iq id='s'><session xmlns='urn:ietf:params:xml:ns:xmpp-session'/></iq>", /id='s'/);
      await exchange("<presence/>", /<presence /);
      await exchange("<iq id='p' type='get'><ping xmlns='urn:xmpp:ping'/></iq>", /id='p'/);
    }
    socket.destroy();
  }
});
