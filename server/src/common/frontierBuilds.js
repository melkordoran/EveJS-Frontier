"use strict";

// Exact retail builds with the Cycle 8 wire format. New builds require a
// signed client profile and a comparison of the network and data contracts.
const scanLinkBuilds = new Set([3862672, 3869583]);
const chainLinkBuilds = new Set([3856649, ...scanLinkBuilds]);
const builds = new Set([3849587, ...chainLinkBuilds]);

function isCycle8Build(build) {
  return builds.has(Number(build));
}

function hasCreationChainLink(build) {
  return chainLinkBuilds.has(Number(build));
}

// Both the scanner and the Creation RPC error wrapper must use this contract.
function hasScanLinkErrors(build) {
  return scanLinkBuilds.has(Number(build));
}

module.exports = { isCycle8Build, hasCreationChainLink, hasScanLinkErrors };
