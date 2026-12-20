"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

assert.equal(process.env.EVEJS_TEST_STORE_ISOLATED, "1", "Use the isolated survey-map runner");
const srv = "../../server/src/";
const services = srv + "services/";
const frontier = services + "frontier/";
const CharService = require(services + "character/charService");
const { applyCharacterToSession } = require(services + "character/characterState");
const { executeChatCommand } = require(services + "chat/chatCommands");
const registry = require(services + "chat/sessionRegistry");
const store = require(services + "inventory/itemStore");
const runtime = require(srv + "space/runtime");
const { readCreationState } = require(frontier + "creationRuntime");
const { pilotFor, fittingFor } = require(frontier + "castFitting");
const { unwrapMarshalValue: plain } = require(services + "_shared/serviceHelpers");
const CastMgr = require(frontier + "castMgrService");
const { marshalEncode, marshalDecodeExact } = require(srv + "network/tcp/utils/marshal");

let serial = 0;
function setup(t) {
  const index = serial++;
  const userid = 990003668 + 2 * index, events = [];
  const name = ["Cast Pilot", "Cast Return", "Cast Recovery", "Cast Changes"][index];
  const id = new CharService().Handle_CreateCharacterInSpace([name, 1], { userid });
  const session = {
    userid, clientID: userid + 1, compatibilityProfile: "frontier",
    socket: { remoteAddress: "127.0.0.1", destroyed: false },
    sendNotification(name, scope, args) { if (/^On(Cast|CreationNetwork)/.test(name)) events.push([name, args]); },
    sendSessionChange() {}, sendAttributeChange() {},
  };
  registry.register(session);
  t.after(() => {
    if (session._space) runtime.detachSession(session, { broadcast: false });
    registry.unregister(session);
  });
  assert.ok(applyCharacterToSession(session, id, { emitNotifications: false }).success);
  const run = text => executeChatCommand(session, text, null, { emitChatFeedback: false }).message;
  const mgr = new CastMgr();
  const rpc = (name, ...args) => {
    const response = mgr.callMethod(name, args, session);
    marshalDecodeExact(marshalEncode(response));
    return plain(response);
  };
  assert.match(run(".solar Sandbox Dawn"), /Teleported to Sandbox Dawn/);
  runtime.markBeyonceBound(session);
  assert.ok(runtime.ensureInitialBallpark(session));
  return { session, id, run, events, rpc };
}

