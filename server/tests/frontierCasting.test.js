"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { fieldFor, quoteCast, LY } = require("../src/services/frontier/castMath");

// Reference readings from the 3869583 QA Testbed with its original hardpoints.
// These inputs are independent of the runtime inventory and map generator.
const fit = {
  field: fieldFor([49, 50, 51]), mass: 6775926.378428573, capacity: 200, charge: 200,
  spare: 323.075, settle: 0, fuel: 168750, generator: 98997,
};
const hop = { between: false, distance: 1e6, tolerance: 1e5 };
const crossing = { between: true, distance: 8e15, tolerance: 6e11 };
function near(actual, expected, epsilon = 1e-7) {
  assert.ok(Math.abs(actual - expected) < epsilon, String(actual) + " vs " + expected);
}

test("QA Testbed aperture depends on the linked torches, including asymmetric pairs", () => {
  assert.deepEqual(fieldFor([51, 49, 50]), fit.field);
  assert.equal(fieldFor([]), undefined);
  assert.equal(fieldFor([49, 49]), undefined);
  assert.equal(fieldFor([51, 52]), undefined);
  assert.deepEqual(fieldFor([49]), { radius: 80, share: 1, count: 1 });
  near(fieldFor([49, 50]).radius, 85.95034051646458);
  near(fieldFor([51, 49]).radius, 154.6059784475967);
  near(fieldFor([50, 51]).radius, 156.76647506895065);
  near(fit.field.radius, 155.98591555713284);
  near(fit.field.share, 2.6275084857001616);
  assert.equal(quoteCast({ ...fit, field: fieldFor([49]) }, hop).reason, "RefuseOverCapacity");
});

test("1,000 km hop prices the whole field and fuel at the staged client's units", () => {
  const { quote, reason } = quoteCast(fit, hop);
  assert.equal(reason, null);
  near(quote.energy, 2.445751774396844);
  near(quote.draw, 0.05991657036813102);
  near(quote.charge_s, 3.772967828148934);
  near(quote.timeline.formation, 15.58705340691838);
  near(quote.timeline.landing, 1.0000000003535334);
  near(quote.charge_need, 7.327738670214058);
  near(quote.fuel_kg, 159.618);
  near(quote.wait_s, 19.934470495989718);
  assert.equal(quote.wall_mw, null);
  assert.equal(quote.fuel_type_id, 98666);
});

test("Sandbox Dawn to Dusk uses the full route, capacitor headroom and generator load", () => {
  const { quote, reason } = quoteCast(fit, crossing);
  assert.equal(reason, null);
  near(quote.charge_mass_kg, 13137542.428500809);
  near(quote.energy, 1813.207398647114);
  near(quote.draw, 69.92494122361191);
  near(quote.charge_s, 17.39816184478619);
  near(quote.transit_s, 10.814923492573275);
  near(quote.charge_need, 103.43880906230739);
  near(quote.wall_mw, 20.589555163293234);
  near(quote.fuel_kg, 3341.3363);
  near(quote.wait_s, 31.619918990474986);
  assert.equal(quote.binding, "charge");
  assert.ok(quote.reaches_m.charge > 2 * LY);
  assert.ok(quote.reaches_m.charge < quote.reaches_m.cistern);
});

test("invalid sizes, charge, fuel, generator, wall and recovery fail without a debit", () => {
  for (const [change, reason] of [
    [{ generator: undefined }, "RefuseNoGenerator"], [{ charge: 100 }, "RefuseCapacitors"],
    [{ spare: 20 }, "RefuseWall"], [{ fuel: 3300 }, "RefuseFuel"],
    [{ settle: 0.1 }, "RefuseSettling"], [{ mass: 20e6 }, "RefuseOverCapacity"],
  ]) {
    const input = { ...fit, ...change };
    const original = structuredClone(input);
    const result = quoteCast(input, crossing);
    assert.equal(result.quote.castable, false);
    assert.equal(result.reason, reason);
    assert.deepEqual(input, original);
  }
  for (const distance of [NaN, Infinity, -1, 0, "12", 1e26]) {
    assert.throws(() => quoteCast(fit, { ...hop, distance }), RangeError);
  }
});
