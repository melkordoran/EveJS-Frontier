import { parseArgs } from "node:util";
import { spawnSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { createIsolatedGameStore } from "../../server/tests/helpers/isolatedGameStore.js";
import { compileMap, directory, local, markerName, regular } from "../../tools/frontier-static/lib/survey-map.mjs";

const { values } = parseArgs({ options: { build: { type: "string" }, "casting-only": { type: "boolean" } } });
if (!/^[1-9]\d+$/.test(values.build ?? "")) throw new Error("Specify --build BUILD");
const { files, metadata, generatedData } = compileMap(Number(values.build));
const store = await createIsolatedGameStore({ baselineRoot: path.dirname(generatedData) });
try {
  for (const [name, bytes] of files) {
    fs.writeFileSync(regular(path.join(directory(store.dataDir, name), "data.json")), bytes);
  }
  fs.writeFileSync(path.join(store.storeRoot, markerName), JSON.stringify({ map: metadata }), { flag: "wx" });
  const helper = path.join(import.meta.dirname, "../../server/tests/helpers/isolatedGameStore.js");
  if (values["casting-only"] && values.build !== "3869583") throw new Error("Casting needs build 3869583");
  const test = path.join(import.meta.dirname, values["casting-only"] ? "casting-integration.cjs" :
    "survey-map-integration.test.cjs");
  const result = spawnSync(process.execPath, ["--test", "--require", helper, test], {
    stdio: "inherit", timeout: 180_000,
    env: {
      ...process.env, ...store.env, EVEJS_CLIENT_BUILD: values.build,
      EVEJS_CLIENT_COMPATIBILITY_PROFILE: "frontier", EVEJS_FRONTIER_LOCAL_DEV_GATEWAY: "1",
      EVEJS_FRONTIER_SURVEY_MAP_VERSION: metadata.version, EVEJS_FRONTIER_SURVEY_SHA256: metadata.fingerprint,
      EVEJS_STATIC_JSONL_ROOT: directory(local, "frontier-sde", values.build),
      EVEJS_GAME_SERVER_BIND_HOST: "127.0.0.1", EVEJS_GAME_SERVER_HOST: "127.0.0.1",
      EVEJS_XMPP_SERVER_BIND_HOST: "127.0.0.1", EVEJS_XMPP_CONNECT_HOST: "127.0.0.1",
      EVEJS_SERVER_PORT: "26000", EVEJS_XMPP_SERVER_PORT: "5222",
      EVEJS_MICROSERVICES_BIND_HOST: "127.0.0.1", EVEJS_MICROSERVICES_REDIRECT_URL: "http://127.0.0.1:26102/",
      EVEJS_MICROSERVICES_PUBLIC_BASE_URL: "http://127.0.0.1:26102/",
      EVEJS_NEW_EDEN_SYSTEM_LOADING: "4", EVEJS_SKIP_NPC_STARTUP: "1",
      EVEJS_MARKET_DAEMON_ENABLED: "false", EVEJS_WORMHOLES_ENABLED: "false", EVEJS_LOG_LEVEL: "0",
    },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  store.cleanup();
}
