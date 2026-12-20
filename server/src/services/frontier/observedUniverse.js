"use strict";

const { isDeepStrictEqual } = require("node:util");
const { isCycle8Build } = require("../../common/frontierBuilds");

const KINDS = new Set([
  "planet", "moon", "stellar_object", "lagrange_point", "stargate",
  "site", "asteroid_belt", "asteroid_belt_cluster", "trojan",
]);
const LANDMARKS = new Map([
  ["Planet", "planet"], ["Moon", "moon"], ["Sun", "stellar_object"],
  ["Lagrange Point", "lagrange_point"], ["Stargate", "stargate"],
]);

function check(condition, reason) {
  if (!condition) throw new Error("Frontier survey: " + reason);
}
function array(value) {
  check(Array.isArray(value), "expected a collection");
  return value;
}
function id(value) {
  check(Number.isSafeInteger(value) && value > 0, "invalid or lossy identifier");
  return value;
}
function label(value, allowEmpty = false) {
  check(typeof value === "string" && value.length <= 110 &&
    /^[A-Za-z0-9|.,%() /⊕_-]*$/.test(value) && (allowEmpty || value.trim()), "invalid chart label");
  return value;
}
function systemName(name) {
  check(typeof name === "string" && /^[A-Z0-9][A-Z0-9.|-]{0,39}$/.test(name), "invalid system name");
  return name;
}
function fields(rows) {
  return array(rows).map(({ caption, text }) => ({
    caption: label(caption, true), text: label(text, true),
  }));
}
function insert(map, key, value, subject) {
  if (map.has(key)) {
    check(isDeepStrictEqual(map.get(key), value), "conflicting " + subject);
  } else {
    map.set(key, value);
  }
}
function parseReport(row) {
  const composition = array(row.composition).map(({ category, fraction }) => {
    check(Number.isFinite(fraction) && fraction >= 0 && fraction <= 1, "invalid composition");
    return { category: label(category), fraction };
  }).sort((a, b) => b.fraction - a.fraction || a.category.localeCompare(b.category, "en"));
  check(new Set(composition.map(c => c.category)).size === composition.length &&
    Math.abs(composition.reduce((sum, c) => sum + c.fraction, 0) - 1) <= 0.005,
  "invalid composition total or duplicate material");
  function reading(value, name) {
    if (value === null && name === "") return null;
    check(Number.isSafeInteger(value) && value >= 0, "invalid reading");
    return { value, label: label(name) };
  }
  return {
    composition,
    crude: reading(row.crude_umbra, row.crude_label),
    infestation: reading(row.infestation_index, row.infestation_label),
    resources: reading(row.resource_potential, row.resource_label),
  };
}