test("onboard casting on the local map keeps the pilot's original ship", t => {
  const { session, id, run, events, rpc } = setup(t);
  const original = store.getActiveShipItem(id).itemID;
  assert.match(run(".cast status"), /separate/);
  assert.match(run(".cast testbed"), /parked 1 km/);
  assert.match(run(".cast testbed"), /Existing/);
  assert.equal(store.getActiveShipItem(id).itemID, original);
  assert.match(run(".cast board"), /Aboard Cast Testbed/);
  const shipID = store.getActiveShipItem(id).itemID;
  assert.notEqual(shipID, original);
  assert.equal(readCreationState(store.findShipItemById(shipID)).templateID, 29);
  assert.equal(store.findItemById(original).ownerID, id);
  assert.match(run(".cast status"), /3 torches/);
  const fit = fittingFor(pilotFor(session));
  assert.equal(fit.capacity, 200);
  assert.equal(fit.charge, 200);
  assert.equal(fit.fuel, 168750);
  assert.equal(fit.generator, 98997);
  assert.ok(fit.mass > 6607176);
  assert.ok(fit.spare > 100);
  assert.equal(rpc("cast_state").running.length, 7);
  assert.equal(rpc("route", 30000189, 30000190).length, 2);
  assert.equal(rpc("route", 30000189, 999999), null);
  assert.equal(rpc("system_inputs", 30000189)[2], 1.98847e30);
  const sites = rpc("sites");
  assert.ok(sites.length > 0);
  assert.ok(sites.every(([,distance,dir]) => distance > 0 && Math.abs(Math.hypot(...dir) - 1) < 1e-9));
  const refusal = message => error => error.machoErrorResponse?.payload?.header?.[1]?.[0] === message;
  assert.throws(() => rpc("plot_system", 30000189), refusal("RefuseSameSystem"));
  assert.throws(() => rpc("plot_system", 30000190, original), refusal("RefuseNoCastingVector"));
  assert.throws(() => rpc("plot_hop", 1e9, [0, 0, 0]), refusal("RefuseNeedsDistance"));
  assert.throws(() => rpc("plot_site", 12345), refusal("RefuseNotASite"));
  assert.equal(rpc("plotted"), null);
  assert.throws(() => rpc("commit_plot"), refusal("RefuseNoPlot"));
  assert.match(run(".cast return"), /Aboard/);
  assert.equal(store.getActiveShipItem(id).itemID, original);
  assert.match(run(".cast board"), /Aboard Cast Testbed/);
  assert.equal(store.getActiveShipItem(id).itemID, shipID);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const tick = seconds => t.mock.timers.tick(Math.ceil(seconds * 1000) + 1);
  const current = () => fittingFor(pilotFor(session));
  const resources = () => JSON.stringify(readCreationState(store.findItemById(shipID)).stores);
  const baseline = resources();
  assert.match(run(".cast hop 1000000"), /Ready/);
  const planned = rpc("plotted");
  assert.ok(planned.quote.castable);
  assert.match(run(".cast commit"), /Charging/);
  assert.equal(rpc("charging"), true);
  assert.throws(() => rpc("commit_plot"), refusal("RefuseAlreadyCasting"));
  assert.throws(() => rpc("plot_system", 30000190), refusal("RefuseAlreadyCasting"));
  assert.match(run(".cast abort"), /aborted/);
  tick(100);
  assert.equal(resources(), baseline);
  assert.equal(rpc("charging"), false);
  assert.equal(rpc("plotted"), null);
  assert.match(run(".cast plot F5K|221"), /Insufficient/);
  assert.equal(rpc("plotted").quote.castable, false);
  assert.match(run(".cast commit"), /Insufficient/);
  assert.match(run(".cast clear"), /cleared/);
  assert.equal(resources(), baseline);
  const location = () => pilotFor(session).entity.position;
  const position = { ...location() };
  const before = current();
  events.length = 0;
  const hop = rpc("plot_hop", 1e6, [0, 0, 2], fit.controller);
  assert.ok(hop.quote.castable);
  assert.equal(hop.quote.fuel_kind, "crude");
  assert.ok(Math.abs(hop.quote.wait_s - 19.934470495989718) < 1e-7);
  assert.deepEqual(hop.direction, [0, 0, 1]);
  assert.equal(rpc("commit_plot").charge_s, hop.quote.charge_s);
  tick(hop.quote.charge_s);
  assert.throws(() => rpc("abort"), refusal("CastCommitted"));
  tick(hop.quote.timeline.formation);
  tick(hop.quote.timeline.transit);
  tick(hop.quote.timeline.landing);
  assert.deepEqual(events.filter(([name]) => name === "OnCastPhase").map(([,args]) => args[0]),
    ["charge", "formation", "transit", "landing"]);
  assert.ok(events.some(([name]) => name === "OnCastLanded"));
  assert.ok(events.some(([name]) => name === "OnCreationNetwork"));
  assert.ok(Math.abs(location().z - position.z - 1e6) < 1);
  assert.ok(Math.abs(before.fuel - current().fuel - hop.quote.fuel_kg) < 1e-6);
  assert.ok(Math.abs(before.charge - current().charge - hop.quote.charge_need) < 1e-5);
  assert.ok(rpc("cast_state").settle_left_s > 0);
  assert.match(run(".cast plot Sandbox Dusk"), /Recovering/);
  assert.match(run(".cast commit"), /Recovering/);
  tick(hop.quote.wait_s + 2);
  assert.equal(rpc("cast_state").settle_left_s, 0);
  assert.match(run(".cast plot Sandbox Dusk"), /Ready/);
  const journey = rpc("plotted").quote;
  assert.ok(Math.abs(journey.distance_m / 9460730472580800 - 0.85) < 0.01);
  const fromDawn = current();
  events.length = 0;
  rpc("commit_plot");
  for (const seconds of Object.values(journey.timeline)) tick(seconds);
  assert.equal(session._space.systemID, 30000190);
  assert.equal(store.findItemById(shipID).locationID, 30000190);
  assert.equal(store.findItemById(original).locationID, 30000189);
  assert.match(run(".cast return"), /parked in Sandbox Dawn/);
  assert.ok(events.some(([name]) => name === "OnCastJumping"));
  assert.ok(events.some(([name]) => name === "OnCastArrived"));
  assert.ok(events.some(([name]) => name === "OnCastLanded"));
  assert.ok(Math.abs(fromDawn.fuel - current().fuel - journey.fuel_kg) < 1e-5);
  assert.ok(Math.abs(fromDawn.charge - current().charge - journey.charge_need) < 1e-5);
  for (const [, args] of events) marshalDecodeExact(marshalEncode(args));

  // The stock Assembly hull has no passive recharge. Its two banks use
  // 1.85 MW each less 0.3 percent of 100 MJ per minute while online.
  const { advanceCharge, tickCharge } = require(frontier + "castRecharge");
  const creation = new (require(frontier + "creationService"))();
  const banks = () => Object.values(plain(creation.callMethod("get_creation_network", [shipID], session)).stores);
  const power = off => creation.callMethod("set_power_state", [shipID, off], session);
  const arrived = pilotFor(session).entity;
  const afterLanding = current();
  assert.equal(arrived.capacitorRechargeRate, 0);
  assert.equal(banks().length, 2);
  for (const bank of banks()) assert.ok(Math.abs(bank.rate - 1.845) < 1e-9);
  power(true);
  assert.equal(advanceCharge(arrived, 10), false);
  assert.ok(banks().every(b => b.rate === 0));
  power(false);
  assert.equal(current().charge, afterLanding.charge);
  tickCharge(arrived, 0.2);
  assert.equal(current().charge, afterLanding.charge);
  tickCharge(arrived, 0.3);
  assert.ok(Math.abs(current().charge - afterLanding.charge - 1.845) < 1e-7);
  assert.equal(advanceCharge(arrived, 80), true);
  assert.equal(current().charge, 200);
  assert.equal(current().fuel, afterLanding.fuel);
  assert.equal(store.findShipItemById(shipID).conditionState.charge, 1);
  assert.ok(banks().every(b => b.rate === 0 && b.quantity === 100));
  assert.equal(advanceCharge(arrived, 80), false);
  tick(journey.wait_s + 2);
  assert.match(run(".cast plot Sandbox Dawn"), /Ready/);
});

