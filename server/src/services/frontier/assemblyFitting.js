"use strict";

const { getCreationModule, getCreationPart } = require("./creationStaticData");
const { getTypeAttributeValue } = require("../fitting/liveFittingState");
const { fixedFuelDensity } = require("./assemblyRuntime");

const axes = ["x", "y", "z"];
const integer = (n) => Number.isSafeInteger(n) && Math.abs(n) < 1e6;
const turns = (degrees) => ((degrees / 90) % 4 + 4) % 4;

// Assembly cells are anchored at a corner. The client rotates the integer
// offsets by quarter-turns in X, Z, Y order, then translates by the anchor.
function* occupiedCells(box, p) {
  const r = p.rotation;
  for (let i = 0; i < box.length; ++i) {
    for (let j = 0; j < box.height; ++j) {
      for (let k = 0; k < box.width; ++k) {
        let [x, y, z] = [i, j, k];
        for (let a = turns(r.x); a > 0; --a) [y, z] = [z, -y];
        for (let a = turns(r.z); a > 0; --a) [x, y] = [y, -x];
        for (let a = turns(r.y); a > 0; --a) [x, z] = [-z, x];
        yield [x + p.x, y + p.y, z + p.z].join(",");
      }
    }
  }
}

function validInterior(state, template, definitions, changed) {
  const free = new Map();
  const roots = new Set();
  for (const [slot, part] of Object.entries(template.parts)) {
    const section = getCreationPart(part.type_id);
    const cells = section?.cells || [];
    if (section?.variant === "root") roots.add(state.sectionIDs[slot]);
    free.set(state.sectionIDs[slot], new Set(cells.map(({ x, y, z }) => [x, y, z].join(","))));
  }
  for (const p of state.interiorPlacements) {
    const definition = definitions.get(p.itemID);
    if (!definition) return false;
    if (definition.placement === "exterior") continue;
    const box = definition.occupancy;
    if (!box || !free.has(p.partID) ||
        // Reiver template 16 itself places its command pod in part 2.
        // Enforce the root requirement on edits, preserving authored fits.
        (changed.has(p.itemID) && definition.must_be_in_root && !roots.has(p.partID)) ||
        !axes.every((k) => integer(p[k]) && integer(p.rotation?.[k]) && p.rotation[k] % 90 === 0)) {
      return false;
    }
    for (const key of occupiedCells(box, p)) {
      if (!free.get(p.partID).delete(key)) return false;
    }
  }
  return true;
}

function editLinks(state, definitions, delta) {
  if (delta != null && (typeof delta !== "object" || Array.isArray(delta) ||
      Object.keys(delta).some((key) => !["linked", "unlinked"].includes(key)))) return "link_refused";
  const linked = delta?.linked ?? [];
  const unlinked = delta?.unlinked ?? [];
  if (!Array.isArray(linked) || !Array.isArray(unlinked) || linked.length + unlinked.length > 256) {
    return "link_refused";
  }
  const links = new Map(state.links.map((link) => [link.join(","), link]));
  for (const link of unlinked) {
    if (!Array.isArray(link) || link.length !== 3 || !link.every(Number.isSafeInteger) ||
        !links.delete(link.join(","))) return "link_refused";
  }
  for (const link of linked) {
    if (!Array.isArray(link) || link.length !== 3 || !link.every(Number.isSafeInteger) ||
        links.has(link.join(","))) return "link_refused";
    links.set(link.join(","), link);
  }
  const counts = new Map();
  for (const [from, to, kind] of links.values()) {
    if (from === to) return "link_refused";
    for (const [id, side] of [[from, "output_ports"], [to, "input_ports"]]) {
      const key = [id, side, kind].join(",");
      const port = definitions.get(id)?.[side]?.[kind];
      const count = (counts.get(key) || 0) + 1;
      if (!port || count > port.max_links) return "link_refused";
      counts.set(key, count);
    }
  }
  for (const [id, def] of definitions) {
    for (const side of ["input_ports", "output_ports"]) {
      for (const [kind, port] of Object.entries(def[side] || {})) {
        if (port.required && !counts.has([id, side, kind].join(","))) return "required_link_missing";
      }
    }
  }
  state.links = [...links.values()];
  return null;
}

