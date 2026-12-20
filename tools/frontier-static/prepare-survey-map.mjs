import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { cloneSqliteDatabase } from "../../server/src/gameStore/sqliteSnapshot.js";
import { compileMap, digest, directory, hashFile, local, markerName, read, regular } from "./lib/survey-map.mjs";

const require = createRequire(new URL("../../server/package.json", import.meta.url));
const Database = require("better-sqlite3");

function checkStore(file) {
  const db = new Database(regular(file), { readonly: true, fileMustExist: true });
  try {
    assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
    return Object.fromEntries(["accounts", "characters", "items"].map(name =>
      [name, db.prepare("SELECT count(*) AS n FROM " + name).get().n]));
  } finally {
    db.close();
  }
}

function copyTree(source, target) {
  // Disallow shared files, symlinks, junctions and unexpected device nodes.
  fs.mkdirSync(target);
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const out = path.join(target, entry.name);
    if (entry.isDirectory()) copyTree(directory(source, entry.name), out);
    else fs.copyFileSync(regular(path.join(source, entry.name)), out, fs.constants.COPYFILE_EXCL);
  }
}

function verify(root, metadata, files, casting) {
  const saved = read(path.join(root, markerName));
  assert.equal(saved.castingSandbox ?? false, casting, "Wrong survey save type");
  if (!isDeepStrictEqual(metadata, saved.map)) {
    throw new Error("The existing survey save belongs to a different map. Retain it and its original inputs.");
  }
  const data = directory(root, "data");
  for (const [name, bytes] of files) {
    const current = path.join(directory(data, name), "data.json");
    if (hashFile(current) !== digest(bytes)) throw new Error("Survey save map data changed: " + name);
  }
  if (saved.initialCounts || fs.existsSync(path.join(root, "gamestore.sqlite"))) {
    checkStore(path.join(root, "gamestore.sqlite"));
  }
}

async function main() {
  const { values } = parseArgs({
    options: { build: { type: "string" }, prepare: { type: "boolean" }, version: { type: "boolean" },
      "casting-sandbox": { type: "boolean", default: false } },
  });
  if (!/^[1-9]\d+$/.test(values.build ?? "")) throw new Error("Specify --build BUILD");
  const { files, metadata, generatedData } = compileMap(Number(values.build));
  const runtime = directory(local, "frontier-runtime", values.build);
  const owner = read(path.join(runtime, ".evejs-frontier-runtime"));
  assert(owner.kind === "evejs-frontier-runtime" && owner.schemaVersion === 1 &&
    String(owner.build) === values.build && path.resolve(owner.runtimeRoot).toLowerCase() === runtime.toLowerCase() &&
    path.resolve(owner.generatedRoot, "data").toLowerCase() === generatedData.toLowerCase(), "Unrecognized runtime");
  const casting = values["casting-sandbox"];
  if (casting && values.build !== "3869583") throw new Error("Casting requires build 3869583");
  const leaf = casting ? "casting-sandbox" : "survey-map";
  const root = path.join(runtime, leaf);
  const exists = fs.lstatSync(root, { throwIfNoEntry: false });
  if (exists) {
    verify(directory(runtime, leaf), metadata, files, casting);
  } else if (values.prepare) {
    const gameStore = directory(runtime, "gameStore");
    const temp = fs.mkdtempSync(path.join(runtime, "." + leaf + "-"));
    try {
      const data = path.join(temp, "data");
      copyTree(generatedData, data);
      for (const [name, bytes] of files) {
        fs.writeFileSync(regular(path.join(directory(data, name), "data.json")), bytes);
      }
      const sqlite = path.join(gameStore, "gamestore.sqlite");
      let initialCounts = null;
      // The casting sandbox starts from generated static data only.
      if (!casting && fs.existsSync(sqlite)) {
        const backup = path.join(temp, "gamestore.sqlite");
        await cloneSqliteDatabase(regular(sqlite), backup);
        initialCounts = checkStore(backup);
        assert.deepEqual(initialCounts, checkStore(sqlite), "Source counts changed while taking snapshot");
      }
      if (!casting && fs.existsSync(path.join(gameStore, "images"))) {
        copyTree(directory(gameStore, "images"), path.join(temp, "images"));
      }
      fs.writeFileSync(path.join(temp, markerName), JSON.stringify({
        map: metadata, createdAt: new Date().toISOString(), initialCounts,
        ...(casting ? { castingSandbox: true } : {}),
      }, null, 2) + "\n", { flag: "wx" });
      verify(temp, metadata, files, casting);
      assert(!fs.lstatSync(root, { throwIfNoEntry: false }), "Refusing to replace a survey save");
      fs.renameSync(temp, root);
    } catch (error) {
      console.error("Retained incomplete save for inspection at " + temp);
      throw error;
    }
  }
  if (values.version) console.log(metadata.version);
  else console.log(JSON.stringify({
    version: metadata.version, survey: metadata.fingerprint, counts: metadata.counts,
    state: exists ? "verified" : values.prepare ? "initialized" : "preview",
    save: root, placement: "Generated galaxy directions and orbits. Captured positions retained.",
  }, null, 2));
}

main().catch(error => {
  console.error(error instanceof SyntaxError ? "Invalid survey map input" : error.message);
  process.exitCode = 1;
});
