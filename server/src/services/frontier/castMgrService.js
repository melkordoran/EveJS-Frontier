"use strict";

const BaseService = require("../baseService");
const { localCycle8Enabled } = require("./localCycle8");
const { unwrapMarshalValue } = require("../_shared/serviceHelpers");
const { throwWrappedUserError: refuse } = require("../../common/machoErrors");
const { marshalAssembly: wire } = require("./creationCompatibility");
const { pilotFor, powerFor } = require("./castFitting");
const space = require("./castSpace");
const casts = require("./castRuntime");

function argsOf(args) {
  const values = unwrapMarshalValue(args);
  return (Array.isArray(values) ? values : [values]).map(value =>
    typeof value === "bigint" && Number.isSafeInteger(Number(value)) ? Number(value) : value);
}

class CastMgrService extends BaseService {
  constructor() { super("castMgr"); }

  Handle_sites(args, session) { return wire(space.describeSites(pilotFor(session))); }
  Handle_cast_heading(args, session) { return wire(space.heading(pilotFor(session).entity)); }
  Handle_system_inputs(args, session) {
    pilotFor(session);
    const body = space.body(argsOf(args)[0]);
    return body ? wire([body[5], body[4], body[3]]) : null;
  }
  Handle_route(args, session) {
    pilotFor(session);
    const [from, to] = argsOf(args);
    return wire(space.route(from, to));
  }
  Handle_arrival_certainty(args, session) {
    const pilot = pilotFor(session);
    return space.route(pilot.systemID, argsOf(args)[0]) ? 1 : 0;
  }
  Handle_cast_state(args, session) {
    const power = powerFor(pilotFor(session));
    return wire({ running: power?.generators.map(m => m.itemID) || [], settle_left_s: power?.settle || 0 });
  }
  Handle_spare_power(args, session) { return powerFor(pilotFor(session))?.spare || 0; }
  Handle_overcharge_room() { return 0; }
  Handle_deployable() { return 0; }
  Handle_deploy_kit() { return 0; }
  Handle_lantern_charges() { return wire({}); }
  Handle_initiate_static() { refuse("RefuseNoCastingVector"); }
  Handle_cast_static() { refuse("RefuseNoCastingVector"); }
  Handle_deploy() { refuse("RefuseNoCastingVector"); }
  Handle_set_lantern_facing() { refuse("RefuseNoCastingVector"); }
  Handle_static_layout() { return null; }
  Handle_formation_preview() { return null; }

  Handle_plot_system(args, session) {
    const [id, controller] = argsOf(args);
    return wire(casts.plot(session, { kind: "system", id }, controller).plot);
  }
  Handle_plot_site(args, session) {
    const [id, controller] = argsOf(args);
    return wire(casts.plot(session, { kind: "site", id }, controller).plot);
  }
  Handle_plot_hop(args, session) {
    const [distance, aim, controller] = argsOf(args);
    return wire(casts.plot(session, { kind: "hop", distance, aim }, controller).plot);
  }
  Handle_plotted(args, session) {
    const flight = casts.current(pilotFor(session));
    return flight && !flight.phase ? wire(flight.plot) : null;
  }
  Handle_unplot(args, session) { return casts.unplot(session); }
  Handle_auto_align(args, session) { return Boolean(this.Handle_plotted(args, session)); }
  Handle_commit_plot(args, session) { return wire(casts.commit(session)); }
  Handle_charging(args, session) { return casts.current(pilotFor(session))?.phase === "charge"; }
  Handle_abort(args, session) { return casts.abort(session); }
  Handle_landing_seen() { return null; }
}

module.exports = localCycle8Enabled() ? CastMgrService : {};
