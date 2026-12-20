"use strict";

const { buildMarshalReal } = require("../stream/primitives");

// Build 3849587, frontier.navigation.flight_input_bundle. Each key can occur
// once per send. Never reflect a received method name into a service call.
const REFUSED = 0;
const APPLIED = 1;
const THROTTLED = -1;
const unit = (n) => Number.isFinite(n) && n >= -1 && n <= 1;
const fraction = (n) => unit(n) && n >= 0;
const vector = (v) => Array.isArray(v) && v.length === 3 &&
  v.every((n) => Number.isFinite(n) && Math.abs(n) <= 1e9);
const optionalVector = (v) => v == null || vector(v);
const setters = new Map([
  // frontier.navigation.const allows reverse thrust to a quarter of cruise.
  ["CmdSetSpeedFraction", (a) => a.length === 1 && unit(a[0]) && a[0] >= -0.25],
  ["CmdSetPitch", (a) => a.length === 1 && unit(a[0])],
  ["CmdSetPitchRate", (a) => a.length === 1 && unit(a[0])],
  ["CmdSetYawRate", (a) => a.length === 1 && unit(a[0])],
  ["CmdSetHeading", (a) => a.length <= 3 && vector(a[0]) &&
    optionalVector(a[1]) && optionalVector(a[2])],
  ["CmdSetDesiredUp", (a) => a.length === 1 && optionalVector(a[0])],
  ["CmdSetRollRate", (a) => a.length <= 2 && unit(a[0]) && optionalVector(a[1])],
  ["CmdSetAxisRate", (a) => a.length <= 3 && vector(a[0]) && unit(a[1]) &&
    (a[1] === 0 || a[0].some(Boolean)) && optionalVector(a[2])],
  ["CmdSetStrafingThrust", (a) => a.length === 1 && vector(a[0])],
  ["CmdSetBrakeFraction", (a) => a.length === 1 && fraction(a[0])],
  ["CmdSetStrafeLimit", (a) => a.length === 1 && unit(a[0])],
  ["CmdLevelRoll", (a) => a.length === 0],
]);

function decodeFlightInputs(args) {
  if (!Array.isArray(args) || args.length < 3 || args.length > 4) return null;
  const [epoch, sequence, calls, predicted] = args;
  if (!(Number.isSafeInteger(epoch) || typeof epoch === "bigint") ||
      epoch < 0 || epoch > 0x7fffffffffffffffn ||
      !Number.isSafeInteger(sequence) || sequence <= 0 || sequence > 0x7fffffff ||
      (predicted != null && !Number.isSafeInteger(predicted)) ||
      !Array.isArray(calls) || !calls.length || calls.length > setters.size) return null;
  const seen = new Set();
  for (const pair of calls) {
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    const [name, values] = pair;
    if (seen.has(name) || !Array.isArray(values) || !setters.get(name)?.(values)) return null;
    seen.add(name);
  }
  return { epoch: BigInt(epoch), sequence, calls };
}

// Limit each pilot independently. A small burst covers two frames arriving
// together. A stale send must never undo a newer command or a stop.
function createFlightInputReceiver() {
  const last = new WeakMap();
  return function receive(session, packet, execute, now = Date.now()) {
    if (!session || !packet) return null;
    const { epoch, sequence, calls } = packet;
    const reply = (tick, code) => [tick, { type: "list", items: calls.map(() => code) }];
    const prev = last.get(session);
    if (prev && (epoch < prev.epoch || (epoch === prev.epoch && sequence <= prev.sequence))) {
      return reply(null, REFUSED);
    }
    const tokens = prev ? Math.min(6, prev.tokens + Math.max(0, now - prev.now) / 20) : 6;
    last.set(session, { epoch, sequence, now, tokens: Math.max(0, tokens - 1) });
    if (tokens < 1) return reply(null, THROTTLED);
    const stamp = execute(packet);
    return Number.isInteger(stamp) ? reply(stamp, APPLIED) : reply(null, REFUSED);
  };
}

