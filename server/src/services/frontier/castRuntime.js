"use strict";

const { throwWrappedUserError: refuse } = require("../../common/machoErrors");
const log = require("../../utils/logger");
const { marshalAssembly: wire } = require("./creationCompatibility");
const { pilotFor, ensureFree, fittingFor, payAndMove } = require("./castFitting");
const navigation = require("./castSpace");
const { quoteCast } = require("./castMath");

// Plots expire with the exact in-space session. No persisted timer can fire on
// a different pilot, a reboarded ship or a later visit to the same system.
const flights = new WeakMap();
const phases = ["charge", "formation", "transit", "landing"];

function forget(session, flight) {
  if (flights.get(session) !== flight) return;
  clearTimeout(flight.timer);
  flights.delete(session);
}

function current(pilot) {
  const { session, ship, systemID, entity } = pilot;
  const flight = flights.get(session);
  if (flight && (flight.space !== session._space || flight.entity !== entity ||
      flight.shipID !== ship.itemID || flight.systemID !== systemID ||
      flight.characterID !== pilot.characterID || flight.userID !== session.userid)) {
    forget(session, flight);
    return null;
  }
  return flight || null;
}

function plan(pilot, target, controllerID) {
  ensureFree(pilot);
  const fit = fittingFor(pilot, controllerID);
  const journey = navigation.planJourney(pilot, target, fit.field.count);
  const { reason, quote } = quoteCast(fit, journey);
  const plot = { direction: journey.direction, axis: null, circle_rad: 0.04, turns_ship: false, quote };
  return { fit, journey, plot, reason };
}

function plot(session, target, controllerID) {
  const pilot = pilotFor(session);
  const last = current(pilot);
  if (last?.phase) refuse("RefuseAlreadyCasting");
  if (last) forget(session, last);
  const { fit, journey, plot, reason } = plan(pilot, target, controllerID);
  const flight = {
    target, journey, plot, reason, controller: fit.controller, signature: fit.signature,
    userID: session.userid, characterID: pilot.characterID, systemID: pilot.systemID,
    shipID: pilot.ship.itemID, space: session._space, entity: pilot.entity, phase: null,
  };
  flights.set(session, flight);
  log.info("[cast] Plot " + target.kind + " " + (reason || "ready") + " ship=" + flight.shipID);
  return flight;
}

function unplot(session) {
  const flight = current(pilotFor(session));
  if (!flight || flight.phase) return false;
  forget(session, flight);
  return true;
}

function send(session, name, args) {
  // A notification failure cannot reverse a completed move or strand a timer.
  try {
    session.sendNotification(name, "clientID", args);
  } catch (error) {
    log.warn("[cast] " + name + " delivery failed: " + error.message);
  }
}

function phaseMessage(pilot, flight, phase, duration) {
  const { session, scene } = pilot;
  const j = flight.journey;
  log.info("[cast] " + phase + " ship=" + flight.shipID + " system=" + pilot.systemID);
  send(session, "OnCastPhase", [phase, flight.shipID, scene.getCurrentSessionFileTime(session),
    duration, !j.between, wire(j.direction), wire({
      system_id: j.to, distance_km: j.distance / 1000, radius_m: flight.plot.quote.aperture_radius_m,
      in_site: Boolean(j.site), riders: [],
    })]);
}

function abort(session) {
  const pilot = pilotFor(session);
  const flight = current(pilot);
  if (!flight?.phase) return false;
  if (flight.phase !== "charge") refuse("CastCommitted");
  forget(session, flight);
  phaseMessage(pilot, flight, "stopped", 0);
  return true;
}

function recheck(pilot, flight) {
  const check = plan(pilot, flight.target, flight.controller);
  if (check.reason) refuse(check.reason);
  if (check.fit.signature !== flight.signature) refuse("RefuseNoCastingVector");
  return check;
}

function beginPhase(pilot, flight, phase) {
  const { session } = pilot;
  const duration = flight.plot.quote.timeline[phase];
  flight.phase = phase;
  phaseMessage(pilot, flight, phase, duration);
  flight.timer = setTimeout(() => advance(session, flight), Math.ceil(duration * 1000));
  flight.timer.unref?.();
}

function commit(session) {
  const pilot = pilotFor(session);
  const flight = current(pilot);
  if (!flight) refuse("RefuseNoPlot");
  if (flight.phase) refuse("RefuseAlreadyCasting");
  const { plot, journey } = recheck(pilot, flight);
  flight.plot = plot;
  flight.journey = journey;
  beginPhase(pilot, flight, "charge");
  return { charge_s: plot.quote.charge_s, off_deg: 0 };
}

function land(pilot, flight) {
  const { session } = pilot;
  const { fit, plot, journey } = recheck(pilot, flight);
  const id = flight.shipID;
  if (journey.between) send(session, "OnCastJumping",
    [id, journey.to, wire(journey.direction), fit.field.radius, journey.reach]);
  payAndMove(pilot, fit, plot.quote, () => navigation.move(session, journey));
  const arrived = pilotFor(session);
  flight.systemID = arrived.systemID;
  flight.space = session._space;
  flight.entity = arrived.entity;
  beginPhase(arrived, flight, "landing");
  require("./castRecharge").notifyNetwork(session, id);
  send(session, "OnCastArrived", [wire({
    outcome: "arrived", where: "destination", system_id: journey.to, short: null,
    off_m: null, named: flight.target.kind !== "hop",
  })]);
}

function advance(session, flight) {
  if (flights.get(session) !== flight) return;
  let pilot;
  try {
    pilot = pilotFor(session);
    if (current(pilot) !== flight) return;
    if (flight.phase === "landing") {
      forget(session, flight);
      send(session, "OnCastLanded", [flight.shipID]);
    } else if (flight.phase === "transit") {
      land(pilot, flight);
    } else {
      recheck(pilot, flight);
      beginPhase(pilot, flight, phases[phases.indexOf(flight.phase) + 1]);
    }
  } catch (error) {
    forget(session, flight);
    if (pilot) phaseMessage(pilot, flight, "stopped", 0);
    const reason = error.machoErrorResponse?.payload?.header?.[1]?.[0];
    if (reason) log.info("[cast] Stopped ship " + flight.shipID + " " + reason);
    else log.warn("[cast] Stopped ship " + flight.shipID + ": " + error.message);
  }
}

module.exports = { plot, current, unplot, commit, abort };
