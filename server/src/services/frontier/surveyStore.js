"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { compileSurvey } = require("./observedUniverse");
const { isCycle8Build } = require("../../common/frontierBuilds");
const { localChatEnabled } = require("../chat/frontierLocalChat");

const LOCAL = path.resolve(__dirname, "../../../../_local");
const BASE_URL = "http://127.0.0.1:26102/";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const captureMarker = ".evejs-frontier-capture.json";

// Reviewed pair only. The target uses the same schema-15 decoder, public
// descriptors, system states and reserved system IDs as the capture build.
function canReuseSurvey(captureBuild, build) {
  return captureBuild === 3862672 && build === 3869583;
}

function captureDigest(files) {
  return sha(JSON.stringify(files.map(({ name, sha256 }) => [name.split("/").slice(-2).join("/"), sha256])));
}

function directory(parent, leaf) {
  const name = path.join(parent, leaf);
  const stat = fs.lstatSync(name);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe survey directory");
  return name;
}

function loadSurvey(build, local = LOCAL) {
  if (!Number.isSafeInteger(build) || !isCycle8Build(build)) throw new Error("Invalid survey build");
  const base = directory(path.dirname(local), path.basename(local));
  const root = directory(directory(base, "frontier-survey"), String(build));
  const sde = directory(directory(base, "frontier-sde"), String(build));
  const sources = [];
  let total = 0;
  function read(folder, name) {
    const file = path.join(folder, name);
    const stat = fs.lstatSync(file);
    total += stat.size;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
        stat.size > 16 * 1024 * 1024 || total > 64 * 1024 * 1024) {
      throw new Error("Unsafe survey input");
    }
    const bytes = fs.readFileSync(file);
    sources.push({ name: path.relative(base, file).split(path.sep).join("/"), sha256: sha(bytes) });
    return bytes;
  }
  const manifest = JSON.parse(read(sde, "frontier-extraction-manifest.json"));
  const client = manifest.source?.client;
  if (manifest.format !== "evejs-frontier-static-v1" || client?.build !== build ||
      client.appName !== "FRONTIER" || client.channel !== "stillness" ||
      manifest.source.universe?.schema !== 15 || manifest.source.universe.source !== "evejs-local-sandbox-v1") {
    throw new Error("Incompatible survey snapshot");
  }
  function table(name) {
    const bytes = read(sde, name);
    if (sha(bytes) !== manifest.outputs?.[name]?.sha256) throw new Error("Static survey hash mismatch");
    const rows = bytes.toString("utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
    if (new Set(rows.map(row => row._key)).size !== rows.length ||
        rows.some(row => !Number.isSafeInteger(row._key)) || rows.length !== manifest.outputs[name].records) {
      throw new Error("Invalid static survey table");
    }
    return rows;
  }
  function documents(subdir) {
    const folder = directory(root, subdir);
    return fs.readdirSync(folder).filter(name => name.endsWith(".json")).sort()
      .map(name => JSON.parse(read(folder, name)));
  }
  // Captures retain the build actually observed. Imported files must match
  // one pinned observation set. Never combine captures from different builds.
  let capture;
  if (fs.lstatSync(path.join(root, captureMarker), { throwIfNoEntry: false })) {
    capture = JSON.parse(read(root, captureMarker));
    if (capture?.format !== "evejs-frontier-capture-v1" || capture.build !== build ||
        !canReuseSurvey(capture.captureBuild, build)) throw new Error("Unsupported survey import");
  }
  const firstDocument = sources.length;
  const observations = documents("observations");
  const batches = documents("charts");
  const documentsHash = captureDigest(sources.slice(firstDocument));
  if (capture && (capture.documentsHash !== documentsHash ||
      capture.systemState !== manifest.outputs["systemState.jsonl"].sha256 ||
      capture.reservedSystems !== manifest.outputs["mapSolarSystems.jsonl"].sha256)) {
    throw new Error("Imported survey or target map inputs changed");
  }
  const catalog = compileSurvey({
    build: capture?.captureBuild ?? build,
    observations,
    batches,
    states: new Map(table("systemState.jsonl").map(row => [row._key, row.state])),
    reserved: new Set(table("mapSolarSystems.jsonl").map(row => row._key)),
  });
  if (capture) {
    catalog.snapshot.captureBuild = capture.captureBuild;
    catalog.snapshot.build = build;
  }
  return { ...catalog, sources, documentsHash, fingerprint: sha(JSON.stringify(sources)) };
}

let loaded;
function getObservedUniverse() {
  const fingerprint = process.env.EVEJS_FRONTIER_SURVEY_SHA256;
  const version = process.env.EVEJS_FRONTIER_SURVEY_MAP_VERSION;
  if (!fingerprint) {
    if (version) throw new Error("Missing survey fingerprint for generated map");
    return null;
  }
  const config = require("../../config");
  if (!localChatEnabled(config) || config.microservicesPublicBaseUrl !== BASE_URL ||
      config.microservicesRedirectUrl !== BASE_URL || !/^[0-9a-f]{64}$/.test(fingerprint)) {
    throw new Error("Survey access requires a verified local development server");
  }
  if (!loaded) {
    const catalog = loadSurvey(Number(config.clientBuild));
    if (version) {
      const { resolveStoreRoot } = require("../../gameStore/storeRoot");
      const root = resolveStoreRoot();
      const marker = JSON.parse(fs.readFileSync(path.join(root, ".evejs-frontier-survey-map.json"), "utf8")).map;
      if (marker.format !== "evejs-frontier-survey-map-v1" || marker.build !== catalog.snapshot.build ||
          marker.version !== version || marker.fingerprint !== catalog.fingerprint ||
          !version.startsWith("1.0.2-local." + config.clientBuild + ".survey.") ||
          !/^1\.0\.2-local\.\d+\.survey\.s[a-f0-9]{16}$/.test(version)) {
        throw new Error("Generated map version does not match the local survey");
      }
      for (const name of ["solarSystems", "celestials", "stargates", "stargateTypes", "universeDeltas"]) {
        const bytes = fs.readFileSync(path.join(root, "data", name, "data.json"));
        if (sha(bytes) !== marker.hashes[name]) throw new Error("Generated map data changed " + name);
      }
      catalog.snapshot.localMap = { version, counts: marker.counts, placements: marker.placements };
    }
    loaded = catalog;
  }
  if (loaded.fingerprint !== fingerprint || loaded.snapshot.build !== Number(config.clientBuild)) {
    throw new Error("Survey data changed after validation. Restart the server.");
  }
  if ((loaded.snapshot.localMap?.version || "") !== (version || "")) throw new Error("Map mode changed");
  return loaded;
}

module.exports = { getObservedUniverse, loadSurvey, captureMarker, canReuseSurvey };
