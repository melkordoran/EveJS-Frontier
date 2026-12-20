import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { signedClientForBuild } from "../../frontier-client/signed-clients.mjs";
import { loadSurvey } from "../../../server/src/services/frontier/surveyStore.js";

const tools = fileURLToPath(new URL("../", import.meta.url));
export const local = path.resolve(tools, "../../_local");
export const digest = data => createHash("sha256").update(data).digest("hex");
export const markerName = ".evejs-frontier-survey-map.json";

export function directory(parent, ...parts) {
  for (const part of parts) {
    assert.equal(path.basename(part), part);
    assert(![".", "..", ""].includes(part));
    parent = path.join(parent, part);
    const stat = fs.lstatSync(parent);
    assert(stat.isDirectory() && !stat.isSymbolicLink(), "Unexpected link or non-directory in survey path");
  }
  return parent;
}

export function regular(file) {
  const stat = fs.lstatSync(file);
  assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1, "Unexpected link or non-file in map");
  return file;
}

export const read = file => JSON.parse(fs.readFileSync(regular(file), "utf8"));
export const hashFile = file => digest(fs.readFileSync(regular(file)));

function baseMap(build, profile) {
  const root = directory(local, "frontier-sde", String(build));
  const manifest = read(path.join(root, "frontier-extraction-manifest.json"));
  assert.equal(manifest.source.index.sha256, profile.sha256["resfileindex.txt"]);
  const base = {};
  for (const table of ["mapRegions", "mapConstellations", "mapSolarSystems", "mapStars", "mapPlanets",
    "mapMoons", "mapLagrangePoints", "mapStargates", "npcStations", "landscapeSites"]) {
    const name = table + ".jsonl";
    const bytes = fs.readFileSync(regular(path.join(root, name)));
    const meta = manifest.outputs[name];
    assert.equal(digest(bytes), meta.sha256, name + " changed");
    base[table] = bytes.toString("utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse);
    assert.equal(base[table].length, meta.records);
  }
  return base;
}

function render(catalog, profile) {
  const { snapshot, fingerprint } = catalog;
  const build = String(snapshot.build);
  const root = directory(process.env.LOCALAPPDATA, "EveJS-Frontier", "windows", "staged-client", build);
  const stage = read(path.join(root, ".evejs-frontier-stage.json"));
  assert(stage.format === "evejs-frontier-stage-v2" && stage.platform === "windows" &&
    stage.build === snapshot.build && stage.patchState === "signed-retail" &&
    path.resolve(stage.stagePath).toLowerCase() === root.toLowerCase(), "Wrong signed stage");
  const archive = path.join(root, "code.ccp");
  assert.equal(hashFile(archive), profile.sha256["code.ccp"], "The staged client archive changed");
  const python = regular(path.join(directory(local, "frontier-python312", "Scripts"), "python.exe"));
  const generator = path.join(tools, "survey_map.py");
  const base = baseMap(snapshot.build, profile);
  // Change this revision only when the reconstruction changes. Byte-level
  // verification of all five generated tables also runs before every reuse.
  const revision = digest(JSON.stringify(["survey-v1", fingerprint, base])).slice(0, 16);
  const version = "1.0.2-local." + build + ".survey.s" + revision;
  const proc = spawnSync(python, ["-X", "utf8", "-I", "-S", "-B", generator, archive], {
    input: JSON.stringify({ snapshot, base, version }), encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024, timeout: 60_000, windowsHide: true,
  });
  if (proc.error) throw proc.error;
  if (proc.status !== 0) throw new Error(proc.stderr.split(/\r?\n/).filter(Boolean).at(-1) || "Map generation failed");
  const { tables, placements } = JSON.parse(proc.stdout);
  return { tables, placements, version, base };
}

// The game store and the delivered FlatBuffers pages must describe exactly
// the same bodies. Do not route through the database creator's legacy rounding.
export function mapTables(catalog, model, generatedData) {
  const { tables, placements, version, base } = model;
  const { snapshot, fingerprint } = catalog;
  const files = new Map();
  const readTable = name => {
    const value = read(path.join(directory(generatedData, name), "data.json"));
    assert(value.source?.buildNumber === snapshot.build && value.source.profile === "frontier" &&
      value.source.universe?.source === "evejs-local-sandbox-v1" && value.source.universe.schema === 15,
    "Wrong generated map input " + name);
    return value;
  };
  function extend(name, rows, field = name) {
    const value = readTable(name);
    assert.equal(value[field].length, value.count);
    const data = name === "universeDeltas" ? rows : value[field].concat(rows);
    const key = name === "solarSystems" ? "solarSystemID" : name === "universeDeltas" ? "_key" :
      name === "stargateTypes" ? "typeID" : "itemID";
    assert.equal(new Set(data.map(row => row[key])).size, data.length, "Duplicate " + name);
    value.source.survey = { version, fingerprint };
    const bytes = JSON.stringify({ ...value, count: data.length, [field]: data }, null, 2) + "\n";
    files.set(name, bytes);
  }
  const types = new Map(readTable("itemTypes").types.map(t => [t.typeID, t]));
  const systems = new Map(tables.mapSolarSystems.map(s => [s._key, s]));
  const regions = new Map(tables.mapRegions.map(r => [r._key, r]));
  const constellations = new Map(tables.mapConstellations.map(r => [r._key, r]));
  assert.equal(systems.size, snapshot.counts.systems);
  const solarSystems = [...systems.values()].map(s => {
    const source = catalog.find(s._key);
    assert.equal(s.name.en, source.name + " (local)");
    assert.equal(constellations.get(s.constellationID).regionID, s.regionID);
    return {
      regionID: s.regionID, constellationID: s.constellationID, solarSystemID: s._key,
      regionName: regions.get(s.regionID).name.en, constellationName: constellations.get(s.constellationID).name.en,
      solarSystemName: s.name.en, surveyName: source.name, position: s.position,
      radius: s.radius, sunTypeID: s.sunTypeID, security: 0, factionID: 0, securityClass: "",
    };
  });
  extend("solarSystems", solarSystems);
  const celestials = [];
  for (const [table, kind, group] of [
    ["mapStars", "sun", 6], ["mapPlanets", "planet", 7],
    ["mapMoons", "moon", 8], ["mapLagrangePoints", "lagrangePoint", 4870],
  ]) {
    for (const r of tables[table]) {
      const s = systems.get(r.solarSystemID);
      const type = types.get(r.typeID);
      assert(type?.groupID === group && type.categoryID === 2 && type.graphicID, "Unexpected body type");
      celestials.push({
        itemID: r._key, typeID: r.typeID, groupID: group, categoryID: 2, groupName: type.groupName,
        solarSystemID: s._key, regionID: s.regionID, constellationID: s.constellationID,
        orbitID: r.orbitID ?? null, position: r.position, radius: r.radius, itemName: r.name.en,
        security: 0, celestialIndex: r.celestialIndex ?? null, orbitIndex: r.orbitIndex ?? null, kind,
        measured: r.measured, localID: r.localID,
      });
    }
  }
  extend("celestials", celestials);
  const gates = new Map(tables.mapStargates.map(g => [g._key, g]));
  const legs = new Set(snapshot.legs.map(l => l.from + "/" + l.to));
  const stargates = [...gates.values()].map(g => {
    assert(g._key >= 60000000 && g._key < 64000000 && g.typeID === 79881);
    const target = gates.get(g.destinationID);
    if (g.arrivalOnly) {
      assert(!g.destinationID && !g.destinationSolarSystemID);
    } else {
      assert.equal(target.solarSystemID, g.destinationSolarSystemID);
      assert(legs.delete(g.solarSystemID + "/" + g.destinationSolarSystemID), "Unrecorded gate leg");
    }
    return {
      itemID: g._key, typeID: g.typeID, solarSystemID: g.solarSystemID, itemName: g.name.en,
      position: g.position, radius: g.radius, physicalRadius: g.radius, activationState: g.arrivalOnly ? 0 : 2,
      destinationID: g.destinationID, destinationSolarSystemID: g.destinationSolarSystemID,
      destinationName: target?.name.en ?? null, arrivalOnly: g.arrivalOnly, measured: g.measured, localID: g.localID,
    };
  });
  assert.equal(legs.size, 0);
  extend("stargates", stargates);
  const gateType = types.get(79881);
  assert(gateType?.groupID === 10 && gateType.graphicID && gateType.name === "Stargate (R-Type)");
  extend("stargateTypes", [{ ...gateType, typeName: gateType.name }]);
  const pages = tables.universeDeltas;
  assert.deepEqual(pages.map(p => p._key), [...base.mapSolarSystems.map(s => s._key), ...systems.keys()]);
  assert(pages.every(page => page.version === version && page.schema === 15 && page.payload.length > 0));
  extend("universeDeltas", pages, "rows");

  const entities = new Map([...celestials, ...stargates].map(r => [r.itemID, r]));
  assert.equal(entities.size, celestials.length + stargates.length);
  assert.equal(placements.length, snapshot.counts.landmarks);
  for (const system of snapshot.systems) {
    for (const mark of system.landmarks) {
      const placement = placements.find(p => p.systemId === system.id && p.name === mark.name);
      const placed = entities.get(placement.itemId);
      assert.equal(placed.solarSystemID, system.id);
      assert.equal(placed.localID, mark.itemId == null);
      if (mark.itemId != null) assert.equal(placed.itemID, mark.itemId);
      assert.deepEqual(placement.positionM, mark.positionM);
      assert.deepEqual(Object.values(placed.position), mark.positionM);
    }
  }
  const counts = {
    playable: pages.length, surveyed: systems.size, measured: placements.length,
    localIdsAtMeasuredPoints: placements.filter(p => p.localId).length,
    stars: tables.mapStars.length, planets: tables.mapPlanets.length, moons: tables.mapMoons.length,
    lagrangePoints: tables.mapLagrangePoints.length, links: snapshot.counts.connections,
    directions: snapshot.legs.length, arrivalsOnly: stargates.filter(g => g.arrivalOnly).length,
  };
  const metadata = {
    format: "evejs-frontier-survey-map-v1", build: snapshot.build, fingerprint, version,
    ...(snapshot.captureBuild && { captureBuild: snapshot.captureBuild }),
    counts, placements, hashes: Object.fromEntries([...files].map(([k, v]) => [k, digest(v)])),
  };
  return { files, metadata };
}

export function compileMap(build) {
  const profile = signedClientForBuild(build);
  assert(profile?.universeSchema === 15 && process.platform === "win32", "Expected a signed Windows Cycle 8 build");
  directory(path.dirname(local), path.basename(local));
  const catalog = loadSurvey(build);
  const generatedData = directory(local, "frontier-gameStore", String(build), "data");
  const model = render(catalog, profile);
  return { ...mapTables(catalog, model, generatedData), generatedData };
}
