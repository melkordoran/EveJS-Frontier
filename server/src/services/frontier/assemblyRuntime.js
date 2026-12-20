"use strict";

const config = require("../../config");
const { getCreationModule } = require("./creationStaticData");
const { getTypeAttributeValue, getTypeDogmaEffects } = require("../fitting/liveFittingState");
const { readStaticTable } = require("../_shared/referenceData");

const SECTION_FLAG = 186;
const ASSEMBLY_VERSION = 2;

function sortedSlots(map) {
  return Object.entries(map).sort(([a], [b]) => Number(a) - Number(b));
}

// The offline geometry calculation uses template slots. The scene needs
// the corresponding inventory IDs, including both endpoints of each joint.
function buildAssemblyComposition(template, state, moduleItems) {
  const geometry = template?.composition;
  if (!geometry || state?.version !== ASSEMBLY_VERSION) return null;
  const items = new Map(state.modules.map((m) => [m.itemID, m]));
  const slots = new Map(sortedSlots(template.modules).map(([slot, source], index) => {
    const item = state.templateModuleIDs ? items.get(state.templateModuleIDs[slot]) : state.modules[index];
    return [Number(slot), item?.typeID === source.type_id ? item : null];
  }));
  const online = new Set(moduleItems.filter((m) => m.moduleState?.online).map((m) => m.itemID));
  const sections = state.sectionIDs;
  return {
    boardable: geometry.boardable,
    handed_to: null,
    sections: geometry.sections.map((section) => ({
      ...section, section_id: sections[section.section_id],
    })),
    joints: geometry.joints.map(([a, ca, b, cb, rotation]) =>
      [sections[a], ca, sections[b], cb, rotation]),
    hardpoints: geometry.hardpoints.flatMap((mount) => {
      const moduleItem = slots.get(mount.attached_item_id);
      if (!moduleItem || moduleItem.typeID !== mount.attached_type_id) return [];
      const powered = online.has(moduleItem.itemID);
      return [{
        ...mount, attached_item_id: moduleItem.itemID,
        ...(mount.port ? { port: [sections[mount.port[0]], mount.port[1]] } : {}),
        lit: powered && mount.lit && mount.hardpoint_type !== "headlight", online: powered,
      }];
    }),
  };
}

function fixedFuelDensity(typeID) {
  const fuelType = readStaticTable("neoTypeProperty").rows.find((type) => type._key === typeID);
  const density = fuelType?.properties.find((entry) => entry.propertyID === 4);
  if (density?.minValue !== density?.maxValue || !(density?.minValue > 0)) return null;
  return density.minValue;
}

function initialStores(template, modules) {
  const stores = {};
  const fuel = template.fuel;
  const density = fuel && fixedFuelDensity(fuel.type_id);
  for (const { itemID, typeID } of modules) {
    const energy = getTypeAttributeValue(typeID, "energyCapacity");
    const volume = getTypeAttributeValue(typeID, "FuelCapacityAdd");
    if (energy > 0) stores[itemID] = { energy };
    if (volume > 0 && fuel) {
      if (!density) {
        throw new Error("No fixed starter fuel density for this assembly");
      }
      // Local sandbox starts at the top of the template's authored range.
      stores[itemID] = { fuelTypeID: fuel.type_id, density,
        fuel: volume * density * fuel.max_fill_ratio };
    }
  }
  return stores;
}

function createAssemblyState(template, typeID, sections, modules) {
  const sectionIDs = {};
  const moduleIDs = {};
  const placements = [];
  sortedSlots(template.parts).forEach(([slot, part], index) => {
    const item = sections[index];
    if (item?.typeID !== part.type_id) throw new Error("Section inventory does not match assembly");
    sectionIDs[slot] = item.itemID;
  });
  sortedSlots(template.modules).forEach(([slot, placement], index) => {
    const item = modules[index];
    if (item?.typeID !== placement.type_id) throw new Error("Module inventory does not match assembly");
    moduleIDs[slot] = item.itemID;
    const [x, y, z] = placement.position;
    const [rx, ry, rz] = placement.rotation;
    placements.push({ itemID: item.itemID, partID: sectionIDs[placement.part_id],
      x, y, z, rotation: { x: rx, y: ry, z: rz } });
  });
  return {
    version: ASSEMBLY_VERSION, templateID: template.templateID, templateTypeID: typeID,
    poweredOff: false, sectionIDs, templateModuleIDs: moduleIDs,
    modules: modules.map(({ itemID, typeID }) => ({ itemID, typeID })),
    interiorPlacements: placements, hardpoints: [],
    links: (template.links || []).map((l) => [moduleIDs[l.output], moduleIDs[l.input], l.kind]),
    commandingModuleID: modules.find((m) => getCreationModule(m.typeID)?.behavior === "command_pod")?.itemID ?? null,
    stores: initialStores(template, modules),
  };
}

