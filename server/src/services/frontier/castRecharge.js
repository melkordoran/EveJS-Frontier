"use strict";

// The sandbox's Assembly network predicts a store from quantity, rate and
// simulation time. Use the same rate for the server ledger and the client.
// Persist periodically while flying, with no wall-clock credit on re-login.
const log = require("../../utils/logger");
const store = require("../inventory/itemStore");
const { ASSEMBLY_TYPE_ID } = require("./creationStaticData");
const { customInfoWithCreationState } = require("./creationRuntime");
const { localCycle8Enabled, localAccountSession } = require("./localCycle8");
const { powerFor, rechargeFor } = require("./castFitting");
const { TESTBED } = require("./castMath");

function runningPower(session, entity, ship) {
  if (!entity || ship?.typeID !== ASSEMBLY_TYPE_ID || entity.itemID !== ship.itemID ||
      entity.session !== session || session?._space?.shipID !== ship.itemID ||
      session._space.systemID !== ship.locationID || session.characterID !== ship.ownerID ||
      ship.conditionState?.incapacitated || !localCycle8Enabled() || !localAccountSession(session)) return null;
  return powerFor({ ship, entity });
}

function networkRate(session, entity, ship, state) {
  if (state?.templateID !== TESTBED || !(entity?.capacitorChargeRatio < 1)) return 0;
  return rechargeFor(runningPower(session, entity, ship))?.perBank || 0;
}

function notifyNetwork(session, shipID) {
  if (typeof session?.sendNotification !== "function") return;
  try {
    const CreationService = require("./creationService");
    const network = new CreationService().Handle_get_creation_network([shipID], session);
    session.sendNotification("OnCreationNetwork", "clientID", [shipID, network]);
  } catch (error) {
    log.warn("[cast] Unable to refresh Assembly network: " + error.message);
  }
}

function advanceCharge(entity, seconds) {
  const { session, itemID } = entity;
  const ship = store.findShipItemById(itemID);
  const power = runningPower(session, entity, ship);
  const refill = rechargeFor(power);
  if (!refill || !Number.isFinite(seconds) || seconds <= 0) return false;
  const { resources, state } = power;
  const ratio = Math.min(1, (resources.energy + refill.total * seconds) / resources.energyCapacity);
  const banks = Object.keys(resources.charges);
  for (const id of banks) state.stores[id].energy = resources.energyCapacity * ratio / banks.length;
  const result = store.updateShipItem(itemID, current => ({
    ...current, customInfo: customInfoWithCreationState(current, state),
    conditionState: { ...current.conditionState, charge: ratio },
  }));
  if (!result.success) return false;
  entity.capacitorChargeRatio = ratio;
  entity.conditionState = { ...entity.conditionState, charge: ratio };
  if (ratio === 1) notifyNetwork(session, itemID);
  return true;
}

// Avoid inventory reads on every 100 ms space tick. A new scene entity
// starts with no accumulated time, even after an inter-system cast.
function tickCharge(entity, seconds) {
  if (entity.typeID !== ASSEMBLY_TYPE_ID || !(entity.capacitorChargeRatio < 1) ||
      !Number.isFinite(seconds) || seconds <= 0) return;
  const elapsed = (entity._assemblyChargeSeconds || 0) + seconds;
  if (elapsed < 0.5) {
    entity._assemblyChargeSeconds = elapsed;
    return;
  }
  entity._assemblyChargeSeconds = 0;
  try {
    advanceCharge(entity, elapsed);
  } catch (error) {
    log.warn("[cast] Unable to update Assembly charge: " + error.message);
  }
}

module.exports = { advanceCharge, tickCharge, networkRate, notifyNetwork };