function asVector(v) {
  return v ? { x: v[0], y: v[1], z: v[2] } : null;
}

function capped(v, limit) {
  const factor = Math.min(1, limit / (Math.hypot(...v) || 1));
  return v.map((x) => x * factor);
}

function wireValue(value) {
  if (Array.isArray(value)) return value.map((x) => buildMarshalReal(x));
  return value == null ? null : buildMarshalReal(value);
}

function applyFlightInputs(entity, packet, clearTrackingState) {
  const id = entity.itemID;
  const updates = [["SetCommandSequence", [id, packet.sequence]]];
  for (const [method, values] of packet.calls) {
    const name = method.slice(3);
    const [value, extra, pivot] = values;
    let wire = values;
    // DesiredUp, LevelRoll and StrafeLimit only modify an existing frame.
    const manual = name === "SetSpeedFraction" ? value < 0
      : !["SetDesiredUp", "LevelRoll", "SetStrafeLimit"].includes(name);
    if (!entity.flightFrame && manual) {
      clearTrackingState(entity);
      entity.manualFlightActive = true;
      entity.mode = "GOTO";
      entity.flightFrame = { up: null, roll: 0, pitchRate: 0, brake: 0, strafeLimit: null };
    }
    const frame = entity.flightFrame;
    switch (name) {
      case "SetSpeedFraction":
        entity.speedFraction = value;
        if (value > 0 && entity.mode === "STOP") {
          entity.mode = "GOTO";
          entity.targetPoint = {};
          for (const axis of ["x", "y", "z"]) {
            entity.targetPoint[axis] = entity.position[axis] + entity.direction[axis] * 1e16;
          }
        }
        break;
      case "SetHeading":
        frame.axis = null;
        frame.heading = value.some(Boolean) ? asVector(value) : null;
        frame.desiredUp = frame.heading ? asVector(extra) : null;
        frame.pitchRate = entity.manualYawRate = 0;
        entity.manualPitch = null;
        // The third input is the client's angular-rate estimate. The native
        // SetHeading setter takes only the facing vector and optional up.
        wire = values.slice(0, 2);
        break;
      case "SetDesiredUp":
        if (frame) frame.desiredUp = asVector(value);
        break;
      case "SetPitch":
      case "SetPitchRate":
      case "SetYawRate":
        frame.axis = frame.heading = null;
        if (name === "SetYawRate") entity.manualYawRate = value;
        else {
          entity.manualPitch = name === "SetPitch" ? value : null;
          frame.pitchRate = name === "SetPitchRate" ? value : 0;
        }
        break;
      case "SetRollRate":
      case "LevelRoll":
        if (frame) {
          frame.axis = null;
          frame.roll = value ?? 0;
          frame.desiredUp = name === "LevelRoll" ? { x: 0, y: 1, z: 0 } : asVector(extra);
        }
        break;
      case "SetAxisRate":
        frame.heading = frame.desiredUp = entity.manualPitch = null;
        frame.pitchRate = frame.roll = entity.manualYawRate = 0;
        frame.axis = extra ? asVector(value) : null;
        frame.rate = extra;
        frame.pivot = pivot ? asVector(capped(pivot, Math.max(0, entity.radius || 0))) : null;
        break;
      case "SetStrafingThrust": {
        const acceleration = Math.max(0, entity.maxVelocity) / Math.max(0.05, entity.agilitySeconds);
        wire = [capped(value, acceleration)];
        entity.manualStrafingThrust = asVector(wire[0]);
        break;
      }
      case "SetBrakeFraction":
        frame.brake = value;
        break;
      case "SetStrafeLimit":
        if (frame) frame.strafeLimit = value < 0 ? null : value;
        break;
    }
    updates.push([name, [id, ...wire.map(wireValue)]]);
  }
  updates.push(["SetCommandSequence", [id, 0]]);
  return updates;
}

module.exports = { decodeFlightInputs, createFlightInputReceiver, applyFlightInputs };
