"use strict";

const world = require("../../space/worldData");
const { AU, LY } = require("./castMath");
const { throwWrappedUserError: refuse } = require("../../common/machoErrors");

const vector = point => [point.x, point.y, point.z];
const point = ([x, y, z]) => ({ x, y, z });
const delta = (to, from) => vector(to).map((v, i) => v - vector(from)[i]);
const offset = (origin, direction, distance) =>
  point(vector(origin).map((v, i) => v + direction[i] * distance));
const length = v => Math.hypot(...v);
const usable = v => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite) &&
  Number.isFinite(length(v)) && length(v) > 1e-12;
const unit = v => v.map(n => n / length(v));
const heading = entity => usable(vector(entity.direction || {})) ?
  unit(vector(entity.direction)) : [1, 0, 0];

function sites(id) {
  return [...world.getLandscapeSitesForSystem(id), ...world.getCelestialsForSystem(id),
    ...world.getStargatesForSystem(id)].filter(body =>
    body.position && vector(body.position).every(Number.isFinite) && Number.isSafeInteger(body.itemID));
}

// The survey has no stellar masses or gravitational fields. Use a single
// solar mass at each system centre, including the binary-star systems.
function body(id) {
  if (!Number.isSafeInteger(id)) return null;
  const system = world.getSolarSystemByID(id);
  if (!system?.position || !vector(system.position).every(Number.isFinite)) return null;
  const sun = world.getCelestialsForSystem(id).find(c => c.groupID === 6);
  const edge = Math.max(AU, Number(system.radius) || 0,
    ...sites(id).map(c => length(vector(c.position)) * 1.1));
  return [sun?.itemID || id, id, vector(system.position), 1.98847e30,
    edge, 3 * LY, sun?.radius || 695700000];
}

function route(from, to) {
  const a = body(from), b = body(to);
  return a && b && from !== to ? [a, b] : null;
}

function describeSites(pilot) {
  return sites(pilot.systemID).flatMap(site => {
    const v = delta(site.position, pilot.entity.position);
    return usable(v) ? [[site.itemID, length(v), unit(v)]] : [];
  });
}

function planJourney(pilot, target, count) {
  const { systemID, entity } = pilot;
  const origin = entity.position;
  let direction, distance, destination, tolerance = 100000;
  if (target.kind === "system") {
    if (target.id === systemID) refuse("RefuseSameSystem");
    const path = route(systemID, target.id);
    if (!path) refuse("RefuseNotASite");
    const [a, b] = path;
    const v = delta(point(b[2]), point(a[2]));
    if (!usable(v)) refuse("RefuseNeedsDistance");
    const spawn = require("../../space/transitions").buildSolarSystemSpawnState(target.id);
    if (!spawn?.position || !vector(spawn.position).every(Number.isFinite)) refuse("RefuseNotASite");
    return { between: true, to: target.id, destination: spawn.position, direction: unit(v),
      tolerance: count > 1 ? b[4] : tolerance, distance: length(v), reach: b[5] };
  }
  const obstacles = sites(systemID);
  if (target.kind === "site") {
    tolerance = 1000000;
    const site = obstacles.find(s => s.itemID === target.id);
    if (!site) refuse("RefuseNotASite");
    const v = delta(site.position, origin);
    const margin = Math.max(0, site.radius || 0) + 10000;
    if (!usable(v) || length(v) <= margin + 1000) refuse("RefuseAtSite");
    direction = unit(v);
    distance = length(v) - margin;
  } else {
    const aim = target.aim ?? heading(entity);
    if (target.kind !== "hop" || !Number.isFinite(target.distance) || target.distance < 1000 ||
        target.distance > 25 * AU || !usable(aim)) refuse("RefuseNeedsDistance");
    distance = target.distance;
    direction = unit(aim);
  }
  destination = offset(origin, direction, distance);
  if (!vector(destination).every(Number.isFinite) ||
      (target.kind === "hop" && length(vector(destination)) > body(systemID)[4]) ||
      obstacles.some(site => length(delta(site.position, destination)) < (site.radius || 0) + 1000)) {
    refuse("RefuseNotASite");
  }
  return { between: false, to: systemID, destination, direction, tolerance, distance,
    reach: 0, site: target.kind === "site" };
}

function move(session, journey) {
  const { destination: position, direction, between, to } = journey;
  if (between) {
    return require("../../space/transitions").jumpSessionToSolarSystem(session, to,
      { spawnStateOverride: { position, direction: point(direction) } });
  }
  return require("../../space/runtime").teleportSessionShipToPoint(session, position,
    { direction: point(direction), refreshOwnerSession: true });
}

module.exports = { body, route, heading, describeSites, planJourney, move };
