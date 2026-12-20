const path = require("path");

const config = require("../../config");
const { hasCreationChainLink, hasScanLinkErrors } = require("../../common/frontierBuilds");
const BaseService = require(path.join(__dirname, "../baseService"));
const log = require(path.join(__dirname, "../../utils/logger"));
const {
  throwWrappedObject,
  throwWrappedUserError,
} = require(path.join(__dirname, "../../common/machoErrors"));
const {
  buildCreationDiagnostic,
  buildCreationSnapshot,
  marshalAssembly,
  normalizePositiveInteger,
  resolveSessionCharacterID,
} = require(path.join(__dirname, "./creationCompatibility"));
const {
  buildDict,
  buildList,
  currentFileTime,
  unwrapMarshalValue,
} = require(path.join(__dirname, "../_shared/serviceHelpers"));
const {
  commitCreationDraft,
  ensureCreationState,
  isCreationModuleOnline,
  projectAssembly,
  readCreationState,
  setCreationPowerState,
} = require(path.join(__dirname, "./creationRuntime"));
const {
  dispatchCreationAbility,
  normalizeAbilityId,
} = require(path.join(__dirname, "./creationAbilityRuntime"));
const {
  registerFallbackCreationAbilityHandlers,
} = require(path.join(__dirname, "./creationAbilityHandlers"));
const {
  registerCreationChargeAbilityHandlers,
} = require(path.join(__dirname, "./creationChargeAbilityHandlers"));
const {
  getCreationModuleChargeState,
} = require(path.join(__dirname, "./creationChargeRuntime"));
const {
  registerIffAbilityHandlers,
} = require(path.join(__dirname, "./iffAbilityHandlers"));
const {
  registerScanningAbilityHandlers,
} = require(path.join(__dirname, "./scanningAbilityHandlers"));
const { registerHeadlightHandlers, refreshHeadlights } = require("./headlightAbilityHandlers");

// Behavior handlers must be registered before any get_creation snapshot is
// built: module ability advertisement reads the handler registry.
registerFallbackCreationAbilityHandlers();
registerCreationChargeAbilityHandlers();
registerIffAbilityHandlers();
registerScanningAbilityHandlers();
registerHeadlightHandlers();

const CREATION_ERROR_CLASS = "frontier.creation.common.errors.CreationError";
const CREATION_ERROR_GENERIC = "CreationError_Generic";
const CREATION_ERROR_UNKNOWN = "CreationError_UnknownCreation";

function throwCreationError(reason = CREATION_ERROR_GENERIC) {
  const normalized = String(reason || CREATION_ERROR_GENERIC);
  throwWrappedObject(
    CREATION_ERROR_CLASS,
    [normalized],
    { msg: normalized },
  );
}

/**
 * Marshalled kwargs arrive as a dict wrapper; ability handlers expect a
 * plain object keyed by the client's parameter names.
 */
function normalizeAbilityKwargs(kwargs) {
  const unwrapped = unwrapMarshalValue(kwargs);
  if (!unwrapped || typeof unwrapped !== "object" || Array.isArray(unwrapped)) {
    return {};
  }
  return unwrapped;
}
const {
  findShipItemById,
  findItemById,
} = require(path.join(__dirname, "../inventory/itemStore"));
const { buildAssemblyNetwork, simulateAssemblyPower } = require("./assemblyRuntime");
const { getAssemblyTemplate } = require("./creationStaticData");
const { TESTBED } = require("./castMath");

function refreshTestbedPower(session, itemID, state) {
  if (Number(config.clientBuild) === 3869583 && state?.templateID === TESTBED &&
      session?._space?.shipID === itemID && require("./localCycle8").localCycle8Enabled()) {
    require("./castRecharge").notifyNetwork(session, itemID);
  }
}

