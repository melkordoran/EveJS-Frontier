"use strict";

const path = require("node:path");
const { getObservedUniverse } = require("../../services/frontier/surveyStore");

function mountFrontierSurvey(app, catalog = getObservedUniverse()) {
  if (!catalog) return;
  const assets = new Map([
    ["/", "index.html"], ["/survey.css", "survey.css"], ["/survey.js", "survey.js"],
  ]);
  // Reserve the whole prefix before the generic proxy, including unknown paths.
  app.use("/frontier/survey", (req, res) => {
    const authority = "127.0.0.1:" + req.socket.localPort;
    const origin = req.headers.origin;
    res.set({
      "Cache-Control": "private, no-store",
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    });
    if (req.socket.remoteAddress !== "127.0.0.1" || req.socket.localAddress !== "127.0.0.1" ||
        req.headers.host !== authority || (origin !== undefined && origin !== "http://" + authority) ||
        Object.keys(req.headers).some(key => key === "forwarded" || key.startsWith("x-forwarded-")) ||
        ["cross-site", "same-site"].includes(req.headers["sec-fetch-site"]) ||
        !req.originalUrl.startsWith("/frontier/survey")) {
      return res.sendStatus(403);
    }
    if (!["GET", "HEAD"].includes(req.method)) return res.sendStatus(405);
    if (req.originalUrl.split("?")[0] === "/frontier/survey") return res.redirect("/frontier/survey/");
    if (assets.has(req.path)) {
      return res.sendFile(path.join(__dirname, "../../../assets/frontierSurvey", assets.get(req.path)), { lastModified: false });
    }
    if (req.path === "/catalog.json") return res.json(catalog.snapshot);
    if (req.path === "/route") {
      const { from, to } = req.query;
      if (typeof from !== "string" || typeof to !== "string") return res.sendStatus(400);
      if (!catalog.find(from) || !catalog.find(to)) return res.sendStatus(404);
      return res.json({ path: catalog.route(from, to) });
    }
    return res.sendStatus(404);
  });
}

module.exports = { mountFrontierSurvey };
