"use strict";

const { isCycle8Build } = require("../../../common/frontierBuilds");
const protobuf = require("protobufjs");
const { bufferFromBytes, encodePayload } = require("./gatewayServiceHelpers");

// Wire shapes used by the Cycle 8 exploration API. Names of embedded records
// are local to this root. The gateway envelope uses the public API names.
const PREFIX = "eve_public.exploration.api.";
const { root } = protobuf.parse(`
  syntax = "proto3";
  package eve_public.exploration.api;
  message Page { uint32 size = 1; string token = 2; }
  message NextPage { string token = 1; }
  message Specification {
    uint32 major = 1; uint32 minor = 2; uint32 patch = 3;
    repeated string prerelease_tags = 4; repeated string build_tags = 5;
  }
  message Identifier { uint64 sequential = 1; }
  message Vector3 { double x = 1; double y = 2; double z = 3; }
  message Site {
    uint64 id = 1; uint32 resolution = 2; uint64 feature_id = 3;
    uint64 cluster_id = 4; Vector3 position = 5; uint32 ecosystem_id = 6;
    uint32 type_id = 7; repeated uint32 regolith_type_ids = 8;
    repeated string asteroid_kinds = 9;
  }
  message SystemKnowledge {
    uint64 revision = 1; bool complete = 2; repeated uint64 visited_system_ids = 3;
  }
  message GetKnownUniverseRequest { Page page = 1; }
  message GetKnownUniverseResponse {
    Specification bundle_version = 1; bytes payload = 2; NextPage next_page = 3;
    uint64 total_systems = 4; SystemKnowledge knowledge = 5;
  }
  message GetSystemDetailRequest { Identifier solar_system = 1; }
  message GetSystemDetailResponse { Specification bundle_version = 1; bytes payload = 2; }
  message GetSystemSitesRequest { Identifier solar_system = 1; }
  message GetSystemSitesResponse { Specification bundle_version = 1; repeated Site sites = 2; }
  message GetSystemSurveyRequest { Identifier solar_system = 1; }
  message Signature {
    uint64 id = 1; uint32 kind = 2; uint32 level = 3; Vector3 position = 4; string name = 6;
  }
  message GetSystemSurveyResponse {
    repeated Signature signatures = 1;
    bool fog_enabled = 2; repeated Identifier charted_planets = 7; bool survey_complete = 5;
  }
`, { keepCase: true });

function loadSandbox(build) {
  const { TABLE, readStaticTable, readStaticRows } = require("../../../services/_shared/referenceData");
  const data = readStaticTable("universeDeltas");
  if (data.source?.buildNumber !== build || data.source?.universe?.schema !== 15 ||
      data.source?.universe?.source !== "evejs-local-sandbox-v1") {
    throw new Error("Missing Cycle 8 universe data");
  }
  const observed = require("../../../services/frontier/surveyStore").getObservedUniverse();
  if ((data.source.survey?.version || null) !== (observed?.snapshot.localMap?.version || null)) {
    throw new Error("Runtime and exploration map versions disagree");
  }
  return {
    observed,
    pages: data.rows,
    sites: readStaticRows(TABLE.LANDSCAPE_SITES),
    planets: readStaticRows(TABLE.CELESTIALS).filter((c) => c.groupID === 7),
  };
}

// Deliberately separate chart knowledge from playable system geometry.
// Published descriptor values are LAGRANGE_POINT = 5 and LOCATED = 1.
function observedSurvey(system) {
  return {
    fog_enabled: true,
    survey_complete: false,
    charted_planets: system.objects
      .filter(object => object.kind === "planet" && object.header?.some(h => h.text === "100%"))
      .map(object => ({ sequential: object.id })),
    signatures: system.landmarks
      .filter(mark => mark.kind === "lagrange_point" && mark.itemId)
      .map(({ itemId, name, positionM: [x, y, z] }) => ({
        id: itemId, name, kind: 5, level: 1, position: { x, y, z },
      })),
  };
}

