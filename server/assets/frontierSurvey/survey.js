"use strict";

const el = id => document.getElementById(id);
const text = (id, value) => { el(id).textContent = value; };
function node(tag, value, className) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value != null) element.textContent = value;
  return element;
}
function button(label, action) {
  const element = node("button", label);
  element.type = "button";
  element.addEventListener("click", action);
  return element;
}
const fieldList = entries => (entries || []).map(entry =>
  [entry.caption, entry.text].filter(Boolean).join(" ")).join(" · ");
const human = kind => kind.replaceAll("_", " ").replace(/^\w/, c => c.toUpperCase());

async function read(url) {
  const response = await fetch(url, { cache: "no-store", credentials: "omit" });
  if (!response.ok) throw new Error("Survey request failed");
  return response.json();
}

function surveyView(data) {
  const { counts, origins, systems, legs, ranges } = data;
  const playable = data.localMap;
  const byId = new Map(systems.map(system => [system.id, system]));
  const anchor = byId.get(origins[0].id);
  const distance = new Map([[anchor.id, 0]]);
  for (const { a, b, ly } of ranges) {
    if (a === anchor.id) distance.set(b, ly);
    if (b === anchor.id) distance.set(a, ly);
  }
  const ordered = [...systems].sort((a, b) =>
    (distance.get(a.id) ?? Infinity) - (distance.get(b.id) ?? Infinity) ||
    a.name.localeCompare(b.name, "en"));
  const connected = new Set(legs.flatMap(leg => [leg.from, leg.to]));
  let selected = anchor;
  let routeRequest = 0;
  text("build", " / " + data.build + (data.captureBuild ? " / survey from " + data.captureBuild : ""));
  text("date", "Last capture · " + new Date(origins[0].at).toLocaleString());
  for (const [label, key] of [
    ["systems", "systems"], ["regions", "regions"], ["gate links", "connections"],
    ["reports", "reports"], ["objects", "objects"], ["positions", "landmarks"],
  ]) {
    const metric = node("span");
    metric.append(node("b", counts[key]), label);
    el("totals").append(metric);
  }
  function showList() {
    const q = el("search").value.trim().toUpperCase();
    const visible = ordered.filter(system =>
      (!el("visited").checked || system.visited) &&
      (!el("links").checked || connected.has(system.id)) &&
      [system.name, system.region, String(system.id)].some(value => value.includes(q)));
    text("found", visible.length + " of " + systems.length);
    el("systems").replaceChildren(...visible.map(system => {
      const label = node("span", system.name);
      label.append(node("small", system.region + (system.visited ? " · Visited" : "")));
      const item = button("", () => {
        select(system);
        if (window.matchMedia("(max-width: 740px)").matches) el("region").scrollIntoView();
      });
      item.dataset.visited = system.visited;
      item.dataset.id = system.id;
      item.className = "system";
      item.setAttribute("aria-current", String(system === selected));
      const ly = distance.get(system.id);
      item.append(label, system === anchor ? "Origin" : ly?.toFixed(1) ?? "—");
      return item;
    }));
  }
  function jump(id) {
    return button(byId.get(id).name, () => select(byId.get(id), false));
  }
  async function showRoute() {
    const request = ++routeRequest;
    const from = el("from").value, to = el("to").value;
    if (from === to) return text("route", "Origin and destination match.");
    text("route", "Checking recorded links…");
    try {
      const { path } = await read("route?" + new URLSearchParams({ from, to }));
      if (request !== routeRequest) return;
      if (!path) return text("route", "No recorded route in this direction.");
      text("route", path.length === 2 ? "1 jump" : (path.length - 1) + " jumps");
      path.forEach((id, i) => {
        if (i) el("route").append("→");
        el("route").append(jump(id));
      });
    } catch {
      if (request === routeRequest) text("route", "The survey server is unavailable.");
    }
  }
  function showReport(system) {
    const box = el("survey"), report = system.survey;
    box.replaceChildren(node("h3", "Survey report"));
    if (!report) return box.append(node("p", "No resource survey recorded here.", "note"));
    const info = [
      ["Resources", report.resources], ["Infestation", report.infestation], ["Crude", report.crude],
    ].map(([label, reading]) => label + " " + (reading?.label ?? "unreported")).join(" · ");
    box.append(node("p", info));
    for (const { category, fraction } of report.composition) {
      const bar = node("div", null, "bar"), meter = node("meter");
      meter.value = fraction;
      meter.setAttribute("aria-label", category);
      bar.append(node("span", category), meter, node("b", (fraction * 100).toFixed(1) + "%"));
      box.append(bar);
    }
  }
  function showObjects() {
    const kind = el("kind").value;
    const objects = selected.objects.filter(o => !kind || o.kind === kind);
    text("objectCount", "Charted objects · " + objects.length);
    const list = el("objects");
    list.replaceChildren();
    if (!objects.length) return list.append(node("p", "No objects charted here.", "note"));
    for (const item of objects) {
      const detail = node("details"), name = item.name || item.type || human(item.kind);
      const summary = node("summary", name);
      summary.append(node("span", human(item.kind) + " · " + item.id));
      detail.append(summary);
      const info = [item.type !== name && item.type, fieldList(item.header), fieldList(item.fields)].filter(Boolean);
      detail.append(node("p", info.join(" · ") || "No additional details recorded."));
      const index = selected.landmarks.findIndex(mark => mark.itemId === item.id);
      if (index !== -1) detail.append(button("Locate on chart", () => {
        choosePoint(index);
        el("geometry").scrollIntoView({ block: "center" });
      }));
      list.append(detail);
    }
  }
  function choosePoint(index) {
    const mark = selected.landmarks[index];
    if (!mark) return;
    el("marks").value = String(index);
    for (const point of el("plot").querySelectorAll("circle")) {
      const active = Number(point.dataset.index) === index;
      point.classList.toggle("selected", active);
      point.setAttribute("aria-pressed", String(active));
      point.setAttribute("r", active ? 7 : 4.5);
    }
    const coincident = selected.landmarks.filter(candidate =>
      candidate !== mark && candidate.positionM.every((n, i) => n === mark.positionM[i]));
    const where = mark.positionM.map((n, i) => "XYZ"[i] + " " + n.toLocaleString("en-US", {
      maximumFractionDigits: 3,
    }) + " m");
    const local = playable?.placements.find(p => p.systemId === selected.id && p.name === mark.name);
    text("coordinate", [
      mark.name, mark.itemId ? "ID " + mark.itemId : local ? "Local ID " + local.itemId : "ID unresolved", ...where,
      ...coincident.map(m => "Also here " + m.name),
    ].join(" · "));
  }
  function showGeometry() {
    const marks = selected.landmarks;
    el("geometry").hidden = !marks.length;
    if (!marks.length) return;
    const plane = el("plane").value;
    const [u, v] = Array.from(plane, c => "XYZ".indexOf(c));
    const xx = marks.map(mark => mark.positionM[u]);
    const yy = marks.map(mark => mark.positionM[v]);
    const left = Math.min(0, ...xx), right = Math.max(0, ...xx);
    const top = Math.max(0, ...yy), bottom = Math.min(0, ...yy);
    const scale = Math.min(552 / (right - left || 1), 252 / (top - bottom || 1));
    const x = a => 300 + (a - (right + left) / 2) * scale;
    const y = a => 150 - (a - (top + bottom) / 2) * scale;
    const plot = el("plot");
    plot.replaceChildren();
    function draw(tag, attrs) {
      const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
      plot.append(element);
      return element;
    }
    draw("line", { x1: 0, x2: 600, y1: y(0), y2: y(0) });
    draw("line", { x1: x(0), x2: x(0), y1: 0, y2: 300 });
    marks.forEach((mark, i) => {
      const point = draw("circle", {
        cx: x(xx[i]), cy: y(yy[i]), class: mark.kind, role: "button",
        "aria-label": mark.name, "data-index": i, tabindex: 0,
      });
      point.onclick = () => choosePoint(i);
      point.onkeydown = event => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          choosePoint(i);
        }
      };
    });
    el("legend").replaceChildren(...[...new Set(marks.map(mark => mark.kind))]
      .map(kind => node("span", "● " + human(kind), kind)));
    choosePoint(Number(el("marks").value));
  }
  function select(system, setDestination = true) {
    selected = system;
    for (const item of el("systems").children) {
      item.setAttribute("aria-current", String(Number(item.dataset.id) === system.id));
    }
    text("region", system.region + " / " + system.id);
    text("name", system.name);
    text("state", system.chart?.state ?? "Unknown");
    const ly = distance.get(system.id);
    text("range", [
      system === anchor ? "Observation origin" :
        (ly == null ? "Range unknown" : ly.toFixed(1) + " ly from " + anchor.name),
      system.visited ? "Visited" : "Unvisited",
      system.chart?.size, system.chart?.staticState && "State verified against client data",
    ].filter(Boolean).join(" · "));
    text("systemFields", fieldList(system.chart?.fields));
    el("travel").hidden = false;
    text("travel", playable ? "Generated map · .solar " + system.name + " · return with .solar Sandbox Dawn" :
      "Survey only · Start the emulator with -SurveyMap to visit");
    const outgoing = legs.filter(leg => leg.from === system.id);
    el("gates").replaceChildren();
    if (outgoing.length) {
      text("gates", "Outbound from " + system.name);
      for (const leg of outgoing) el("gates").append(jump(leg.to));
    }
    if (setDestination) {
      el("to").value = system.id;
      showRoute();
    }
    showReport(system);
    el("kind").replaceChildren(new Option("All kinds", ""),
      ...[...new Set(system.objects.map(item => item.kind))].sort().map(kind => new Option(human(kind), kind)));
    el("kind").hidden = !system.objects.length;
    el("marks").replaceChildren(...system.landmarks.map((mark, i) => new Option(mark.name, i)));
    showGeometry();
    showObjects();
  }

  for (const id of ["from", "to"]) {
    for (const system of ordered) el(id).add(new Option(system.name, system.id));
    el(id).onchange = showRoute;
  }
  el("from").value = anchor.id;
  const reachable = new Set([anchor.id]);
  for (const from of reachable) {
    for (const leg of legs) if (leg.from === from) reachable.add(leg.to);
  }
  el("to").value = [...reachable].at(-1);
  el("flip").onclick = () => {
    const old = el("from").value;
    el("from").value = el("to").value;
    el("to").value = old;
    showRoute();
  };
  el("search").oninput = showList;
  el("visited").onchange = showList;
  el("links").onchange = showList;
  el("kind").onchange = showObjects;
  el("plane").onchange = showGeometry;
  el("marks").onchange = () => choosePoint(Number(el("marks").value));
  text("unit", "ly from " + anchor.name);
  showList();
  select(anchor, false);
  showRoute();
  el("layout").hidden = false;
}

read("catalog.json").then(surveyView).catch(() => {
  text("date", "Offline");
  text("error", "Unable to display this capture. Check the local survey server and reload.");
  el("error").hidden = false;
});
