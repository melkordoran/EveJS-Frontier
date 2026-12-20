"""Build a local reconstruction from a sanitized Stillness survey, in memory only."""

import hashlib
import json
import math
from pathlib import Path
import re
import sys

# The caller verifies the staged archive against the exact signed profile.
# Import just the client's FlatBuffers schema in isolated, no-bytecode Python.
if __name__ == "__main__":
    if sys.version_info[:2] != (3, 12) or not sys.flags.isolated or not sys.dont_write_bytecode:
        raise RuntimeError("Use the survey map tool with isolated Python 3.12")
    sys.path.extend([str(Path(__file__).resolve().parent), sys.argv[1]])

from local_universe import build_delta, vector

LY = 9_460_730_472_580_800
LS = 299_792_458
EARTH_RADIUS = 6_371_000
PLANET_TYPES = {
    "Planet (Temperate)": 11, "Planet (Ice)": 12, "Planet (Gas)": 13,
    "Planet (Oceanic)": 2014, "Planet (Lava)": 2015, "Planet (Barren)": 2016,
    "Planet (Storm)": 2017,
}
TABLES = ("mapRegions", "mapConstellations", "mapSolarSystems", "mapStars", "mapPlanets",
          "mapMoons", "mapLagrangePoints", "mapStargates")


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def phase(key):
    # Stable across interpreter restarts. No dependence on random seeds or input order.
    return math.tau * int.from_bytes(hashlib.sha256(str(key).encode()).digest()[:6]) / 2**48


def offset(centre, radius, angle, tilt=0):
    plane = radius * math.cos(tilt)
    return vector(centre["x"] + math.cos(angle) * plane, centre["y"] + math.sin(tilt) * radius,
                  centre["z"] + math.sin(angle) * plane)


def fields(row):
    return {f["caption"]: f["text"] for f in row.get("fields", [])}


def parse_size(text, unit, scale):
    match = re.fullmatch(r"([\d,]+(?:\.\d+)?) " + re.escape(unit), text)
    require(match, "Invalid chart size")
    size = float(match[1].replace(",", "")) * scale
    require(math.isfinite(size) and 0 < size < 1e17, "Unsupported size")
    return size


def centres(snapshot):
    # The capture has rounded ranges to one origin and no bearings. Group by
    # region in a generated disc. Distances between non-origin systems are estimates.
    origin = snapshot["origins"][0]["id"]
    distances = {origin: 0}
    for r in snapshot["ranges"]:
        if origin in (r["a"], r["b"]):
            distances[r["b"] if origin == r["a"] else r["a"]] = r["ly"]
    regions = sorted({s["region"] for s in snapshot["systems"]})
    anchor = vector(-LY * 2)
    result = {}
    for s in snapshot["systems"]:
        key = s["id"]
        require(key in distances and distances[key] < 1e5, "Missing or invalid range from latest origin")
        longitude = math.tau * (regions.index(s["region"]) + phase(key) * .8) / len(regions)
        latitude = math.sin(phase(str(key) + "tilt")) * .1
        result[key] = offset(anchor, distances[key] * LY, longitude, latitude)
        require(math.isclose(math.dist(anchor.values(), result[key].values()), distances[key] * LY),
                "Range changed during projection")
    require(len({tuple(c.values()) for c in result.values()}) == len(result), "Overlapping systems")
    return result


