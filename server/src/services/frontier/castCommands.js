"use strict";

const store = require("../inventory/itemStore");
const { seedAssembly } = require("./assemblyRuntime");
const { ASSEMBLY_TYPE_ID, getAssemblyTemplate } = require("./creationStaticData");
const { readCreationState, customInfoWithCreationState, CREATION_FITTING_FLAG_ID } = require("./creationRuntime");
const { pilotFor, ensureFree, fittingFor } = require("./castFitting");
const { heading } = require("./castSpace");
const { LY, TESTBED } = require("./castMath");
const casts = require("./castRuntime");
const { resolveSolarSystemByName } = require("../chat/solarSystemRegistry");
const { getSolarSystemByID } = require("../../space/worldData");

const help = ".cast status | testbed | board | hop METRES | site ID | plot SYSTEM | commit | abort | clear | return";
const messages = {
  RefuseNoCastingVector: "An online Torchlighter and linked Cast Torches on the QA Testbed are required.",
  RefuseNoGenerator: "No online generator with compatible fuel.",
  RefuseNoPlot: "Plot a route first.",
  RefuseSameSystem: "Already in that system.",
  RefuseAlreadyCasting: "Ship busy. Finish or abort the current flight first.",
  RefuseNeedsDistance: "Choose a finite hop of at least 1 km and at most 25 AU.",
  RefuseNotASite: "Unknown destination or unsafe landing.",
  RefuseAtSite: "Already at that site.",
  RefuseOverCapacity: "Payload exceeds the field mass limit.",
  RefuseFuel: "Insufficient fuel.",
  RefuseCapacitors: "Insufficient capacitor charge or torch rating.",
  RefuseWall: "Insufficient spare generator power.",
  RefuseSettling: "Recovering from the previous cast. Check .cast status.",
  CastCommitted: "Already committed. Abort is available during charge only.",
};

function testbedInfo(ship) {
  if (ship?.typeID !== ASSEMBLY_TYPE_ID) return null;
  try {
    const info = JSON.parse(ship.customInfo || "{}").evejsCastTestbed;
    return Number.isSafeInteger(info?.originalShipID) && info.originalShipID > 0 ? info : null;
  } catch { return null; }
}

function location(ship) {
  return (getSolarSystemByID(ship.locationID)?.solarSystemName || "location " + ship.locationID) +
    " (ship " + ship.itemID + ")";
}

function spawn(pilot, ship) {
  if (pilot.scene.getEntityByID(ship.itemID)) return true;
  return require("../../space/runtime").spawnDynamicInventoryEntity(pilot.systemID, ship.itemID,
    { broadcastOptions: { bypassTickPresentationBatch: true } })?.success;
}

function shipCommand(pilot, action) {
  const { session, ship, characterID, systemID } = pilot;
  ensureFree(pilot);
  if (casts.current(pilot)?.phase) return messages.RefuseAlreadyCasting;
  if (ship.typeID === store.CAPSULE_TYPE_ID) return "Board an Assembly first.";
  const testbed = store.getCharacterShipItems(characterID).find(row => testbedInfo(row));
  if (action === "testbed") {
    if (readCreationState(ship)?.templateID === TESTBED) return "Already using the QA Testbed. Try .cast status.";
    if (testbed) return "Existing Cast Testbed in " + location(testbed) + ". Use .cast board when nearby.";
    const template = getAssemblyTemplate(TESTBED);
    if (!template?.composition) return "QA Testbed geometry unavailable. Check generated build data.";
    const { buildStoppedSpawnStateNearEntity } = require("../ship/spaceShipSwapRuntime");
    const result = store.createSpaceItemForCharacter(characterID, systemID, ASSEMBLY_TYPE_ID, {
      ...buildStoppedSpawnStateNearEntity(pilot.entity, 1000), itemName: "Cast Testbed",
      customInfo: JSON.stringify({ evejsCastTestbed: { originalShipID: ship.itemID } }),
    });
    if (!result.success || !result.data) return "Cast Testbed could not be created.";
    const seeded = seedAssembly(result.data, template, store, CREATION_FITTING_FLAG_ID,
      customInfoWithCreationState);
    if (!seeded.success) {
      store.removeInventoryItem(result.data.itemID, { removeContents: true });
      return "Cast Testbed fitting failed.";
    }
    if (!spawn(pilot, seeded.data.item)) return "Cast Testbed parked. Retry with .cast board.";
    return "Cast Testbed parked 1 km ahead. Use .cast board to switch. Your ship stays here.";
  }
  if (!testbed) return "Create a separate test ship with .cast testbed.";
  const original = store.findShipItemById(testbedInfo(testbed).originalShipID);
  if (!original || original.ownerID !== characterID) return "Original ship unavailable.";
  const returning = action === "return";
  const expected = returning ? testbed : original;
  const target = returning ? original : testbed;
  if (ship.itemID === target.itemID) return "Already aboard " + target.itemName + ".";
  if (ship.itemID !== expected.itemID) return "Board " + expected.itemName + " first.";
  if (target.locationID !== systemID || !target.spaceState) return "Ship parked in " + location(target) + ".";
  if (!spawn(pilot, target)) return "Parked ship unavailable.";
  // A normal boarding operation leaves the old hull, fittings and cargo on grid.
  const result = require("../../space/transitions").boardSpaceShip(session, target.itemID);
  if (!result.success) return "Boarding failed (" + result.errorMsg + "). Approach " + location(target) + ".";
  return "Aboard " + target.itemName + ". " + ship.itemName + " parked in " + location(ship) + ".";
}

