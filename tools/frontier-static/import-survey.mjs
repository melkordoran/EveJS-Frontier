import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { signedClientForBuild } from "../frontier-client/signed-clients.mjs";
import { canReuseSurvey, captureMarker, loadSurvey } from "../../server/src/services/frontier/surveyStore.js";
import { directory, hashFile, local, read, regular } from "./lib/survey-map.mjs";

// Reuse observations only. The target's universe pages and tables are always
// built with its own static snapshot, signed code archive and current schema.
function inputs(build) {
  const profile = signedClientForBuild(build);
  assert.equal(profile?.universeSchema, 15, "Missing reviewed map profile");
  const sde = directory(local, "frontier-sde", String(build));
  const contracts = directory(local, "frontier-contracts", String(build));
  const m = read(path.join(sde, "frontier-extraction-manifest.json"));
  const c = read(path.join(contracts, "frontier-contract-manifest.json"));
  assert.equal(m.source.client.build, build);
  assert.equal(m.source.index.sha256, profile.sha256["resfileindex.txt"]);
  assert.equal(m.source.universe.schema, profile.universeSchema);
  assert.equal(c.source.build, build);
  assert.equal(c.source.codeArchive.sha256, profile.sha256["code.ccp"]);
  assert.equal(c.summary.failedDescriptors, 0);
  function verified(root, manifest, name) {
    const hash = hashFile(path.join(root, name));
    assert.equal(hash, manifest.outputs[name].sha256, "Changed import input " + name);
    return hash;
  }
  return {
    systemState: verified(sde, m, "systemState.jsonl"),
    reservedSystems: verified(sde, m, "mapSolarSystems.jsonl"),
    publicDescriptors: verified(contracts, c, "frontier-public-protos.pb"),
  };
}

function main() {
  const { values } = parseArgs({ options: { build: { type: "string" }, from: { type: "string" } } });
  const from = Number(values.from), build = Number(values.build);
  assert(String(from) === values.from && String(build) === values.build && canReuseSurvey(from, build),
    "Specify a reviewed capture pair with --from BUILD --build BUILD");
  directory(path.dirname(local), path.basename(local));
  const parent = directory(local, "frontier-survey");
  const target = path.join(parent, String(build));
  const source = loadSurvey(from);
  assert(!source.snapshot.captureBuild, "Use the original observations");
  const checks = inputs(build);
  assert.deepEqual(checks, inputs(from), "Map inputs differ between builds");
  const marker = {
    format: "evejs-frontier-capture-v1", build, captureBuild: from,
    documentsHash: source.documentsHash, ...checks,
  };
  if (!fs.lstatSync(target, { throwIfNoEntry: false })) {
    const work = fs.mkdtempSync(path.join(parent, "." + build + "-import-"));
    for (const group of ["observations", "charts"]) {
      const src = directory(parent, String(from), group);
      const dst = path.join(work, group);
      fs.mkdirSync(dst);
      const prefix = "frontier-survey/" + from + "/" + group + "/";
      for (const file of source.sources.filter(f => f.name.startsWith(prefix))) {
        const leaf = path.basename(file.name);
        const copy = path.join(dst, leaf);
        fs.copyFileSync(regular(path.join(src, leaf)), copy, fs.constants.COPYFILE_EXCL);
        assert.equal(hashFile(copy), file.sha256, "Observation changed during import");
      }
    }
    fs.writeFileSync(path.join(work, captureMarker), JSON.stringify(marker, null, 2) + "\n", { flag: "wx" });
    assert(!fs.lstatSync(target, { throwIfNoEntry: false }), "Refusing to overwrite existing survey");
    fs.renameSync(work, target);
  }
  directory(parent, String(build));
  assert.deepEqual(read(path.join(target, captureMarker)), marker, "Existing survey belongs to a different capture");
  const result = loadSurvey(build);
  assert.deepEqual(result.snapshot, { ...source.snapshot, build, captureBuild: from },
    "Imported observations differ from source");
  console.log(JSON.stringify({ build, captureBuild: from, counts: result.snapshot.counts, fingerprint: result.fingerprint }));
}

try {
  main();
} catch (error) {
  console.error(error instanceof SyntaxError ? "Invalid survey input" : error.message);
  process.exitCode = 1;
}
