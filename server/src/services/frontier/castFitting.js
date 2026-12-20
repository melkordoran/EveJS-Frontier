"use strict";

const { localCycle8Enabled, localAccountSession } = require("./localCycle8");
const { activeLocalSession } = require("../chat/frontierLocalChat");
const { throwWrappedUserError: refuse } = require("../../common/machoErrors");
const store = require("../inventory/itemStore");
const { getAssemblyTemplate } = require("./creationStaticData");
const { assemblyResources, simulateAssemblyPower, validateAssemblyInventory } = require("./assemblyRuntime");
const { readCreationState, customInfoWithCreationState, CREATION_FITTING_FLAG_ID,
  isCreationModuleOnline } = require("./creationRuntime");
const { TESTBED, FUEL, CONTROLLER, TORCH, fieldFor } = require("./castMath");
const { getTypeAttributeValue } = require("../fitting/liveFittingState");

function pilotFor(session) {
  const id = session?.characterID;
  if (!localCycle8Enabled() || !localAccountSession(session) || !activeLocalSession(session, id) ||
      !session._space || session.stationid || session.structureid) refuse("RefuseNoCastingVector");
  const scene = require("../../space/runtime").getSceneForSession(session);
  const entity = scene?.getShipEntityForSession(session);
  const ship = store.findShipItemById(session._space.shipID);
  if (!entity || !ship || entity.itemID !== ship.itemID || entity.session !== session ||
      ship.ownerID !== id || ship.locationID !== scene.systemID ||
      session._space.systemID !== scene.systemID || ship.conditionState?.incapacitated ||
      store.getActiveShipItem(id)?.itemID !== ship.itemID) refuse("RefuseNoCastingVector");
  return { session, scene, entity, ship, systemID: scene.systemID, characterID: id };
}

function ensureFree({ entity, session }) {
  if (entity.mode === "WARP" || entity.pendingWarp || entity.warpState || entity.pendingDock ||
      session._transitionState || require("../../space/runtime").isPilotWarpLandingPending(session)) {
    refuse("RefuseAlreadyCasting");
  }
}

function powerFor(pilot) {
  const { ship, entity } = pilot;
  const state = readCreationState(ship);
  const template = state?.version === 2 && getAssemblyTemplate(state.templateID);
  if (!template || !validateAssemblyInventory(ship, template, state, store.findItemById,
    CREATION_FITTING_FLAG_ID)) return null;
  const online = state.modules.filter(m => !state.poweredOff &&
    isCreationModuleOnline(store.findItemById(m.itemID)));
  const power = simulateAssemblyPower(state, online.map(m => m.itemID));
  const spare = Math.max(0, power.supply_ceiling - Object.values(power.grants).reduce((a, b) => a + b, 0));
  const active = online.filter(m => !power.shed[m.itemID]);
  const resources = assemblyResources(state, entity.capacitorChargeRatio);
  const tanks = resources.tanks.filter(t => t.fuelTypeID === FUEL);
  const fuel = tanks.reduce((sum, t) => sum + t.fuel, 0);
  const generators = active.filter(m => [98997, 95318].includes(m.typeID) && fuel > 0);
  const settle = Math.max(0, ((state.castReadyAt || 0) - Date.now()) / 1000);
  return { state, template, active, generators, spare, resources, fuel, tanks, settle };
}

// Build 3869583 stores energies in MJ. Its online capacitors draw MW and
// leak a percentage of capacity per minute. The Assembly hull itself has
// rechargeRate=0, so the conventional ship recharge curve cannot refill it.
// The testbed has identical banks. Project a common ratio only while all
// banks are connected, as in fittingFor. Idle generator fuel burn is not
// simulated. A powered-down or dry ship cannot refill.
function rechargeFor(power) {
  if (power?.state.templateID !== TESTBED || !power.generators.length ||
      !power.resources.energyCapacity || power.resources.energy >= power.resources.energyCapacity) return null;
  const banks = Object.keys(power.resources.charges).map(id =>
    power.active.find(m => m.itemID === Number(id)));
  if (!banks.length || !banks.every(b => b?.typeID === 95325)) return null;
  const attr = name => getTypeAttributeValue(banks[0].typeID, name);
  const intake = Math.min(power.spare / banks.length, attr("chargePowerDraw"));
  const leak = attr("energyCapacity") * attr("capacitorSelfDischarge") / 6000;
  const perBank = intake - leak;
  if (!(perBank > 0) || !Number.isFinite(perBank)) return null;
  return { total: perBank * banks.length, perBank };
}