test("login sends the test ship's authoritative scene exactly once at bind in either request order", t => {
  const { session, run, id } = setup(t);
  assert.match(run(".cast testbed"), /parked 1 km/);
  assert.match(run(".cast board"), /Aboard Cast Testbed/);
  const { restoreSpaceSession } = require(srv + "space/transitions");
  const movement = new (require(services + "ship/beyonceService"))();
  const inventory = new (require(services + "inventory/invBrokerService"))();
  const shipID = store.getActiveShipItem(id).itemID;
  const context = { kind: "shipInventory", inventoryID: shipID };
  for (const inventoryFirst of [false, true]) {
    runtime.detachSession(session, { broadcast: false });
    assert.equal(restoreSpaceSession(session), true);
    const space = session._space;
    const updates = [];
    session.sendNotification = (name, scope, args) => {
      if (name === "DoDestinyUpdate") updates.push(marshalEncode(args));
    };
    if (inventoryFirst) inventory._primeDeferredSpaceBallparkVisuals(session, context);
    movement.callMethod("GetFormations", [], session);
    if (!inventoryFirst) inventory._primeDeferredSpaceBallparkVisuals(session, context);
    assert.equal(space.initialBallparkVisualsSent, true);
    assert.equal(space.initialStateSent, false);
    assert.ok(updates.length > 0);
    const preview = updates.length;
    movement.callMethod("OnClientSpaceReady", [], session);
    assert.equal(space.initialStateSent, false);
    movement.callMethod("MachoBindObject", [space.systemID, null], session);
    assert.equal(space.initialStateSent, true);
    assert.ok(updates.length > preview);
    const afterBind = updates.length;
    movement.callMethod("OnClientSpaceReady", [], session);
    movement.callMethod("GetFormations", [], session);
    assert.equal(updates.length, afterBind);
    assert.equal(pilotFor(session).entity.composition.sections.length, 10);
    assert.equal(fittingFor(pilotFor(session)).field.count, 3);
  }
});