function seedAssembly(item, template, store, fittingFlag, serialize) {
  const created = [];
  const grant = (flag, entries) => {
    if (!entries.length) return [];
    const result = store.grantItemsToCharacterLocation(item.ownerID, item.itemID, flag, entries);
    if (!result.success) throw new Error(result.errorMsg);
    const items = result.data.items;
    created.push(...items);
    if (items.length !== entries.length) throw new Error("Incomplete assembly inventory");
    return items;
  };
  const plan = (slots) => sortedSlots(slots).map(([, entry]) => ({
    itemType: entry.type_id, quantity: 1, options: { individualItems: true, singleton: 1 },
  }));
  try {
    const sections = grant(SECTION_FLAG, plan(template.parts));
    const modules = grant(fittingFlag, plan(template.modules));
    const state = createAssemblyState(template, item.typeID, sections, modules);
    const updated = store.updateShipItem(item.itemID, (current) => ({
      ...current, customInfo: serialize(current, state),
      conditionState: { ...current.conditionState, fuelCharge: assemblyResources(state).fuel },
    }));
    if (!updated.success) throw new Error(updated.errorMsg);
    return { success: true, data: { item: updated.data, state, template, seeded: true, createdItems: created } };
  } catch (error) {
    for (const entry of created.reverse()) store.removeInventoryItem(entry.itemID, { removeContents: true });
    return { success: false, errorMsg: error.message };
  }
}

function validateAssemblyInventory(item, template, state, find, fittingFlag) {
  if (state.version !== ASSEMBLY_VERSION || state.templateTypeID !== item.typeID ||
      state.templateID !== template.templateID || !state.sectionIDs || !state.stores ||
      !Array.isArray(state.links) || !Array.isArray(state.modules) ||
      !Array.isArray(state.interiorPlacements) || state.interiorPlacements.length !== state.modules.length) {
    return false;
  }
  const ids = new Set();
  function owned(id, type, flag) {
    const row = find(id);
    if (!row || ids.has(id) || row.typeID !== type || row.flagID !== flag ||
        row.locationID !== item.itemID || row.ownerID !== item.ownerID) return false;
    ids.add(id);
    return true;
  }
  const sections = new Set(Object.values(state.sectionIDs));
  const modules = new Set(state.modules.map((m) => m.itemID));
  return sections.size === Object.keys(template.parts).length &&
    Object.keys(state.sectionIDs).length === sections.size && modules.size === state.modules.length &&
    Object.keys(state.stores).every((key) => modules.has(Number(key))) &&
    state.modules.every((m) => validStore(m, state.stores[m.itemID])) &&
    new Set(state.interiorPlacements.map((p) => p.itemID)).size === modules.size &&
    sortedSlots(template.parts).every(([slot, p]) => owned(state.sectionIDs[slot], p.type_id, SECTION_FLAG)) &&
    state.modules.every((m) => owned(m.itemID, m.typeID, fittingFlag)) &&
    state.interiorPlacements.every((p) => sections.has(p.partID) && modules.has(p.itemID)) &&
    state.links.every((link) => Array.isArray(link) && link.length === 3 &&
      modules.has(link[0]) && modules.has(link[1]));
}

function validStore(module, store) {
  const energy = getTypeAttributeValue(module.typeID, "energyCapacity");
  const volume = getTypeAttributeValue(module.typeID, "FuelCapacityAdd");
  if (energy > 0) return Number.isFinite(store?.energy) && store.energy >= 0 &&
    store.energy <= energy && store.fuel == null;
  if (volume > 0) return Number.isFinite(store?.fuel) && store.fuel >= 0 &&
    store.density > 0 && fixedFuelDensity(store.fuelTypeID) === store.density &&
    store.fuel <= volume * store.density && store.energy == null;
  return store == null;
}

