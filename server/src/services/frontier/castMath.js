"use strict";

// Cycle 8 build 3869583. Distances in metres, fuel and mass in kg, charge in MJ.
// Only the surveyed QA Testbed hardpoints are modelled. A refit cannot silently
// get the aperture of a three-torch field with a missing or relocated torch.
const AU = 149597870700;
const LY = 9460730472580800;
const CONTROLLER = 99222;
const TORCH = 99221;
const FUEL = 98666;
const TESTBED = 29;
const MOUNTS = new Map([
  // Sorted template slots -> major radius and volume relative to an 80 m sphere.
  ["49", [80, 1]], ["50", [80, 1]], ["51", [80, 1]],
  ["49,50", [85.95034051646458, 1.1023683793414372]],
  ["49,51", [154.6059784475967, 2.4472676897214485]],
  ["50,51", [156.76647506895065, 2.461656135971839]],
  ["49,50,51", [155.98591555713284, 2.6275084857001616]],
]);

function fieldFor(slots) {
  const field = MOUNTS.get([...slots].sort((a, b) => a - b).join(","));
  return field && { radius: field[0], share: field[1], count: slots.length };
}

function windowSeconds(raw, floor = 1) {
  return floor - (20 - floor) * Math.expm1(-Math.max(0, raw) / 20);
}

function travelCost(ly) {
  return Math.cbrt(ly) * (1 + ly) ** (2 / 3);
}

function reach(energy, mass, surface) {
  if (energy <= surface) return 0;
  const budget = (energy - surface) / (mass * 0.0001878840971273576);
  let lo = 0, hi = budget;
  for (let i = 0; i < 64; i++) {
    const mid = (lo + hi) / 2;
    if (travelCost(mid) > budget) hi = mid;
    else lo = mid;
  }
  return lo * LY;
}

function quoteCast(fit, journey) {
  const { mass, charge, capacity, fuel, spare, settle, field, generator } = fit;
  const { radius, share, count } = field;
  const { distance, between, tolerance } = journey;
  if (![mass, capacity, radius, share, distance, tolerance].every(x => Number.isFinite(x) && x > 0) ||
      ![charge, fuel, spare, settle].every(x => Number.isFinite(x) && x >= 0) || distance > 1e24) {
    throw new RangeError("Invalid casting inputs");
  }

  const ly = distance / LY;
  const area = 4 * Math.PI * radius ** 2;
  const payloadLimit = 5e6 * share;
  const surface = 6.030271105774452e-6 * area;
  const perKg = 0.0001878840971273576 * travelCost(ly);
  const energy = surface + mass * perKg;
  const rated = 25000 * count;
  const chargeEnergy = surface + payloadLimit * perKg;
  const draw = chargeEnergy * 0.0199;
  const chargeTime = windowSeconds(2 * (Math.log1p(count) +
    Math.log1p(0.02 * distance / Math.max(tolerance, radius, 100))) -
    60 * Math.log1p(-Math.min(0.999, draw / capacity)));
  const formation = windowSeconds(Math.max(2, 9 * (radius / 50) ** 2 / count));
  // Local routes have no surveyed stellar gravity or arrival scatter. Use a
  // bounded flight interval and the normal safe destination spawn instead.
  const localLeg = Math.min(distance, 25 * AU);
  const legs = between ? 2 : 1;
  const outside = Math.max(0, distance - legs * localLeg) / LY;
  const transit = windowSeconds(legs * Math.sqrt(localLeg / AU) +
    (outside ? outside * Math.sqrt(travelCost(10) / travelCost(outside)) : 0), 3);
  const landing = 1 + 2 * Math.log1p(radius ** 2 * distance / 1.3764811912527151e20);
  const wall = between ? 23 * (mass / 8e6) ** (2 / 3) : 0;
  // Fixed 98666 fuel properties and generator responses in this build.
  const factor = generator === 95318 ? 13.24847099952477 : 43.54380166467123;
  const unit = 0.985 * 15.57 / factor;
  const bill = kg => Math.ceil(kg * 1e4) / 1e4;
  const open = bill(between ? unit * (2995 * share + 500 * count) : 55 * share + 5 * count);
  const travel = bill(between ? unit * 78.16 * (mass / 4e6) ** 1.25 * ly ** 1.5 :
    12 * Math.cbrt(distance / (10 * AU)));
  const needed = draw + 0.7 * 0.6 * 3e-6 * (50 / 10) * area * chargeTime;
  const wait = 20 * 4.979671811134735 * (generator === 98997 ? 0.2 : 1) +
    484 * Math.min(1, energy / rated);
  const reaches = {
    charge: reach(charge / 0.0199, payloadLimit, surface),
    cistern: reach(2 * capacity / 0.0199, payloadLimit, surface),
    lantern_rating: reach(rated, mass, surface),
  };
  const binding = Object.keys(reaches).sort((a, b) => reaches[a] - reaches[b])[0];
  const reason = settle > 0 ? "RefuseSettling" : !generator ? "RefuseNoGenerator" :
    mass > payloadLimit ? "RefuseOverCapacity" : wall > spare ? "RefuseWall" :
    open + travel > fuel ? "RefuseFuel" :
    needed > charge || energy > rated ? "RefuseCapacitors" : null;
  const quote = {
    distance_m: distance, energy, energy_max: Math.min(rated, capacity / 0.0199),
    draw, charge_s: chargeTime, transit_s: transit, timeline: { charge: chargeTime,
      formation, transit, landing }, aperture_radius_m: radius, binding,
    landing_spread_m: 0, aim_spread_m: 0, route_spread_m: 0, reaches_m: reaches,
    castable: !reason, arrival: null, aim_factor: 1, fuel_units: null, heat_k: null,
    cooldown_s: 0, wait_s: wait, settle_left_s: settle, walled: wall > spare,
    spare_mw: between ? spare : null, wall_mw: between ? wall : null,
    fuel_kg: open + travel, fuel_open_kg: open, fuel_travel_kg: travel,
    fuel_held_kg: fuel, fuel_short: open + travel > fuel, fuel_kind: "crude", fuel_type_id: FUEL,
    no_generator: !generator, overcharge: 0, overcharge_room: 0, overcharge_unbilled: false,
    charge_held: charge, charge_need: needed, charge_energy: chargeEnergy, rating_draw: rated * 0.0199,
    payload_kg: mass, charge_mass_kg: payloadLimit, capacity_kg: payloadLimit,
    over_capacity: mass > payloadLimit,
  };
  return { reason, quote };
}

module.exports = { AU, LY, CONTROLLER, TORCH, TESTBED, FUEL, fieldFor, quoteCast };