// Inputs are player observations, never executable commands or navigation
// authority. Ignore unknown properties so no pilot, ship or session data leaves
// the importer. Only combine records carrying the same build and channel.
function compileSurvey({ build, observations, batches, states = new Map(), reserved = new Set() }) {
  check(Number.isSafeInteger(build) && isCycle8Build(build), "unsupported build");
  const systems = new Map(), names = new Map(), charts = new Map(), reports = new Map();
  const objects = new Map(), details = new Map(), ranges = new Map(), landmarks = new Map();
  const legs = new Map(), routes = [], origins = [];
  function source(data, format) {
    check(data?.format === format && data.build === build && data.channel === "stillness" &&
      data.source === "ghostprotocol", "source, channel, schema or build mismatch");
  }
  function known(key) {
    const system = systems.get(id(key));
    check(system, "unobserved system");
    return system;
  }
  function register(row, visited) {
    check(typeof visited === "boolean", "missing visit state");
    const key = id(row.id), name = systemName(row.name);
    check(key >= 30000000 && key < 40000000 && !reserved.has(key), "invalid or reserved system ID");
    check(!/^\d+$/.test(name), "ambiguous numeric system name");
    insert(names, name, key, "system name");
    insert(systems, key, { id: key, name, region: systemName(row.region) }, "system identity");
  }
  const visited = new Set();
  for (const obs of array(observations)) {
    source(obs, "evejs-frontier-observation-v1");
    check(typeof obs.observedAt === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(obs.observedAt) &&
      Number.isFinite(Date.parse(obs.observedAt)), "invalid capture time");
    register(obs.here, true);
    const from = obs.here.id;
    origins.push({ id: from, at: obs.observedAt });
    const seen = new Set([from]);
    visited.add(from);
    for (const row of array(obs.systems)) {
      register(row, row.visited);
      check(!seen.has(row.id), "duplicate system within observation");
      seen.add(row.id);
      if (row.visited) visited.add(row.id);
      check(Number.isFinite(row.distance_ly) && row.distance_ly > 0, "invalid range");
      const [a, b] = [from, row.id].sort((x, y) => x - y);
      insert(ranges, a + "/" + b, { a, b, ly: row.distance_ly }, "range");
      const hops = row.stargate_jumps;
      const via = row.via === undefined ? [] : array(row.via);
      if (hops === null) {
        check(!via.length, "intermediate systems without a route");
      } else {
        check(Number.isSafeInteger(hops) && hops === via.length + 1, "route length mismatch");
        routes.push({ from, via: via.map(systemName), to: row.id });
      }
    }
    check(obs.knownSystems === seen.size, "incomplete known-system list");
    for (const mark of array(obs.landmarks)) {
      const kind = LANDMARKS.get(mark.kind);
      const name = label(mark.name);
      check(kind && array(mark.position).length === 3 && mark.position.every(Number.isFinite),
        "invalid landmark or metre coordinates");
      insert(landmarks, [from, kind, name].join("/"),
        { systemId: from, name, kind, positionM: [...mark.position] }, "landmark");
    }
  }
  check(origins.length, "missing observations");

  function link(from, to, evidence) {
    check(from !== to && systems.has(to), "invalid route endpoint");
    const key = from + "/" + to;
    if (!legs.has(key)) legs.set(key, { from, to, evidence: [] });
    const leg = legs.get(key);
    if (!leg.evidence.includes(evidence)) leg.evidence.push(evidence);
  }
  for (const { from, via, to } of routes) {
    const sequence = [from, ...via.map(name => names.get(name)), to];
    check(sequence.every(Boolean) && new Set(sequence).size === sequence.length, "unknown or repeated route hop");
    for (let i = 1; i < sequence.length; i++) link(sequence[i - 1], sequence[i], "route");
  }
  function addChart(row) {
    const system = known(row.system_id);
    check(system.name === row.title && row.item_id === null, "wrong chart identity");
    const header = fields(row.header);
    const state = header[0]?.text;
    const size = header[1]?.text || "";
    check(["SETTLED", "PRISTINE", "DEVASTATED"].includes(state) &&
      /^\d+(?:,\d{3})*(?:\.\d+)? LS$/.test(size), "unknown chart header");
    const staticState = states.get(system.id);
    check(!staticState || staticState === state, "chart disagrees with static state");
    insert(charts, system.id, { state, size, fields: fields(row.body), staticState: staticState || null }, "chart");
    const seen = new Set();
    for (const item of array(row.celestials)) {
      const key = id(item.item_id);
      check(!seen.has(key) && !systems.has(key) && !reserved.has(key) && KINDS.has(item.kind),
        "duplicate or unsupported chart object");
      seen.add(key);
      const object = { id: key, systemId: system.id, name: label(item.name, true), kind: item.kind };
      insert(objects, key, object, "object identity");
      if (item.kind === "stargate") {
        const target = /^Stargate \((.+)\)$/.exec(object.name)?.[1] || object.name;
        if (names.has(target)) link(system.id, names.get(target), "gate");
      }
    }
  }
  function addReport(row) {
    const system = known(row.solar_system_id);
    check(system.name === row.solar_system_name && visited.has(system.id), "wrong survey identity");
    insert(reports, system.id, parseReport(row), "survey report");
  }
  function addDetail(row) {
    const system = known(row.system_id);
    insert(details, id(row.item_id), {
      systemId: system.id, name: label(row.title, true), type: label(row.type_name, true),
      header: fields(row.header), fields: fields(row.body),
    }, "object detail");
  }
  for (const obs of observations) {
    if (obs.info) {
      check(obs.info.system_id === obs.here.id, "wrong origin chart");
      addChart(obs.info);
    }
    if (obs.survey) {
      check(obs.survey.solar_system_id === obs.here.id, "wrong origin survey");
      addReport(obs.survey);
    }
    array(obs.otherCharts ?? []).forEach(addChart);
    array(obs.details ?? []).forEach(addDetail);
  }
  for (const batch of array(batches)) {
    source(batch, "evejs-frontier-charts-v1");
    array(batch.charts).forEach(addChart);
    array(batch.reports).forEach(addReport);
    array(batch.details).forEach(addDetail);
  }
  for (const [key, detail] of details) {
    const object = objects.get(key);
    check(object && object.systemId === detail.systemId && object.name === detail.name,
      "unmatched object detail");
    Object.assign(object, { type: detail.type, fields: detail.fields, header: detail.header });
  }
  for (const system of systems.values()) {
    Object.assign(system, {
      visited: visited.has(system.id), chart: charts.get(system.id) || null,
      survey: reports.get(system.id) || null, objects: [], landmarks: [],
    });
  }
  for (const object of objects.values()) known(object.systemId).objects.push(object);
  for (const mark of landmarks.values()) {
    const system = known(mark.systemId);
    // Names such as "Unknown" and a repeated star title do not establish IDs.
    const matches = system.objects.filter(x => x.kind === mark.kind && x.name === mark.name && x.name !== "Unknown");
    mark.itemId = matches.length === 1 ? matches[0].id : null;
    system.landmarks.push(mark);
  }
  origins.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.id - b.id);
  const snapshot = {
    format: "evejs-frontier-survey-v1", build, channel: "stillness", origins,
    systems: [...systems.values()].sort((a, b) => a.id - b.id),
    ranges: [...ranges.values()], legs: [...legs.values()],
    counts: {
      systems: systems.size, regions: new Set([...systems.values()].map(s => s.region)).size,
      visited: visited.size, charts: charts.size, reports: reports.size,
      stateMatches: [...charts.values()].filter(c => c.staticState).length,
      objects: objects.size, details: details.size, landmarks: landmarks.size,
      linkedLandmarks: [...landmarks.values()].filter(m => m.itemId).length,
      ranges: ranges.size, connections: new Set([...legs.values()].map(l =>
        [l.from, l.to].sort((a, b) => a - b).join("/"))).size,
    },
  };
  function find(key) {
    const query = String(key).trim().toUpperCase();
    return systems.get(names.get(query) ?? (/^\d+$/.test(query) ? Number(query) : null)) || null;
  }
  // Directions are independent. Only infer a return trip if a chart or route
  // records that direction. Distances alone never establish connectivity.
  const outbound = new Map([...systems.keys()].map(key => [key, []]));
  for (const { from, to } of legs.values()) outbound.get(from).push(to);
  function route(start, end) {
    const from = find(start)?.id, to = find(end)?.id;
    if (!from || !to) return null;
    const prev = new Map([[from, null]]), queue = [from];
    for (const current of queue) {
      if (current === to) {
        const result = [];
        for (let key = current; key !== null; key = prev.get(key)) result.push(key);
        return result.reverse();
      }
      for (const next of outbound.get(current)) {
        if (!prev.has(next)) {
          prev.set(next, current);
          queue.push(next);
        }
      }
    }
    return null;
  }
  for (const { from, via, to } of routes) {
    check(route(from, to)?.length === via.length + 2, "inconsistent jump counts");
  }
  return { snapshot, find, route, object: key => objects.get(Number(key)) || null };
}

module.exports = { compileSurvey };