function createFrontierExplorationService(load = loadSandbox, build = Number(require("../../../config").clientBuild)) {
  if (!isCycle8Build(build)) throw new Error("Unknown exploration protocol build");
  const handledRequestTypes = ["KnownUniverse", "SystemDetail", "SystemSites", "SystemSurvey"]
    .map((operation) => `${PREFIX}Get${operation}Request`);
  let sandbox;
  return {
    name: "frontier-exploration",
    handledRequestTypes,
    handleRequest(type, envelope) {
      if (!handledRequestTypes.includes(type)) return null;
      const responseTypeName = type.replace(/Request$/, "Response");
      const fail = (statusCode, statusMessage) => ({
        responseTypeName, statusCode, statusMessage, responsePayloadBuffer: Buffer.alloc(0),
      });
      let request;
      try {
        request = root.lookupType(type).decode(bufferFromBytes(envelope?.payload?.value));
      } catch {
        return fail(400, "INVALID_EXPLORATION_REQUEST");
      }
      sandbox ??= load(build);
      const { pages, sites, planets } = sandbox;
      const known = type === PREFIX + "GetKnownUniverseRequest";
      // Starter hydration happens before the pilot is selected. This sandbox
      // has one shared, fully charted map, with no per-pilot private state.
      const token = request.page?.token || "";
      const page = known
        ? (token ? pages.find((p) => token === `${p.version}/${p._key}`) : pages[0])
        : pages.find((p) => p._key === Number(request.solar_system?.sequential));
      const expected = sandbox.observed?.snapshot.localMap?.version || `1.0.2-local.${build}`;
      if (page && (page.version !== expected || page.schema !== 15)) {
        return fail(503, "INCOMPATIBLE_UNIVERSE_BUNDLE");
      }
      // Keep real survey completeness separate from local map visibility.
      if (type === PREFIX + "GetSystemSurveyRequest" &&
          sandbox.observed?.snapshot.build === build) {
        const observed = sandbox.observed.find(String(request.solar_system?.sequential));
        if (observed?.chart) {
          return {
            statusCode: 200, statusMessage: "", responseTypeName,
            responsePayloadBuffer: encodePayload(root.lookupType(responseTypeName), observedSurvey(observed)),
          };
        }
      }
      if (!page) return known ? fail(400, "INVALID_PAGE_TOKEN") : fail(404, "UNKNOWN_SYSTEM");
      const version = { major: 1, minor: 0, patch: 2, prerelease_tags: expected.slice(6).split(".") };
      let response;
      if (type === PREFIX + "GetSystemSitesRequest") {
        response = {
          bundle_version: version,
          sites: sites.filter((site) => site.solarSystemID === page._key).map((site) => ({
            id: site.itemID, resolution: 2, feature_id: site.featureID,
            position: site.position, ecosystem_id: site.ecosystemID, type_id: site.typeID,
          })),
        };
      } else if (type === PREFIX + "GetSystemSurveyRequest") {
        response = {
          fog_enabled: false, survey_complete: true,
          charted_planets: planets.filter((p) => p.solarSystemID === page._key)
            .map((p) => ({ sequential: p.itemID })),
        };
      } else {
        response = { bundle_version: version, payload: Buffer.from(page.payload, "base64") };
        if (known) {
          // One page is one system, satisfying every positive page size.
          const next = pages[pages.indexOf(page) + 1];
          if (next) response.next_page = { token: `${next.version}/${next._key}` };
          response.total_systems = pages.length;
          response.knowledge = { revision: 1, complete: true, visited_system_ids: pages.map((p) => p._key) };
        }
      }
      return {
        statusCode: 200, statusMessage: "", responseTypeName,
        responsePayloadBuffer: encodePayload(root.lookupType(responseTypeName), response),
      };
    },
  };
}

module.exports = { createFrontierExplorationService, root };