// Cycle 8 stores fuel by mass per tank, while the type exposes volume.
// Capacitor effects still operate on the ship's current charge ratio. Use
// the same projection for the network, Dogma and boarding responses.
function assemblyResources(state, chargeRatio) {
  if (state?.version !== ASSEMBLY_VERSION) return null;
  const ratio = Number.isFinite(chargeRatio) ? Math.min(1, Math.max(0, chargeRatio)) : null;
  const result = { fuel: 0, fuelCapacity: 0, energy: 0, energyCapacity: 0, tanks: [], charges: {} };
  for (const { itemID, typeID } of state.modules) {
    const store = state.stores[itemID];
    if (store?.fuel != null) {
      const capacity = getTypeAttributeValue(typeID, "FuelCapacityAdd") * store.density;
      result.fuelCapacity += capacity;
      result.fuel += store.fuel;
      result.tanks.push({ itemID, capacity, fuelTypeID: store.fuelTypeID, fuel: store.fuel });
    }
    if (store?.energy != null) {
      const capacity = getTypeAttributeValue(typeID, "energyCapacity");
      result.energyCapacity += capacity;
      result.charges[itemID] = ratio == null ? store.energy : capacity * ratio;
      result.energy += result.charges[itemID];
    }
  }
  return result;
}

function applyAssemblyResources(attributes, state, chargeRatio) {
  const resources = assemblyResources(state, chargeRatio);
  if (!resources) return;
  attributes[482] = resources.energyCapacity;
  attributes[18] = Number(resources.energy.toFixed(6));
  attributes[5633] = resources.fuelCapacity;
  attributes[5635] = resources.fuel;
}

function powerDeclaration(typeID, definition) {
  const online = {};
  const activation = {};
  const value = (key) => Number(getTypeAttributeValue(typeID, key)) || 0;
  for (const term of ["powerOutput", "powerDraw", "energyCapacity", "chargePowerDraw"]) {
    if (value(term) > 0) online[term] = value(term);
  }
  if (online.energyCapacity && value("capacitorSelfDischarge")) {
    online.selfDischarge = value("capacitorSelfDischarge");
  }
  const attributes = { powerDraw: "activationPowerDraw", energyUsage: "energyUsage",
    energyRate: "capacitorDrainRate" };
  for (const [action, terms] of Object.entries(definition.activation_requirements || {})) {
    const requirements = {};
    for (const term of terms) {
      const attr = attributes[term];
      if (attr && value(attr) > 0) requirements[term] = value(attr);
    }
    if (Object.keys(requirements).length) activation[action] = requirements;
  }
  return { online, activation };
}

// Build 3869583's fuel gate discovers generators through their declaration
// on BOTH networks. fuelDraw is the nominal claim, not an idle burn rate.
function generatorDeclaration(typeID) {
  const attr = key => Number(getTypeAttributeValue(typeID, key)) || 0;
  if (!getTypeDogmaEffects(typeID).has(3782) || !(attr("powerOutput") > 0)) return null;
  const group = attr("acceptedFuelGroup");
  return {
    online: { fuelDraw: 1 },
    ...(group ? { accepts: group === 4738 ? [98666] : [] } : {}),
    fuel_response: {
      knee: attr("fuelResponseKnee"), ratio: attr("fuelResponseRatio") || 1,
      reach: attr("fuelResponseReach"), floor: attr("fuelResponseFloor"),
      full_output_volatility: attr("generatorFullOutputVolatility"),
      unfuelled_output: attr("generatorUnfuelledOutput"), knee_width: attr("fuelResponseKneeWidth"),
    },
  };
}