function resolveOwnedCreationItem(requestedItemID, session) {
  const itemID = normalizePositiveInteger(requestedItemID);
  const characterID = resolveSessionCharacterID(session);
  if (!itemID || !characterID) {
    return null;
  }

  const item = findShipItemById(itemID);
  if (!item || normalizePositiveInteger(item.ownerID) !== characterID) {
    return null;
  }

  return { item, characterID };
}

function resolveOwnedCreation(requestedItemID, session) {
  const owned = resolveOwnedCreationItem(requestedItemID, session);
  if (!owned) {
    throwCreationError(CREATION_ERROR_UNKNOWN);
  }

  const ensured = ensureCreationState(owned.item, owned.characterID);
  if (!ensured.success) {
    const expectedUnknown = [
      "CREATION_ITEM_NOT_OWNED",
      "CREATION_TEMPLATE_NOT_FOUND",
    ].includes(String(ensured.errorMsg || ""));
    const message =
      `[creation] get_creation ${expectedUnknown ? "unknown" : "failed"} ` +
      `ship=${owned.item.itemID} type=${owned.item.typeID} ` +
      `reason=${ensured.errorMsg || "unknown"}`;
    if (expectedUnknown) {
      log.info(message);
    } else {
      log.warn(message);
    }
    if (expectedUnknown) {
      throwCreationError(CREATION_ERROR_UNKNOWN);
    }
    throwCreationError(CREATION_ERROR_GENERIC);
  }

  if (ensured.data.seeded) {
    log.info(
      `[creation] Seeded ship=${owned.item.itemID} type=${owned.item.typeID} ` +
      `modules=${ensured.data.state.modules.length} ` +
      `hardpoints=${ensured.data.state.hardpoints.length}`,
    );
  }

  return buildCreationSnapshot(
    ensured.data.item,
    owned.characterID,
    ensured.data.state,
    ensured.data.template,
    {
      getLoadedCharge(moduleItemID) {
        const loaded = getCreationModuleChargeState(
          owned.characterID,
          moduleItemID,
        );
        if (!loaded.success || !loaded.data.item) {
          return null;
        }
        return {
          count: loaded.data.quantity,
          typeID: loaded.data.item.typeID,
        };
      },
    },
  );
}

function unpackArgs(args) {
  const unpacked = unwrapMarshalValue(args);
  return Array.isArray(unpacked) ? unpacked : [unpacked];
}

function diagnosticList(diagnostics) {
  return buildList((Array.isArray(diagnostics) ? diagnostics : [])
    .map((diagnostic) => buildCreationDiagnostic(diagnostic)));
}

function getSessionFileTime(session) {
  return (
    session &&
    session._space &&
    typeof session._space.simFileTime === "bigint"
  ) ? session._space.simFileTime : currentFileTime();
}

function buildServerTimeResult(serverTime) {
  return buildDict([["server_time", serverTime || currentFileTime()]]);
}

class CreationService extends BaseService {
  constructor() {
    super("creation");
  }

  Handle_get_creation(args, session) {
    const [requestedItemID] = unpackArgs(args);
    return resolveOwnedCreation(requestedItemID, session);
  }

  Handle_get_creation_network(args, session) {
    const [creationID] = unpackArgs(args);
    const owned = resolveOwnedCreationItem(creationID, session);
    if (!owned) throwCreationError(CREATION_ERROR_UNKNOWN);
    const result = ensureCreationState(owned.item, owned.characterID);
    if (!result.success || !result.data.state.templateID) throwCreationError(CREATION_ERROR_UNKNOWN);
    const scene = session?._space ? require("../../space/runtime").getSceneForSession(session) : null;
    const entity = scene?.getShipEntityForSession(session);
    const charge = entity?.itemID === owned.item.itemID
      ? entity.capacitorChargeRatio : result.data.item.conditionState?.charge;
    const bankRate = Number(config.clientBuild) === 3869583 && result.data.state.templateID === TESTBED
      ? require("./castRecharge").networkRate(session, entity, result.data.item, result.data.state) : 0;
    const network = buildAssemblyNetwork(owned.item.itemID, result.data.state,
      Number(getSessionFileTime(session)) / 1e7, (id) => isCreationModuleOnline(findItemById(id)), charge, bankRate);
    if (hasCreationChainLink(config.clientBuild)) {
      // The local store resolves immediately. No external signing or retry job.
      network.chain_link = "ok";
      network.chain_retry_at = null;
    }
    return marshalAssembly(network);
  }