function status(pilot) {
  const flight = casts.current(pilot);
  const state = readCreationState(pilot.ship);
  if (state?.templateID !== TESTBED) {
    return "Local casting uses a separate QA Testbed. Use .cast testbed, then .cast board. Your ship stays parked.";
  }
  const fit = fittingFor(pilot);
  return "Cast " + (flight?.phase || (flight ? "plotted" : "idle")) + " / " +
    fit.field.count + " torches / " + fit.charge.toFixed(1) + " MJ / " + fit.fuel.toFixed(1) +
    " kg available / " + fit.spare.toFixed(1) + " MW spare / recovery " + Math.ceil(fit.settle) +
    " s. " + help;
}

function castCommand(session, text) {
  const [action, ...rest] = text.trim().toLowerCase().split(/\s+/);
  const argument = rest.join(" ");
  if (action === "help") return help;
  if (!session?._space) return "Enter space first. " + help;
  try {
    const pilot = pilotFor(session);
    if (!action || action === "status") return status(pilot);
    if (["testbed", "board", "return", "clear", "commit", "abort"].includes(action) && argument) return help;
    if (["testbed", "board", "return"].includes(action)) return shipCommand(pilot, action);
    if (action === "abort") return casts.abort(session) ? "Charge aborted. No fuel spent." : "No charge in progress.";
    if (action === "clear") return casts.unplot(session) ? "Plot cleared." : "No pending plot.";
    if (action === "commit") {
      const start = casts.commit(session);
      return "Charging for " + start.charge_s.toFixed(1) + " s. Use .cast abort during charge.";
    }
    let target;
    if (action === "plot" && argument) {
      const system = resolveSolarSystemByName(argument)?.match;
      if (!system) return "Unknown or ambiguous system.";
      target = { kind: "system", id: system.solarSystemID };
    } else if (action === "hop" && argument) {
      target = { kind: "hop", distance: Number(argument), aim: heading(pilot.entity) };
    } else if (action === "site" && /^\d+$/.test(argument)) {
      target = { kind: "site", id: Number(argument) };
    } else return help;
    const { plot, reason, journey } = casts.plot(session, target);
    const q = plot.quote;
    const distance = journey.between ? (journey.distance / LY).toFixed(3) + " ly" :
      (journey.distance / 1000).toFixed(1) + " km";
    return "Local plot " + distance + " / " + q.charge_need.toFixed(2) + " MJ / " +
      q.fuel_kg.toFixed(2) + " kg / " + (reason ? messages[reason] : "Ready. Use .cast commit.");
  } catch (error) {
    const reason = error.machoErrorResponse?.payload?.header?.[1]?.[0];
    if (reason) return messages[reason] || "Cast refused.";
    throw error;
  }
}

module.exports = { castCommand };