def build_map(snapshot, base, version):
    tables = {table: [] for table in TABLES}
    systems = {s["id"]: s for s in snapshot["systems"]}
    points = centres(snapshot)
    labels = sorted({s["region"] for s in systems.values()})
    occupied = {r["_key"] for rows in base.values() for r in rows}
    observed_ids = {obj["id"] for s in systems.values() for obj in s["objects"]}
    require(not (occupied & observed_ids or occupied & systems.keys()), "Sandbox ID collision")
    used = set(occupied) | set(systems)
    require(len(labels) <= 5000 and len(systems) <= 5000, "Too many systems or regions")
    for index, label in enumerate(labels):
        members = [points[s["id"]] for s in systems.values() if s["region"] == label]
        centre = {k: sum(p[k] for p in members) / len(members) for k in "xyz"}
        region_id = 10_080_000 + index
        tables["mapRegions"].append(dict(_key=region_id, center=centre, nebulaID=27932,
                                         name={"en": label + " (local)"}))
        tables["mapConstellations"].append(dict(_key=20_080_000 + index, regionID=region_id,
                                                center=centre, name={"en": "Survey " + label}))

    legs = {(leg["from"], leg["to"]) for leg in snapshot["legs"]}
    edges = sorted(legs | {(b, a) for a, b in legs})
    gates = {}
    require(len(edges) < 200_000, "Too many gate endpoints")
    for i, (a, b) in enumerate(edges):
        name = systems[b]["name"]
        matches = [o for o in systems[a]["objects"] if o["kind"] == "stargate"
                   and o["name"] in (name, f"Stargate ({name})")]
        require(len(matches) <= 1, "Ambiguous gate identity")
        # Unnamed chart entries are never paired by order or consecutive IDs.
        gates[a, b] = matches[0]["id"] if matches else 63_800_000 + i

    placements = []
    def add(table, row, mark=None, local_id=False):
        key = row["_key"]
        require(key not in used and ((key in observed_ids) != local_id), "Object ID collision")
        used.add(key)
        if mark:
            require(mark["itemId"] in (None, key), "Wrong landmark identity")
            require(all(abs(x) <= 1e17 for x in mark["positionM"]), "Invalid local coordinate")
            row["position"] = vector(*mark["positionM"])
            placements.append({"systemId": row["solarSystemID"], "name": mark["name"],
                               "itemId": key, "localId": local_id, "positionM": mark["positionM"]})
        row["measured"] = bool(mark)
        row["localID"] = local_id
        tables[table].append(row)
        return row

    for index, (sid, s) in enumerate(sorted(systems.items())):
        name, chart = s["name"], s["chart"]
        require(chart and sid < 39_000_000, "Map needs a non-cell chart for every system")
        region = labels.index(s["region"])
        radius = parse_size(chart["size"], "LS", LS)
        info = fields(chart)
        temperature = int(info.get("Temperature", "4060 K").removesuffix(" K").replace(",", ""))
        spectral = info.get("Spectral Class", "K7")
        def objects(kind):
            return sorted((o for o in s["objects"] if o["kind"] == kind), key=lambda o: o["id"])
        marks = {(m["kind"], m["name"]): m for m in s["landmarks"]}
        by_id = {m["itemId"]: m for m in s["landmarks"] if m["itemId"]}
        def body(key, type_id, title, position, **attrs):
            return dict(_key=key, typeID=type_id, solarSystemID=sid, name={"en": title},
                        position=position, **attrs)

        stars = objects("stellar_object")
        star_count = max(1, len(stars))
        require(star_count <= 8, "Too many companion stars")
        suns = []
        for i in range(star_count):
            title = f"{name} - S{i + 1}"
            # Repeated chart titles cannot tell us which star occupies which slot.
            local_id = len(stars) != 1
            key = 40_800_000 + index * 10 + i if local_id else stars[0]["id"]
            pos = vector() if not i else offset(vector(), radius * .04, phase(key))
            mark = marks.get(("stellar_object", title)) or by_id.get(key)
            suns.append(add("mapStars", body(key, 45031, title, pos, radius=695_700_000,
                            temperature=temperature, spectralClass=spectral, companionIndex=i),
                            mark, local_id))
        tables["mapSolarSystems"].append({
            "_key": sid, "name": {"en": name + " (local)"}, "regionID": 10_080_000 + region,
            "constellationID": 20_080_000 + region, "position": points[sid],
            "radius": radius, "securityStatus": 0, "starID": suns[0]["_key"],
            "sunTypeID": 45031, "sunFlareGraphicID": 1011,
            "neighbours": sorted(b for a, b in legs if a == sid),
        })
        planets = objects("planet")
        for obj in planets:
            match = re.fullmatch(r"(?:S([1-9]\d*))?P([1-9]\d*)", obj["name"])
            require(match and obj.get("type") in PLANET_TYPES, "Unknown planet or orbit")
            host, number = int(match[1] or 1), int(match[2])
            require(host <= len(suns) and number <= len(planets), "Invalid planet host or index")
            sun = suns[host - 1]
            planet_radius = parse_size(fields(obj).get("Size", ""), "R⊕", EARTH_RADIUS)
            distance = radius * .72 * number / (len(planets) + 1)
            angle = phase(obj["id"])
            planet = add("mapPlanets", body(obj["id"], PLANET_TYPES[obj["type"]], obj["name"],
                         offset(sun["position"], distance, angle), radius=planet_radius,
                         orbitID=sun["_key"], celestialIndex=number), by_id.get(obj["id"]))
            for moon in objects("moon"):
                if fields(moon).get("Parent Planet") != obj["name"]:
                    continue
                match = re.fullmatch(re.escape(obj["name"]) + r"M([1-9]\d*)", moon["name"])
                require(match, "Invalid moon parent")
                i = int(match[1])
                position = offset(planet["position"], planet_radius * (5 + i * 3), phase(moon["id"]))
                add("mapMoons", body(moon["id"], 14, moon["name"], position, orbitID=obj["id"],
                    orbitIndex=i, celestialIndex=number,
                    radius=parse_size(fields(moon).get("Size", ""), "R⊕", EARTH_RADIUS)),
                    by_id.get(moon["id"]))
            for point in objects("lagrange_point"):
                match = re.fullmatch(re.escape(obj["name"]) + r"L([1-5])", point["name"])
                if not match:
                    continue
                i = int(match[1])
                turn = (0, 0, math.pi, math.pi / 3, -math.pi / 3)[i - 1]
                length = distance * (.99, 1.01, 1, 1, 1)[i - 1]
                add("mapLagrangePoints", body(point["id"], 88162 + i, point["name"],
                    offset(sun["position"], length, angle + turn), orbitID=obj["id"],
                    orbitIndex=i, celestialIndex=number, radius=1), by_id.get(point["id"]))
        require(all(o["id"] in used for o in objects("moon") + objects("lagrange_point")),
                "Unmatched orbit")
        for a, b in edges:
            if a != sid:
                continue
            title = "Stargate (" + systems[b]["name"] + ")"
            key = gates[a, b]
            outbound = (a, b) in legs
            mark = marks.get(("stargate", title)) or by_id.get(key)
            gate = add("mapStargates", body(key, 79881, title if outbound else "Arrival beacon",
                       offset(vector(), radius * .8, phase(key), .02), radius=15_000,
                       destinationID=gates[b, a] if outbound else 0,
                       destinationSolarSystemID=b if outbound else 0,
                       arrivalOnly=not outbound), mark, key not in observed_ids)
            for pt in tables["mapLagrangePoints"]:
                if pt["solarSystemID"] == sid and pt["position"] == gate["position"]:
                    gate.update(planetID=pt["orbitID"], lagrangePointID=pt["_key"])

    require(len(placements) == snapshot["counts"]["landmarks"], "Not all measurements placed")
    require(len({(p["systemId"], p["name"]) for p in placements}) == len(placements),
            "Measurement assigned more than once")
    for models in (base, tables):
        models["universeDeltas"] = [build_delta(models, s, version) for s in models["mapSolarSystems"]]
    tables["universeDeltas"] = base["universeDeltas"] + tables["universeDeltas"]
    return {"tables": tables, "placements": placements}


if __name__ == "__main__":
    request = json.load(sys.stdin)
    result = build_map(request["snapshot"], request["base"], request["version"])
    print(json.dumps(result, allow_nan=False, separators=(",", ":")))
