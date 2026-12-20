"use strict";

const { isCycle8Build } = require("../../common/frontierBuilds");

const BaseService = require("../baseService");
const config = require("../../config");
const { marshalAssembly } = require("./creationCompatibility");
const { listCharacterItems } = require("../inventory/itemStore");
const { getCreationTemplate } = require("./creationStaticData");
const { unwrapMarshalValue } = require("../_shared/serviceHelpers");
const { localAccountSession, localGhostEnabled } = require("./localCycle8");

// These are separate read-only queries at space entry. The local universe
// does not currently support attaching one Creation to another or quay visits.
class DockingService extends BaseService {
  constructor() {
    super("docking");
  }

  Handle_docked_creations() {
    return marshalAssembly({
      docked: [], docked_out: [], clamp_docked: [],
      ...(Number(config.clientBuild) === 3849587 ? { approvals: {} } : {}),
      can_fly_docked: false,
    });
  }
}

class DockingPointService extends BaseService {
  constructor() {
    super("dockingPointService");
  }

  Handle_get_quay_visit() {
    return null;
  }
}

const TERMS_VERSION = 1;
// Scoped to the authenticated local game connection. No launcher, machine
// grants, character permissions, or persistent account records are changed.
const termsBySession = new WeakMap();

class ExternalProgramTermsService extends BaseService {
  constructor() {
    super("externalProgramTerms");
  }

  Handle_GetTerms(_args, session) {
    const stored = termsBySession.get(session);
    const valid = localGhostEnabled() && localAccountSession(session) &&
      stored?.userID === session.userid && stored.acceptance.version === TERMS_VERSION;
    if (!valid) termsBySession.delete(session);
    return marshalAssembly({ required: true, acceptance: valid ? stored.acceptance : null });
  }

  Handle_AcceptTerms(args, session) {
    const values = unwrapMarshalValue(args);
    if (!localGhostEnabled() || !localAccountSession(session) ||
        !Array.isArray(values) || values.length !== 1 || values[0] !== TERMS_VERSION) {
      return marshalAssembly({ required: true, acceptance: null });
    }
    if (termsBySession.get(session)?.userID !== session.userid) {
      termsBySession.set(session, {
        userID: session.userid,
        acceptance: { version: TERMS_VERSION, accepted_at: new Date().toISOString() },
      });
    }
    return this.Handle_GetTerms([], session);
  }
}

// The Cycle 8 character sheet asks for the inherited and acquired maps
// separately before it reads either memory bank. Local pilots do not yet earn
// skill complexity. Empty maps are the client's initial state for a new pilot.
class FrontierSkillsService extends BaseService {
  constructor() {
    super("skillsMgr");
  }

  Handle_get_complexity_split() {
    return marshalAssembly({ inherited: {}, acquired: {} });
  }

  Handle_get_vault_complexity() {
    return marshalAssembly({});
  }
}

class CreationBasesService extends BaseService {
  constructor() {
    super("creationBases");
  }

  Handle_get_my_parked_creations(_args, session) {
    const owner = Number(session?.characterID || session?.charid);
    const system = Number(session?.solarsystemid || session?._space?.systemID);
    const active = Number(session?.shipid || session?.shipID || session?._space?.shipID);
    const parked = [];
    if (owner > 0 && system > 0 && active > 0) {
      for (const item of listCharacterItems(owner)) {
        if (item.ownerID !== owner || item.itemID === active ||
            item.locationID !== system || item.spaceState?.systemID !== system ||
            !getCreationTemplate(item.typeID)) continue;
        const p = item.spaceState.position;
        const position = [p?.x, p?.y, p?.z];
        parked.push({
          item_id: item.itemID, type_id: item.typeID, name: item.itemName || null,
          position: position.every(Number.isFinite) ? position : null,
          radius_m: item.radius > 0 ? item.radius : null,
        });
      }
    }
    return marshalAssembly(parked);
  }
}

class DistributionService extends BaseService {
  constructor() {
    super("distroMgr");
  }

  Handle_GetDeployedDistributionsForQA() {
    return marshalAssembly([]);
  }
}

// The local companion starts with the client's initial bond and skills.
// No connections to external agents, permission grants or stored sightings.
class CompanionKnowledgeService extends BaseService {
  constructor() {
    super("companionKnowledge");
  }

  Handle_get_my_knowledge() {
    return marshalAssembly({
      bond: 0, trait_limits: { warmth: 2, talkativeness: 2, curiosity: 2 },
      entries: [], exclave: [], places: {}, codex: [], skills: [], time_terms: [],
    });
  }

  Handle_chista_switched_on() {
    return marshalAssembly({ first: false, offline_s: 0 });
  }

  Handle_chista_switched_off() {
    return null;
  }

  Handle_report_seen() {
    return 0;
  }

  Handle_get_strange_remark() {
    return marshalAssembly({});
  }
}

module.exports = config.clientCompatibilityProfile === "frontier" &&
  isCycle8Build(config.clientBuild)
  ? { DockingService, DockingPointService, ExternalProgramTermsService,
      CreationBasesService, DistributionService, CompanionKnowledgeService,
      ...(Number(config.clientBuild) === 3869583 ? { FrontierSkillsService } : {}) } : {};
