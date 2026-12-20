"use strict";

const { findItemById } = require("../inventory/itemStore");
const { isCreationModuleOnline } = require("./creationRuntime");
const {
  ABILITY_ACTIVATE_EFFECT, ABILITY_DEACTIVATE_EFFECT, registerCreationAbilityHandler,
} = require("./creationAbilityRuntime");

const CONTROLLER = 98613;
const LAMP = 98614;
const LIGHT_LINK = 14;

function activeCreation(session, shipID) {
  if (!session?._space) return {};
  const scene = require("../../space/runtime").getSceneForSession(session);
  const ship = scene?.getShipEntityForSession(session);
  return ship?.itemID === shipID ? { scene, ship } : {};
}

// A switch has no cycle to finish. Finalize at the action's simulation
// time instead of waiting for the generic module duration fallback.
function switchOff(scene, session, id, reason) {
  return scene.finalizeGenericModuleDeactivation(session, id, {
    reason, nowMs: scene.getCurrentSimTimeMs(),
  });
}

// Derive lamp state from the live effect and the fitted links. The light
// on a second controller and other powered exterior mounts are independent.
function refreshHeadlights(session, shipID, state) {
  const { scene, ship } = activeCreation(session, shipID);
  if (!ship?.composition?.hardpoints) return;
  const lit = new Set();
  for (const { itemID, typeID } of state.modules) {
    if (typeID !== CONTROLLER || ship.activeModuleEffects?.get(itemID)?.effectID !== 13102) continue;
    if (state.poweredOff || !isCreationModuleOnline(findItemById(itemID))) {
      switchOff(scene, session, itemID, "offline");
      continue;
    }
    for (const [output, input, kind] of state.links) {
      if (output === itemID && kind === LIGHT_LINK) lit.add(input);
    }
  }
  let changed = false;
  for (const mount of ship.composition.hardpoints) {
    if (mount.attached_type_id !== LAMP || mount.hardpoint_type !== "headlight") continue;
    const online = !state.poweredOff && isCreationModuleOnline(findItemById(mount.attached_item_id));
    const on = online && lit.has(mount.attached_item_id);
    if (mount.lit === on && mount.online === online) continue;
    mount.lit = on;
    mount.online = online;
    changed = true;
  }
  if (changed) {
    scene.broadcastSlimItemChanges([ship]);
    scene.flushDirectDestinyNotificationBatchIfIdle();
  }
}

function execute({ session, creationItem, creationState, moduleItemID, characterID, ability }) {
  const { scene, ship } = activeCreation(session, creationItem.itemID);
  const item = findItemById(moduleItemID);
  if (!ship || !creationState.templateID || item?.typeID !== CONTROLLER ||
      item.locationID !== ship.itemID || item.ownerID !== characterID) {
    return { success: false, errorMsg: "HEADLIGHT_CONTROLLER_UNAVAILABLE" };
  }
  const enable = ability === ABILITY_ACTIVATE_EFFECT;
  if (enable && (creationState.poweredOff || !isCreationModuleOnline(item))) {
    return { success: false, errorMsg: "MODULE_NOT_ONLINE" };
  }
  const active = ship.activeModuleEffects?.get(moduleItemID);
  if (active && active.effectID !== 13102) return { success: false, errorMsg: "MODULE_BUSY" };
  if (enable !== Boolean(active)) {
    // Like the other Creation online reads, a new module without an
    // explicit online override defaults to online. Repeat until switched off.
    const result = enable
      ? scene.activateGenericModule(session, {
          ...item, moduleState: { ...item.moduleState, online: true },
        }, "headlightsOn", { repeat: -1 })
      : switchOff(scene, session, moduleItemID, "manual");
    if (!result.success) return result;
  }
  refreshHeadlights(session, ship.itemID, creationState);
  return { success: true, data: { serverTime: session._space.simFileTime } };
}

function registerHeadlightHandlers() {
  for (const action of [ABILITY_ACTIVATE_EFFECT, ABILITY_DEACTIVATE_EFFECT]) {
    registerCreationAbilityHandler("headlight_controller", action, { execute });
  }
}

module.exports = { registerHeadlightHandlers, refreshHeadlights };
