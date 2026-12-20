import { parseArgs } from "node:util";
import { loadSurvey } from "../../server/src/services/frontier/surveyStore.js";

try {
  const { values } = parseArgs({
    options: {
      build: { type: "string" },
      fingerprint: { type: "boolean" },
      system: { type: "string" },
      to: { type: "string" },
    },
  });
  if (!/^[1-9]\d+$/.test(values.build ?? "") || (values.to && !values.system)) {
    throw new Error("Usage: npm run frontier:survey -- --build BUILD [--system ID_OR_NAME [--to ID_OR_NAME]]");
  }
  const catalog = loadSurvey(Number(values.build));
  const { snapshot, find, route, fingerprint } = catalog;
  if (values.fingerprint) {
    console.log(fingerprint);
  } else if (values.system) {
    const origin = find(values.system);
    if (!origin || (values.to && !find(values.to))) throw new Error("Unknown survey system");
    const result = values.to
      ? { route: route(origin.id, values.to)?.map(id => find(id).name) ?? null }
      : origin;
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(JSON.stringify({
      build: snapshot.build, captureBuild: snapshot.captureBuild ?? snapshot.build,
      channel: snapshot.channel, origins: snapshot.origins,
      counts: snapshot.counts, fingerprint,
    }, null, 2));
  }
} catch (error) {
  console.error(error instanceof SyntaxError ? "Invalid JSON in survey inputs" : error.message);
  process.exitCode = 1;
}
