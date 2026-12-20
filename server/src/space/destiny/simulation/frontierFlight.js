"use strict";

// The client predicts attitude separately from velocity in manual mode.
// Keep a ship-local frame so changing thrust doesn't reorient a strafing hull.
const WORLD_UP = { x: 0, y: 1, z: 0 };
const length = (v) => Math.hypot(v.x, v.y, v.z);
const scale = (v, k) => ({ x: v.x * k, y: v.y * k, z: v.z * k });
const add = (a, b) => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const cross = (a, b) => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
});
const unit = (v, fallback) => length(v) > 1e-10 ? scale(v, 1 / length(v)) : fallback;
const limit = (v, max) => Math.max(-max, Math.min(max, v));
function rotate(v, axis, angle) {
  const cos = Math.cos(angle);
  return add(add(scale(v, cos), scale(cross(axis, v), Math.sin(angle))),
    scale(axis, dot(axis, v) * (1 - cos)));
}

function basis(nose, up) {
  const right = unit(cross(up || WORLD_UP, nose),
    unit(cross({ x: 0, y: 0, z: 1 }, nose), { x: 1, y: 0, z: 0 }));
  return { nose, right, up: cross(nose, right) };
}

function world(frame, local) {
  return add(add(scale(frame.right, local.x), scale(frame.up, local.y)),
    scale(frame.nose, local.z));
}

function advanceFlightFrame(entity, dt) {
  const frame = entity.flightFrame;
  const prev = basis(unit(entity.direction, { x: 0, y: 0, z: 1 }), frame.up);
  const step = Math.max(0, entity.maxAngularSpeed || 0) * dt;
  let axis;
  let angle;
  if (frame.axis) {
    axis = unit(world(prev, frame.axis), prev.up);
    angle = step * frame.rate;
  } else if (frame.heading) {
    const target = unit(frame.heading, prev.nose);
    axis = unit(cross(prev.nose, target), prev.up);
    angle = Math.min(step, Math.acos(limit(dot(prev.nose, target), 1)));
  } else {
    const pitchStep = entity.manualPitch == null ? frame.pitchRate * step :
      limit(entity.manualPitch * Math.PI / 2 - Math.asin(limit(prev.nose.y, 1)), step);
    const turn = add(scale(prev.right, -pitchStep), scale(prev.up, entity.manualYawRate * step));
    angle = Math.min(step, length(turn));
    axis = unit(turn, prev.up);
  }
  const nose = unit(rotate(prev.nose, axis, angle), prev.nose);
  let up = rotate(prev.up, axis, angle);
  let roll = frame.roll * step;
  if (!frame.axis && !roll && frame.desiredUp && length(cross(nose, frame.desiredUp)) > 1e-9) {
    const targetUp = basis(nose, frame.desiredUp).up;
    roll = limit(Math.atan2(dot(nose, cross(up, targetUp)), dot(up, targetUp)), step);
  }
  up = rotate(up, nose, roll);
  frame.up = basis(nose, up).up;
  if (frame.axis && frame.pivot) {
    const oldOffset = world(prev, frame.pivot);
    const newOffset = world(basis(nose, frame.up), frame.pivot);
    entity.position = add(entity.position, add(oldOffset, scale(newOffset, -1)));
  }
  entity.direction = nose;
  entity.angularVelocity = scale(add(scale(axis, angle), scale(nose, roll)), dt > 0 ? 1 / dt : 0);
  entity.targetPoint = add(entity.position, scale(nose, 1e16));
  return angle !== 0 || roll !== 0;
}

function applyFlightForces(entity, dt) {
  const frame = entity.flightFrame;
  const thrust = world(basis(entity.direction, frame.up), entity.manualStrafingThrust);
  const acceleration = scale(thrust, (frame.strafeLimit ?? 1) * (1 - frame.brake));
  const afterThrust = add(entity.velocity, scale(acceleration, dt));
  const speed = length(afterThrust);
  const brake = Math.max(0, entity.brakeForce || 0) * frame.brake / Math.max(1, entity.mass);
  const next = speed > 0 ? scale(afterThrust, Math.max(0, 1 - brake * dt / speed)) : afterThrust;
  const dv = add(next, scale(entity.velocity, -1));
  entity.velocity = next;
  entity.position = add(entity.position, scale(dv, 0.5 * dt));
  return length(dv) > 1e-8;
}

module.exports = { advanceFlightFrame, applyFlightForces };