function fittingFor(pilot, controllerID) {
  const power = powerFor(pilot);
  if (power?.state.templateID !== TESTBED) refuse("RefuseNoCastingVector");
  const { state, template, active, resources, generators } = power;
  const ids = state.templateModuleIDs;
  const controller = active.find(m => m.typeID === CONTROLLER && m.itemID === ids?.[31]);
  if (!controller || (controllerID != null && controllerID !== controller.itemID)) {
    refuse("RefuseNoCastingVector");
  }
  const links = state.links.filter(([from, , kind]) => from === controller.itemID && kind === 19);
  const slots = [49, 50, 51].filter(slot => {
    const id = ids[slot];
    if (!active.some(m => m.itemID === id && m.typeID === TORCH) ||
        !links.some(([, to]) => to === id)) return false;
    const mount = template.modules[slot];
    const p = state.interiorPlacements.find(row => row.itemID === id);
    return p && p.partID === state.sectionIDs[mount.part_id] &&
      ["x", "y", "z"].every((axis, i) =>
        p[axis] === mount.position[i] && p.rotation[axis] === mount.rotation[i]);
  });
  const field = fieldFor(slots);
  if (!field) refuse("RefuseNoCastingVector");
  // Charge is projected to the whole ship as a ratio by the Assembly runtime.
  // A disconnected bank would make that projection ambiguous.
  if (!resources.energyCapacity || Object.keys(resources.charges).some(id =>
    !active.some(m => m.itemID === Number(id)))) refuse("RefuseCapacitors");
  const items = store.listContainerItems(null, pilot.ship.itemID);
  const mass = items.reduce((sum, row) => sum + (row.mass || 0) * Math.max(1, row.quantity || 1),
    resources.fuel);
  if (!(mass > resources.fuel)) refuse("RefuseOverCapacity");
  const generator = generators.find(m => m.typeID === 98997) || generators[0];
  const signature = JSON.stringify([controller.itemID, slots.map(slot => ids[slot]),
    active.map(m => m.itemID), generator?.itemID, mass, power.fuel]);
  return { ...power, controller: controller.itemID, mass, field, charge: resources.energy,
    capacity: resources.energyCapacity, generator: generator?.typeID, signature };
}

// Debit at departure. Only mutate the pilot's ship and the matching scene
// entity. A rejected move must not use fuel or start the recovery timer.
function payAndMove(pilot, fit, quote, move) {
  const { entity, ship } = pilot;
  const state = fit.state;
  const ratio = (fit.charge - quote.charge_need) / fit.capacity;
  if (!quote.castable || !(ratio >= 0 && ratio <= 1)) refuse("RefuseCapacitors");
  let remaining = quote.fuel_kg;
  for (const tank of fit.tanks) {
    const amount = Math.min(remaining, tank.fuel);
    state.stores[tank.itemID].fuel -= amount;
    remaining -= amount;
  }
  if (remaining > 1e-7) refuse("RefuseFuel");
  state.castReadyAt = Date.now() + Math.ceil(quote.wait_s * 1000);
  const resources = assemblyResources(state, ratio);
  for (const [id, energy] of Object.entries(resources.charges)) state.stores[id].energy = energy;
  const previous = { customInfo: ship.customInfo, charge: ship.conditionState.charge,
    fuelCharge: ship.conditionState.fuelCharge };
  const oldRatio = entity.capacitorChargeRatio, oldCondition = entity.conditionState;
  function write({ customInfo, charge, fuelCharge }) {
    const result = store.updateShipItem(ship.itemID, current => ({
      ...current, customInfo, conditionState: { ...current.conditionState, charge, fuelCharge },
    }));
    if (!result.success) throw new Error("Cast resource update failed " + result.errorMsg);
  }
  const changes = { charge: ratio, fuelCharge: resources.fuel };
  write({ ...changes, customInfo: customInfoWithCreationState(ship, state) });
  entity.conditionState = { ...oldCondition, ...changes };
  entity.capacitorChargeRatio = ratio;
  try {
    const result = move();
    if (!result?.success) throw new Error("Cast movement failed " + result?.errorMsg);
    return result;
  } catch (error) {
    entity.conditionState = oldCondition;
    entity.capacitorChargeRatio = oldRatio;
    write(previous);
    throw error;
  }
}

module.exports = { pilotFor, ensureFree, powerFor, rechargeFor, fittingFor, payAndMove };
