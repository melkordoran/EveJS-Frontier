"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

// This suite runs in its own Node test process. Never open a real bridge or
// read any program registry, launcher profile or permission database.
const loopback = "127.0.0.1";
const base = "http://127.0.0.1:26102/";
Object.assign(process.env, {
  EVEJS_CLIENT_BUILD: "3869583", EVEJS_CLIENT_COMPATIBILITY_PROFILE: "frontier",
  EVEJS_FRONTIER_LOCAL_DEV_GATEWAY: "1", EVEJS_FRONTIER_LOCAL_GHOST_PROTOCOL: "0",
  EVEJS_GAME_SERVER_BIND_HOST: loopback, EVEJS_GAME_SERVER_HOST: loopback,
  EVEJS_SERVER_PORT: "26000", EVEJS_XMPP_SERVER_PORT: "5222",
  EVEJS_XMPP_SERVER_BIND_HOST: loopback, EVEJS_XMPP_CONNECT_HOST: loopback,
  EVEJS_MICROSERVICES_BIND_HOST: loopback, EVEJS_MICROSERVICES_REDIRECT_URL: base,
  EVEJS_MICROSERVICES_PUBLIC_BASE_URL: base,
});

const { localGhostEnabled } = require("../src/services/frontier/localCycle8");
const config = require("../src/config");
const registry = require("../src/services/chat/sessionRegistry");
const { ExternalProgramTermsService, FrontierSkillsService } = require("../src/services/frontier/cycle8SessionService");
const { unwrapMarshalValue } = require("../src/services/_shared/serviceHelpers");
const gateway = require("../src/_secondary/express/publicGatewayLocal");
const { RequestEnvelope, ResponseEnvelope } = gateway._testing;

// Wire fixtures independent of the service's protobuf implementation.
const identifier = name => Buffer.concat([Buffer.from([10, name.length]), Buffer.from(name)]);
const part = bytes => Buffer.concat([Buffer.from([10, bytes.length]), bytes]);
const key = part(identifier("client_api_enabled"));
const answer = part(Buffer.concat([key, Buffer.from([16, 1])]));

function request(payload, method = "Get", socket = {}) {
  const stream = new EventEmitter();
  stream.session = { socket: { localPort: 26104, localAddress: loopback, remoteAddress: loopback, ...socket } };
  stream.respond = () => {};
  const typeURL = "type.googleapis.com/eve_public.featureflags.api." + method;
  const frame = gateway.createGrpcFrame(RequestEnvelope.encode({
    payload: { type_url: typeURL + "Request", value: payload },
  }).finish());
  let result;
  stream.write = bytes => { result = ResponseEnvelope.decode(bytes.subarray(5)); };
  assert.equal(gateway.handleGatewayStream(stream, { ":path": "/eve_public.gateway.Requests/Send" }), true);
  stream.emit("data", frame.subarray(0, 6));
  stream.emit("data", frame.subarray(6));
  assert.ok(result.payload.type_url.endsWith(method + "Response"));
  return { code: result.status_code, value: Buffer.from(result.payload.value) };
}

test("Cycle 8 character sheet can load a fresh pilot's skill split and vault without a pairing", () => {
  const { marshalEncode, marshalDecodeExact } = require("../src/network/tcp/utils/marshal");
  const skill = new FrontierSkillsService();
  const read = method => {
    const value = skill.callMethod(method, [], { characterID: 12345 });
    return unwrapMarshalValue(marshalDecodeExact(marshalEncode(value)));
  };
  assert.deepEqual(read("get_complexity_split"), { inherited: {}, acquired: {} });
  assert.deepEqual(read("get_vault_complexity"), {});
});

function enable(t) {
  process.env.EVEJS_FRONTIER_LOCAL_GHOST_PROTOCOL = "1";
  t.after(() => { process.env.EVEJS_FRONTIER_LOCAL_GHOST_PROTOCOL = "0"; });
}

test("GHOST PROTOCOL is opt-in on the exact local build and loopback development listener", t => {
  assert.equal(localGhostEnabled(), false);
  assert.deepEqual(request(key), { code: 200, value: Buffer.alloc(0) });
  enable(t);
  assert.equal(localGhostEnabled(), true);
  assert.equal(localGhostEnabled({ ...config, clientBuild: 3862672 }), false);
  assert.equal(localGhostEnabled({ ...config, microservicesPublicBaseUrl: "https://example.invalid/" }), false);
  assert.equal(localGhostEnabled(config, { EVEJS_FRONTIER_LOCAL_GHOST_PROTOCOL: "1" }), false);
  for (const other of [{ localPort: 26103 }, { remoteAddress: "192.0.2.3" }, { localAddress: "0.0.0.0" }]) {
    assert.equal(request(key, "Get", other).value.length, 0);
  }
  const unrelated = part(identifier("client_api_allow_external_programs"));
  assert.equal(request(unrelated).value.length, 0);
  assert.equal(request(Buffer.from([10, 9, 1])).code, 400);
  assert.deepEqual(request(Buffer.concat([unrelated, key, key])), { code: 200, value: answer });
  assert.deepEqual(request(Buffer.alloc(0), "GetAll"), { code: 200, value: answer });
});

test("only the local user's exact terms response is remembered for this connection", t => {
  const service = new ExternalProgramTermsService();
  const session = { userid: 123, compatibilityProfile: "frontier", socket: { remoteAddress: loopback } };
  const other = { ...session };
  const get = who => unwrapMarshalValue(service.callMethod("GetTerms", [], who));
  const accept = (args, who = session) => unwrapMarshalValue(service.callMethod("AcceptTerms", args, who));
  const locked = { required: true, acceptance: null };
  registry.register(session);
  t.after(() => { registry.unregister(session); registry.unregister(other); });
  assert.deepEqual(accept([1]), locked);
  enable(t);
  assert.deepEqual(get(session), locked);
  assert.deepEqual(accept([1], other), locked);
  registry.register(other);
  for (const args of [[], [true], ["1"], [0], [2], [1, 2]]) assert.deepEqual(accept(args), locked);
  const approved = accept([1]);
  assert.equal(approved.required, true);
  assert.equal(approved.acceptance.version, 1);
  assert.ok(Number.isFinite(Date.parse(approved.acceptance.accepted_at)));
  assert.deepEqual(get(session), approved);
  assert.deepEqual(accept([1]), approved);
  assert.deepEqual(get(other), locked);
  session.userid++;
  assert.deepEqual(get(session), locked);
  session.socket.remoteAddress = "192.0.2.99";
  assert.deepEqual(accept([1]), locked);
  registry.unregister(other);
  assert.deepEqual(accept([1], other), locked);
});
