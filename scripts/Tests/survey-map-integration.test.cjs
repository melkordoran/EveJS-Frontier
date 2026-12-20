"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const path = require("node:path");

assert.equal(process.env.EVEJS_TEST_STORE_ISOLATED, "1", "Use npm run test:frontier-map -- --build BUILD");
assert.equal(path.dirname(process.env.EVEJS_GAMESTORE_DATA_DIR), process.env.EVEJS_TEST_STORE_ROOT);
const { getObservedUniverse } = require("../../server/src/services/frontier/surveyStore");
const { snapshot, find } = getObservedUniverse();
const { localMap } = snapshot;
const world = require("../../server/src/space/worldData");
const { resolveSolarSystemByName } = require("../../server/src/services/chat/solarSystemRegistry");
const runtime = require("../../server/src/space/runtime");
const transitions = require("../../server/src/space/transitions");
const { executeChatCommand } = require("../../server/src/services/chat/chatCommands");
const CharService = require("../../server/src/services/character/charService");
const { getCharacterRecord, applyCharacterToSession } = require("../../server/src/services/character/characterState");
const { getActiveShipItem } = require("../../server/src/services/inventory/itemStore");
const registry = require("../../server/src/services/chat/sessionRegistry");

test("the full map, names, measured bodies and gate directions agree with the snapshot", () => {
  assert.equal(world.getSolarSystems().length, localMap.counts.playable);
  const positions = new Set();
  for (const s of snapshot.systems) {
    const system = world.getSolarSystemByID(s.id);
    assert.equal(system.solarSystemName, s.name + " (local)");
    assert.equal(resolveSolarSystemByName(s.name).match.solarSystemID, s.id);
    assert.equal(resolveSolarSystemByName(String(s.id)).match.solarSystemID, s.id);
    positions.add(JSON.stringify(system.position));
    const destinations = world.getStargatesForSystem(s.id).filter(g => !g.arrivalOnly);
    assert.deepEqual(destinations.map(g => g.destinationSolarSystemID).sort(),
      snapshot.legs.filter(l => l.from === s.id).map(l => l.to).sort());
    for (const gate of destinations) {
      const target = world.getStargateByID(gate.destinationID);
      assert.equal(target.solarSystemID, gate.destinationSolarSystemID);
      assert.equal(target.destinationID, target.arrivalOnly ? 0 : gate.itemID);
    }
    const spawn = transitions.buildSolarSystemSpawnState(s.id);
    assert.ok(spawn && Object.values(spawn.position).every(Number.isFinite));
    for (const body of [...world.getCelestialsForSystem(s.id), ...world.getStargatesForSystem(s.id)]) {
      const distance = Math.hypot(...["x", "y", "z"].map(key => spawn.position[key] - body.position[key]));
      assert.ok(distance > body.radius + 500, "Unsafe spawn " + s.name + " at " + body.itemName);
    }
  }
  assert.equal(positions.size, snapshot.counts.systems);
  for (const mark of localMap.placements) {
    const actual = world.getCelestialByID(mark.itemId) || world.getStargateByID(mark.itemId);
    const original = find(mark.systemId).landmarks.find(m => m.name === mark.name);
    assert.equal(actual.measured, true);
    assert.equal(actual.localID, original.itemId == null);
    assert.deepEqual(Object.values(actual.position), original.positionM);
  }
});

test("a disposable pilot can use Keeper's .solar to visit every system and return", t => {
  const userid = 990003667;
  const id = new CharService().Handle_CreateCharacterInSpace(["Survey Test Pilot", 1], { userid });
  const session = {
    userid, clientID: 990003666, compatibilityProfile: "frontier",
    socket: { remoteAddress: "127.0.0.1", destroyed: false },
    sendNotification() {}, sendSessionChange() {}, sendAttributeChange() {},
  };
  registry.register(session);
  t.after(() => {
    if (session._space) runtime.detachSession(session, { broadcast: false });
    registry.unregister(session);
  });
  assert.equal(applyCharacterToSession(session, id, { emitNotifications: false }).success, true);
  // Fresh characters begin docked. Exercise the dock-to-space path first.
  assert.ok(session.stationid);
  const ship = getActiveShipItem(id).itemID;
  const run = text => executeChatCommand(session, text, null, { emitChatFeedback: false }).message;
  assert.match(run(".survey"), /Generated map/);
  function verify(sid) {
    const s = world.getSolarSystemByID(sid);
    const record = getCharacterRecord(id);
    const item = getActiveShipItem(id);
    assert.equal(record.solarSystemID, sid);
    assert.equal(record.regionID, s.regionID);
    assert.equal(record.constellationID, s.constellationID);
    assert.equal(session.solarsystemid2, sid);
    assert.equal(session._space.systemID, sid);
    assert.equal(session._space.shipID, ship);
    assert.equal(item.itemID, ship);
    assert.equal(item.locationID, sid);
    assert.equal(item.spaceState.systemID, sid);
    assert.equal(runtime.getSceneForSession(session).systemID, sid);
  }
  for (const s of snapshot.systems) {
    assert.match(run(".solar " + s.name), /Teleported to .*Generated map/);
    verify(s.id);
  }
  const origin = find(snapshot.origins[0].id);
  assert.match(run(".solar " + origin.id), /Teleported to /);
  verify(origin.id);
  runtime.detachSession(session, { broadcast: false });
  assert.equal(transitions.restoreSpaceSession(session), true);
  verify(origin.id);
  assert.match(run(".solar MissingSystem999"), /not found/);
  verify(origin.id);
  assert.match(run(".solar Sandbox Dusk"), /Teleported to Sandbox Dusk/);
  verify(30000190);
  assert.match(run(".tr me " + origin.name), /Transported me/);
  verify(origin.id);
  assert.match(run(".solar Sandbox Dawn"), /Teleported to Sandbox Dawn/);
  verify(30000189);
});

if (process.env.EVEJS_CLIENT_BUILD === "3869583") require("./casting-integration.cjs");