  Handle_retry_chain_link(args, session) {
    const [creationID] = unpackArgs(args);
    const owned = resolveOwnedCreationItem(creationID, session);
    if (!hasCreationChainLink(config.clientBuild) || !owned || !readCreationState(owned.item)?.templateID) {
      throwCreationError(CREATION_ERROR_UNKNOWN);
    }
    return marshalAssembly({ link: "ok", retry_in: 0, started: false });
  }

  Handle_get_docked_creation_network(args, session) {
    return this.Handle_get_creation_network(args, session);
  }

  Handle_simulate_management_draft(args, session) {
    const [id, changes, intended] = unpackArgs(args);
    const owned = resolveOwnedCreationItem(id, session);
    if (!owned) throwCreationError(CREATION_ERROR_UNKNOWN);
    const state = readCreationState(owned.item);
    if (!state?.templateID) return null;
    const preview = changes?.length
      ? projectAssembly(owned.item, state, getAssemblyTemplate(state.templateID), changes)
      : { state };
    if (preview.diagnostic || !Array.isArray(changes)) return null;
    const solution = simulateAssemblyPower(preview.state, intended);
    return solution ? marshalAssembly(solution) : null;
  }

  Handle_build_plan_read(args, session) {
    const [creationID] = unpackArgs(args);
    const owned = resolveOwnedCreationItem(creationID, session);
    if (!owned) throwCreationError(CREATION_ERROR_UNKNOWN);
    // No queued construction jobs or assigned remote builders in the
    // local sandbox. This is the initial BuildPlan, not a mutation.
    return marshalAssembly({
      plan: { entries: [], assigned: [], links: [], next_entry_id: 1 },
      builders: [], free_ports: [],
    });
  }

  Handle_invoke_action(args, session, kwargs) {
    // Cycle 8 retained the action identifier and keyword arguments for these actions.
    return this.Handle_activate_ability(args, session, kwargs);
  }

  Handle_commit_management_draft(args, session) {
    const [requestedItemID, changes, links] = unpackArgs(args);
    const owned = resolveOwnedCreationItem(requestedItemID, session);
    if (!owned) {
      return diagnosticList([{
        code: "item_unavailable",
        severity: "blocker",
        params: { reason: "CREATION_NOT_FOUND" },
      }]);
    }

    const result = commitCreationDraft(
      owned.item,
      owned.characterID,
      changes,
      session,
      links,
    );
    if (result.success && result.data.state.templateID && typeof session?.sendNotification === "function") {
      try {
        session.sendNotification("OnCreationChanged", "clientID",
          [requestedItemID, this.Handle_get_creation([requestedItemID], session)]);
        session.sendNotification("OnCreationNetwork", "clientID",
          [requestedItemID, this.Handle_get_creation_network([requestedItemID], session)]);
      } catch (error) {
        log.warn(`[creation] Committed fitting notification failed for ship=${requestedItemID}: ${error.message}`);
      }
    }
    log.info(
      `[creation] commit_management_draft ship=${owned.item.itemID} ` +
      `changes=${Array.isArray(changes) ? changes.length : 0} ` +
      `accepted=${result.success === true} diagnostics=${result.diagnostics.length}`,
    );
    return diagnosticList(result.diagnostics);
  }

  Handle_take_command(args, session) {
    const [requestedItemID] = unpackArgs(args);
    const owned = resolveOwnedCreationItem(requestedItemID, session);
    log.info(
      `[creation] take_command ship=${normalizePositiveInteger(requestedItemID)} ` +
      `accepted=${Boolean(owned)}`,
    );
    return Boolean(owned);
  }

