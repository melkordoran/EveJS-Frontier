"use strict";

const protobuf = require("protobufjs");
const log = require("../../../utils/logger");
const { bufferFromBytes, encodePayload } = require("./gatewayServiceHelpers");
const { localGhostEnabled } = require("../../../services/frontier/localCycle8");

const prefix = "eve_public.featureflags.api.";
const clientAPI = "client_api_enabled";
// GetRequest.flags and both response flags are field 1. Ignore the optional
// Host and all experiment/assignment data. Only advertise the Settings UI.
const { root } = protobuf.parse(`
  syntax = "proto3";
  message Identifier { string key = 1; }
  message GetRequest { repeated Identifier flags = 1; }
  message Flag { Identifier flag = 1; oneof value { bool bool_value = 2; } }
  message Response { repeated Flag flags = 1; }
`, { keepCase: true });
const request = root.lookupType("GetRequest");
const response = root.lookupType("Response");

function createFrontierFeatureFlags() {
  const handledRequestTypes = [prefix + "GetRequest", prefix + "GetAllRequest"];
  return {
    name: "frontier-feature-flags",
    handledRequestTypes,
    handleRequest(type, envelope, localDevelopment = false) {
      if (!handledRequestTypes.includes(type)) return null;
      const answer = {
        responseTypeName: type.replace(/Request$/, "Response"),
        statusCode: 200, statusMessage: "", responsePayloadBuffer: Buffer.alloc(0),
      };
      // Never use data inside a request to select the development listener.
      if (localDevelopment !== true || !localGhostEnabled()) return answer;
      const all = type === prefix + "GetAllRequest";
      try {
        const payload = bufferFromBytes(envelope?.payload?.value);
        const keys = request.decode(payload).flags;
        if (all && payload.length) throw new Error("GetAllRequest must be empty");
        if (all || keys.some(entry => entry.key === clientAPI)) {
          log.info("[FrontierLocal] Offered client_api_enabled on the development gateway");
          answer.responsePayloadBuffer = encodePayload(response, {
            flags: [{ flag: { key: clientAPI }, bool_value: true }],
          });
        }
      } catch {
        return { ...answer, statusCode: 400, statusMessage: "INVALID_FEATURE_FLAGS_REQUEST" };
      }
      return answer;
    },
  };
}

module.exports = { createFrontierFeatureFlags };
