import assert from "node:assert/strict";

function vector(value, size = 3) {
  return Array.isArray(value) && value.length === size && value.every(Number.isFinite);
}

export function validateAssembly(template, { parts, modules, kinds, types }) {
  const label = `Assembly template ${template._key}`;
  const sections = new Map();
  const adjacent = new Map();
  for (const [id, part] of Object.entries(template.parts || {})) {
    const section = parts.get(String(part.type_id));
    assert(section, `${label} references unknown part ${part.type_id}`);
    sections.set(id, section);
    adjacent.set(id, []);
  }
  assert(sections.has("0"), `${label} has no root`);
  const occupied = new Set();
  for (const joint of template.connections || []) {
    const endpoints = ["a", "b"].map((end) => {
      const id = String(joint[`node_${end}`]);
      const slot = joint[`connector_${end}`];
      const connector = sections.get(id)?.connectors?.[slot];
      const key = `${id}/${slot}`;
      assert(connector && !occupied.has(key), `${label} missing or reused connector ${key}`);
      occupied.add(key);
      return [id, connector.kind];
    });
    const [[a, kindA], [b, kindB]] = endpoints;
    assert(a !== b && kinds.get(kindA)?.compatible_kinds.includes(kindB) &&
      kinds.get(kindA).allowed_rotations.includes(joint.rotation), `${label} invalid joint ${a}-${b}`);
    adjacent.get(a).push(b);
    adjacent.get(b).push(a);
  }
  // Pads and gates can have closed loops. All sections must be reachable.
  const seen = new Set(["0"]);
  for (const id of seen) for (const next of adjacent.get(id)) seen.add(next);
  assert.equal(seen.size, sections.size, `${label} has disconnected sections`);
  const layout = template.layout;
  assert(layout && Object.keys(layout.sections).length === sections.size &&
    layout.joints.length === (template.connections || []).length, `${label} layout mismatch`);
  for (const [id, part] of sections) {
    const transform = layout.sections[id];
    assert(transform?.type_id === part._key && vector(Object.values(transform.position)) &&
      vector(Object.values(transform.rotation), 4) &&
      Math.abs(Math.hypot(...Object.values(transform.rotation)) - 1) < 1e-4,
    `${label} invalid section transform ${id}`);
  }
  const fitted = new Map();
  for (const [id, mod] of Object.entries(template.modules || {})) {
    const definition = modules.get(String(mod.type_id));
    assert(definition && sections.has(String(mod.part_id)) &&
      vector(mod.position) && vector(mod.rotation), `${label} invalid module ${id}`);
    fitted.set(id, definition);
  }
  for (const link of template.links || []) {
    for (const endpoint of ["input", "output"]) {
      const mod = fitted.get(String(link[endpoint]));
      assert(mod?.[`${endpoint}_ports`]?.[link.kind], `${label} invalid ${endpoint} port ${link.kind}`);
    }
  }
  for (const stack of template.cargo || []) {
    assert(types.has(String(stack.type_id)) && stack.amount > 0, `${label} invalid cargo`);
  }
  if (template.fuel) {
    const { type_id, min_fill_ratio, max_fill_ratio } = template.fuel;
    assert(types.has(String(type_id)) && min_fill_ratio >= 0 && min_fill_ratio <= max_fill_ratio &&
      max_fill_ratio <= 1, `${label} invalid fuel`);
  }
}

export async function validateCycle8(load, types) {
  async function index(table, typed = false) {
    const rows = new Map();
    await load(`${table}.jsonl`, (row) => {
      const key = String(row._key);
      if (typed) assert(types.has(key), `${table} references unknown type ${key}`);
      rows.set(key, row);
    });
    assert(rows.size, `Empty Cycle 8 table ${table}`);
    return rows;
  }
  const kinds = await index("creationConnectorKinds");
  const modules = await index("creationModules", true);
  const parts = await index("creationParts", true);
  for (const part of parts.values()) {
    for (const c of Object.values(part.connectors || {})) {
      assert(kinds.has(c.kind) && vector(c.locator?.position) && vector(c.locator?.rotation, 4),
        `Invalid connector on ${part._key}`);
    }
  }
  const templates = await index("creationTemplates");
  for (const template of templates.values()) validateAssembly(template, { parts, modules, kinds, types });
  assert(templates.get("1")?.name === "Starter" && templates.get("16")?.name === "Reiver" &&
    types.has("95968"), "Missing Cycle 8 Starter, Reiver or Assembly type");
  for (const service of (await index("dockingServices", true)).values()) {
    assert(vector(service.berth?.position) && vector(service.berth?.rotation, 4),
      `Missing berth transform on ${service._key}`);
    for (const id of service.refueling?.fuel_types || []) assert(types.has(String(id)), "Unknown berth fuel");
  }
  const recipes = await index("recipe");
  const traits = await index("trait");
  const byTrait = await index("recipeInputTrait");
  const inputs = await index("recipeInput");
  const outputs = await index("recipeOutput");
  for (const id of recipes.keys()) {
    const selectors = byTrait.get(id)?.traits || [];
    assert(inputs.has(id) && outputs.has(id), `Missing ingredients or products for recipe ${id}`);
    for (const input of inputs.get(id).inputs) {
      assert(input.typeID != null ? types.has(String(input.typeID))
        : selectors.some((t) => t.inputIndex === input.inputIndex && traits.has(String(t.traitID))),
      `Invalid input for recipe ${id}`);
    }
    for (const product of outputs.get(id).outputs) {
      assert(types.has(String(product.typeID)), `Unknown product for recipe ${id}`);
    }
  }
  for (const facility of (await index("recipeFacilities", true)).values()) {
    for (const r of facility.recipes) assert(recipes.has(String(r.recipeID)), "Unknown facility recipe");
  }
}