// Project an owned inventory snapshot before any moves. Client supplied
// section IDs are inventory IDs, never the small slot numbers in a template.
function stageAssemblyChanges(item, state, template, changes, links, inventory, fittingFlag, diagnostic) {
  const reject = (code, change) => ({ diagnostic: diagnostic(code, change) });
  if (!Array.isArray(changes) || changes.length > 128) return reject("module_ceiling");
  const next = structuredClone(state);
  // Older local items predate templateModuleIDs. Capture the mount identities
  // before a first edit changes the indices of the interior module array.
  next.templateModuleIDs ??= Object.fromEntries(Object.keys(template.modules).map(
    (key, index) => [key, state.modules[index]?.itemID],
  ));
  const definitions = new Map(state.modules.map((m) => [m.itemID, getCreationModule(m.typeID)]));
  const seen = new Set();
  const inventoryActions = [];
  const cargo = inventory.ITEM_FLAGS.CARGO_HOLD;
  const cargoVolume = inventory.listContainerItems(item.ownerID, item.itemID, cargo)
    .reduce((n, stack) => n + inventory.getInventoryItemUnitVolume(stack) * stack.stacksize, 0);
  let cargoChange = 0;
  for (const change of changes) {
    const id = change?.itemID;
    if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) return reject("duplicate_change", change);
    seen.add(id);
    const source = inventory.findItemById(id);
    if (!source || source.ownerID !== item.ownerID || source.locationID !== item.itemID) {
      return reject("item_unavailable", change);
    }
    const def = getCreationModule(source.typeID);
    if (def?.placement !== "interior" || def.mount !== "cells" || !def.occupancy) {
      return reject("invalid_placement", change);
    }
    if (change.op === "add") {
      if (source.flagID !== cargo || source.typeID !== change.typeID || definitions.has(id) ||
          change.sourceLocationID !== item.itemID || change.sourceFlagID !== cargo ||
          (change.sourceItemID != null && change.sourceItemID !== id) || change.sourceFacilityID != null ||
          def.behavior === "command_pod") return reject("item_unavailable", change);
      next.modules.push({ itemID: id, typeID: source.typeID });
      definitions.set(id, def);
      if (def.behavior === "capacitor") next.stores[id] = { energy: 0 };
      if (def.behavior === "fuel_tank") {
        const fuelTypeID = template.fuel?.type_id;
        const density = fuelTypeID && fixedFuelDensity(fuelTypeID);
        if (!density) return reject("module_problem", change);
        next.stores[id] = { fuel: 0, fuelTypeID, density };
      }
      inventoryActions.push({ item: source, locationID: item.itemID, flagID: fittingFlag, fitToCreation: true });
      cargoChange -= inventory.getInventoryItemUnitVolume(source);
    } else if (change.op === "move" || change.op === "remove") {
      if (!definitions.has(id) || source.flagID !== fittingFlag) return reject("not_installed", change);
      next.interiorPlacements = next.interiorPlacements.filter((p) => p.itemID !== id);
      if (change.op === "remove") {
        if (id === state.commandingModuleID) return reject("no_command_module_left", change);
        if (change.destLocationID !== item.itemID || change.destFlagID !== cargo || change.jettison ||
            source.moduleState?.active || next.stores[id]?.energy > 0 || next.stores[id]?.fuel > 0 ||
            inventory.listContainerItems(item.ownerID, id).length) return reject("module_in_use", change);
        next.modules = next.modules.filter((m) => m.itemID !== id);
        definitions.delete(id);
        delete next.stores[id];
        inventoryActions.push({ item: source, locationID: item.itemID, flagID: cargo });
        cargoChange += inventory.getInventoryItemUnitVolume(source);
        continue;
      }
    } else return reject("invalid_placement", change);
    const p = change.position;
    if (!p || !axes.every((k) => integer(p[k]))) return reject("invalid_placement", change);
    const rotation = Object.fromEntries(axes.map((k) => [k, change.rotation?.[k] ?? 0]));
    next.interiorPlacements.push({
      itemID: id, partID: change.sectionItemID, x: p.x, y: p.y, z: p.z, rotation,
    });
  }

  if (!validInterior(next, template, definitions, seen)) return reject("invalid_placement");
  const linkError = editLinks(next, definitions, links);
  if (linkError) return reject(linkError);
  const capacity = next.modules.reduce((sum, m) => sum + (definitions.get(m.itemID).behavior === "container"
    ? getTypeAttributeValue(m.typeID, "capacity") : 0), 0);
  if (inventoryActions.some((a) => !a.fitToCreation) &&
      cargoVolume + cargoChange > capacity + 1e-6) return reject("cargo_overflow");
  if (!next.modules.some((m) => getTypeAttributeValue(m.typeID, "powerOutput") > 0)) {
    return reject("no_generator_left");
  }
  return { state: next, inventoryActions };
}

module.exports = { occupiedCells, stageAssemblyChanges };