  Handle_set_power_state(args, session) {
    const [requestedItemID, poweredOff] = unpackArgs(args);
    const owned = resolveOwnedCreationItem(requestedItemID, session);
    if (!owned) {
      return false;
    }
    const result = setCreationPowerState(
      owned.item,
      owned.characterID,
      poweredOff === true,
    );
    if (result.success && result.data.state.templateID) {
      refreshHeadlights(session, owned.item.itemID, result.data.state);
      refreshTestbedPower(session, owned.item.itemID, result.data.state);
    }
    log.info(
      `[creation] set_power_state ship=${owned.item.itemID} ` +
      `poweredOff=${poweredOff === true} accepted=${result.success === true}`,
    );
    return result.success === true
      ? buildServerTimeResult(getSessionFileTime(session))
      : false;
  }

  /**
   * activate_ability(creation_id, module_item_id, ability_id, **params).
   * Ability arguments arrive as marshalled kwargs; dispatch is registry
   * driven so only abilities with a complete handler (and advertised on the
   * module) can execute. Successful abilities return a dict carrying
   * server_time plus any ability-specific payload (e.g. scan_response).
   */
  Handle_activate_ability(args, session, kwargs) {
    const values = unpackArgs(args);
    const requestedItemID = normalizePositiveInteger(values[0]);
    const moduleItemID = normalizePositiveInteger(values[1]);
    const ability = normalizeAbilityId(values[2]);
    const owned = resolveOwnedCreationItem(requestedItemID, session);
    if (!owned) {
      log.warn(
        `[creation] activate_ability rejected ship=${requestedItemID} ` +
        `module=${moduleItemID} ability=${ability || "<empty>"} reason=CREATION_NOT_FOUND`,
      );
      return false;
    }

    const ensured = ensureCreationState(owned.item, owned.characterID);
    if (!ensured.success) {
      log.warn(
        `[creation] activate_ability rejected ship=${requestedItemID} ` +
        `module=${moduleItemID} ability=${ability} ` +
        `reason=${ensured.errorMsg || "CREATION_STATE_UNAVAILABLE"}`,
      );
      return false;
    }

    const result = dispatchCreationAbility({
      ability,
      kwargs: normalizeAbilityKwargs(kwargs),
      session,
      creationContext: {
        item: ensured.data.item,
        state: ensured.data.state,
        template: ensured.data.template,
        characterID: owned.characterID,
      },
      moduleItemID,
    });
    log.info(
      `[creation] activate_ability ship=${requestedItemID} ` +
      `module=${moduleItemID} ability=${ability} accepted=${result.success === true} ` +
      `reason=${result.success ? "OK" : result.errorMsg || "UNKNOWN"}`,
    );
    if (result.success !== true) {
      if (hasScanLinkErrors(config.clientBuild) && ability === "directional_scan" &&
          ensured.data.state.templateID && result.scanError) {
        // This client reads UserError.msg before attempting to decode a scan.
        throwWrappedUserError(result.scanError);
      }
      return false;
    }
    if (ensured.data.state.templateID && (ability === "online" || ability === "offline")) {
      refreshHeadlights(session, requestedItemID, ensured.data.state);
      refreshTestbedPower(session, requestedItemID, ensured.data.state);
    }
    const data = result.data || {};
    const entries = [[
      "server_time",
      data.serverTime || getSessionFileTime(session),
    ]];
    for (const [key, value] of Object.entries(data)) {
      if (key !== "serverTime") {
        entries.push([key, value]);
      }
    }
    return buildDict(entries);
  }
}

module.exports = CreationService;
module.exports.buildCreationSnapshot = buildCreationSnapshot;
module.exports.resolveOwnedCreation = resolveOwnedCreation;
module.exports.resolveOwnedCreationItem = resolveOwnedCreationItem;
module.exports.resolveSessionCharacterID = resolveSessionCharacterID;
