"use strict";

const { getObservedUniverse } = require("./surveyStore");
const USAGE = "Try .survey SYSTEM, .survey route FROM TO, or .survey item ID";

function describeSurvey(query, catalog = getObservedUniverse()) {
  if (!catalog) return "The Stillness survey is offline.";
  const { snapshot, find, object, route } = catalog;
  const { counts } = snapshot;
  const [verb, a, b, extra] = String(query || "").toUpperCase().trim().split(/\s+/);
  const anchor = find(snapshot.origins[0].id);
  if (!verb || verb === "HELP") {
    return [
      snapshot.captureBuild ? "Stillness survey from " + snapshot.captureBuild : "Stillness survey",
      counts.systems + " systems", counts.reports + " reports",
      counts.connections + " gate links", counts.landmarks + " positions",
      snapshot.localMap ? "Generated map / .solar " + anchor.name : "Survey only",
      "Latest origin " + anchor.name, USAGE,
    ].join(" / ");
  }
  if (verb === "ROUTE") {
    if (!a || extra) return USAGE;
    const start = b ? a : anchor.id;
    if (!find(start) || !find(b || a)) return "Unknown system in this survey.";
    const path = route(start, b || a);
    if (!path) return "No recorded route in this direction.";
    return (snapshot.localMap ? "Recorded route" : "Survey only") + " / " + (path.length - 1) +
      (path.length === 2 ? " jump / " : " jumps / ") +
      path.map(key => find(key).name).join(" → ");
  }
  if (verb === "ITEM") {
    if (!a || b || !/^\d+$/.test(a)) return USAGE;
    const item = object(a);
    if (!item) return "No observed object with that ID.";
    const system = find(item.systemId);
    const mark = system.landmarks.find(m => m.itemId === item.id);
    return [
      system.name, item.name || item.kind, item.type, "#" + item.id,
      ...((item.fields || []).map(f => f.caption + " " + f.text)),
      mark && "XYZ metres " + mark.positionM.map(Math.round).join(", "),
    ].filter(Boolean).join(" / ");
  }
  if (a) return USAGE;
  const system = find(verb);
  if (!system) return "Unknown system in this survey.";
  const { chart, survey } = system;
  const range = snapshot.ranges.find(r =>
    (r.a === anchor.id && r.b === system.id) || (r.b === anchor.id && r.a === system.id));
  const gates = snapshot.legs.filter(leg => leg.from === system.id).map(leg => find(leg.to).name);
  return [
    system.name + " (" + system.id + ")", system.region, chart?.state,
    system.visited ? "Visited" : "Unvisited",
    range && range.ly + " ly from " + anchor.name,
    survey?.resources && "Resources " + survey.resources.label,
    survey?.infestation && "Infestation " + survey.infestation.label,
    survey?.crude && "Crude " + survey.crude.label,
    system.objects.length + " charted objects",
    gates.length && "Outbound " + gates.join(", "),
    snapshot.localMap ? "Generated placement / .solar " + system.name : "Survey only",
  ].filter(Boolean).join(" / ");
}

module.exports = { describeSurvey };