// The cast testbed projects server-backed recharge for each bank. All other
// stores retain their persisted readings without background consumption.
function buildAssemblyNetwork(creationID, state, nowSeconds, online, chargeRatio, bankRate = 0) {
  const resources = assemblyResources(state, chargeRatio);
  const fuel = { connections: [], declarations: {}, stores: {}, unfunded: [], requests: {} };
  const power = {
    creation_id: creationID, powered_on: !state.poweredOff, online_intent: [],
    declarations: {}, connections: [], stores: {}, discharges: {}, requests: {}, fuel,
  };
  // A declared zero-load participant is a conduit. An undeclared endpoint
  // can have only one connection in the client's draft validator.
  power.declarations[creationID] = { online: {} };
  fuel.declarations[creationID] = { online: {} };
  for (const { itemID, typeID } of state.modules) {
    const definition = getCreationModule(typeID);
    const declaration = powerDeclaration(typeID, definition);
    const store = state.stores[itemID];
    const enabled = online(itemID);
    if (enabled) power.online_intent.push(itemID);
    power.declarations[itemID] = declaration;
    if (enabled && !state.poweredOff) power.connections.push([creationID, itemID]);
    if (declaration.online.powerOutput > 0 && Number(config.clientBuild) === 3869583) {
      const generator = generatorDeclaration(typeID);
      if (generator) {
        fuel.declarations[itemID] = generator;
        if (enabled && !state.poweredOff) fuel.connections.push([creationID, itemID]);
      }
    }
    if (enabled && !state.poweredOff && declaration.online.powerDraw > 0) {
      power.requests[itemID] = { holder: itemID, action: null,
        request_class: "firm", amount: declaration.online.powerDraw };
    }
    if (store?.energy != null) {
      power.stores[itemID] = { quantity: resources.charges[itemID], rate: bankRate, t0: nowSeconds };
    }
    if (store?.fuel != null) {
      const attr = (name) => getTypeAttributeValue(store.fuelTypeID, name) || 0;
      const properties = {
        impulse: attr("fuelImpulse"), thermal_inefficiency: attr("fuelThermalInefficiency"),
        containment_burden: attr("fuelContainmentBurden"), volatility: attr("fuelVolatility"),
      };
      fuel.declarations[itemID] = { online: { fuelCapacity: getTypeAttributeValue(typeID, "FuelCapacityAdd") } };
      fuel.connections.push([creationID, itemID]);
      fuel.stores[itemID] = {
        quantity: store.fuel, rate: 0, t0: nowSeconds, fuel_type: store.fuelTypeID, properties,
        fuel_values: { 4: store.density, 208: properties.impulse, 209: properties.thermal_inefficiency,
          210: properties.containment_burden, 211: properties.volatility },
      };
    }
  }
  return power;
}

// Read-only, steady-state preview of online loads. Request IDs are stable
// across previews, keyed by the same module as the network's firm request.
function simulateAssemblyPower(state, intendedOnline) {
  if (!Array.isArray(intendedOnline)) return null;
  const modules = new Map(state.modules.map((m) => [m.itemID, m.typeID]));
  const wanted = new Set(intendedOnline);
  if ([...wanted].some((id) => !modules.has(id))) return null;
  const result = { grants: {}, dispatch: {}, shed: {}, supply_ceiling: 0 };
  const sources = [];
  const loads = [];
  for (const [id, typeID] of modules) {
    if (!wanted.has(id)) continue;
    const { online } = powerDeclaration(typeID, getCreationModule(typeID));
    if (online.powerOutput > 0 && !state.poweredOff) {
      sources.push([id, online.powerOutput]);
      result.supply_ceiling += online.powerOutput;
    }
    if (online.powerDraw > 0) loads.push([id, online.powerDraw]);
  }
  let draw = 0;
  for (const [id, amount] of loads) {
    if (draw + amount <= result.supply_ceiling + 1e-9) {
      result.grants[id] = amount;
      draw += amount;
    } else {
      result.shed[id] = state.poweredOff ? "power_off" : "insufficient_supply";
    }
  }
  for (const [id, output] of sources) {
    const used = Math.min(output, draw);
    result.dispatch[id] = used;
    draw -= used;
  }
  return result;
}

module.exports = {
  assemblyResources, applyAssemblyResources,
  fixedFuelDensity, generatorDeclaration,
  simulateAssemblyPower,
  buildAssemblyComposition,
  ASSEMBLY_VERSION, SECTION_FLAG, buildAssemblyNetwork, createAssemblyState, seedAssembly,
  validateAssemblyInventory,
};
