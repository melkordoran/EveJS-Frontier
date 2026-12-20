"use strict";

const config = require("../../config");
const { localChatEnabled } = require("../chat/frontierLocalChat");
const registry = require("../chat/sessionRegistry");

// The same development boundary as Local chat, plus the exact build whose
// onboard casting and external-program contracts we checked.
function localCycle8Enabled(settings = config, env = process.env) {
  return Number(settings.clientBuild) === 3869583 &&
    settings.clientCompatibilityProfile === "frontier" &&
    settings.microservicesPublicBaseUrl === "http://127.0.0.1:26102/" &&
    settings.microservicesRedirectUrl === settings.microservicesPublicBaseUrl &&
    localChatEnabled(settings, env);
}

function localGhostEnabled(settings = config, env = process.env) {
  return env.EVEJS_FRONTIER_LOCAL_GHOST_PROTOCOL === "1" && localCycle8Enabled(settings, env);
}

// Terms are requested immediately after login, before character selection.
function localAccountSession(session) {
  return session?.compatibilityProfile === "frontier" &&
    session.socket?.remoteAddress === "127.0.0.1" && !session.socket.destroyed &&
    session._characterControlDisconnected !== true && registry.isRegisteredSession(session) &&
    Number.isSafeInteger(session.userid) && session.userid > 0;
}

// A separate save with a fresh starter. Never change templates just because
// local chat, the survey map or an external program is enabled.
function castingSandboxEnabled() {
  if (process.env.EVEJS_FRONTIER_CASTING_SANDBOX !== "1") return false;
  const path = require("node:path");
  const root = require("../../gameStore/storeRoot").resolveStoreRoot();
  const marker = path.join(root, ".evejs-frontier-survey-map.json");
  if (!localCycle8Enabled() || !process.env.EVEJS_FRONTIER_SURVEY_MAP_VERSION ||
      path.basename(root) !== "casting-sandbox" ||
      JSON.parse(require("node:fs").readFileSync(marker, "utf8")).castingSandbox !== true ||
      !require("./surveyStore").getObservedUniverse()?.snapshot.localMap) {
    throw new Error("Missing isolated casting sandbox");
  }
  return true;
}

module.exports = { localAccountSession, localCycle8Enabled, localGhostEnabled, castingSandboxEnabled };
