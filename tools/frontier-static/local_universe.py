"""Small authored world for the streamed universe. No coordinates from other builds."""

import base64
import json
import math
from pathlib import Path

import flatbuffers
from flatbuffers.generated.eve.universe.v1 import (
    Constellation, LagrangePoint, Moon, Planet, Region, RevealLevel, SolarSystem,
    Stargate, Sun, UniverseDelta, Vec3, schema_meta,
)



def vector(x=0, y=0, z=0):
    return {"x": x, "y": y, "z": z}


def build_sandbox(snapshot, graphics, build):
    bundle_version = f"1.0.2-local.{build}"
    nebula = 27932
    path = graphics[nebula].graphicFile
    if path.lower() != "res:/dx9/scene/universe/hydrogen_alpha_nebula_cube.red":
        raise ValueError("Missing local universe nebula graphic")
    # The G5 type still has a graphic ID, but no model in this build.
    sun_type, flare = 45031, 1011
    with (Path(snapshot) / "types.jsonl").open(encoding="utf8") as handle:
        sun = next(row for row in map(json.loads, handle) if row["_key"] == sun_type)
    if (graphics[sun["graphicID"]].graphicFile.lower() !=
            "res:/dx9/model/celestial/sun/frontier_sun_01_hdr.red" or
            graphics[flare].graphicFile.lower() != "res:/fisfx/lensflare/frontier_lensflare_01.red"):
        raise ValueError("Missing local universe star or flare graphic")
    with (Path(snapshot) / "landscapeEcosystems.jsonl").open(encoding="utf8") as handle:
        ecosystems = {row["_key"]: row for row in map(json.loads, handle)}
    region, constellation = 10000001, 20000001
    centre = vector(4_000_000_000_000_000)
    tables = {
        "mapRegions": [{"_key": region, "name": {"en": "Local Frontier"}, "center": centre,
                        "nebulaID": nebula, "nebulaPath": path}],
        "mapConstellations": [{"_key": constellation, "name": {"en": "Sandbox"},
                               "regionID": region, "center": centre}],
        "mapSolarSystems": [], "mapStars": [], "mapPlanets": [], "mapMoons": [],
        "mapLagrangePoints": [], "mapJumps": [], "mapStargates": [], "npcStations": [],
        "locationCache": [], "landscapeSites": [],
    }
    # Two SETTLED IDs in systemState. Starter Creche and Starter Boonies each
    # declare one mandatory pattern. The map and site placements are local.
    for index, (system, name, ecosystem_id) in enumerate((
        (30000189, "Sandbox Dawn", 23), (30000190, "Sandbox Dusk", 46),
    )):
        star = 40000001 + index * 10
        planet, moon, point = star + 1, star + 2, star + 3
        tables["mapSolarSystems"].append({
            "_key": system, "name": {"en": name}, "regionID": region,
            "constellationID": constellation, "position": vector(index * centre["x"] * 2),
            "radius": 600_000_000_000, "securityStatus": 0, "starID": star, "sunTypeID": sun_type,
            "sunFlareGraphicID": flare,
        })
        for table, item, group, type_id, radius, orbit, position in (
            ("mapStars", star, 6, sun_type, 695_700_000, 0, vector()),
            ("mapPlanets", planet, 7, 2016, 6_200_000, star, vector(150_000_000_000)),
            ("mapMoons", moon, 8, 14, 1_730_000, planet, vector(150_340_000_000)),
            ("mapLagrangePoints", point, 4870, 88163, 1, planet, vector(148_500_000_000)),
        ):
            tables[table].append({
                "_key": item, "solarSystemID": system, "typeID": type_id, "groupID": group,
                "radius": radius, "position": position, "orbitID": orbit,
                "orbitIndex": 1, "celestialIndex": 1,
            })
        tables["npcStations"].append({
            "_key": 60000001 + index, "ownerID": 1000001, "typeID": 78943,
            "solarSystemID": system, "orbitID": moon, "orbitIndex": 1, "celestialIndex": 1,
            "position": vector(150_347_000_000),
        })
        ecosystem = ecosystems[ecosystem_id]
        pattern, = ecosystem["brokenWorldPatterns"]
        site = 80000001 + index
        tables["landscapeSites"].append({
            "_key": site, "siteID": site, "solarSystemID": system,
            "ecosystemID": ecosystem_id, "ecosystemName": ecosystem["name"],
            "typeID": ecosystem["entryPattern"]["beaconTypeID"],
            "dungeonID": pattern["dungeonID"], "featureID": point, "featureKind": "trojan",
            "featureTags": ecosystem["tags"], "position": vector(148_500_000_000, 500_000),
        })
    for table in ("mapStars", "mapPlanets", "mapMoons", "mapLagrangePoints", "npcStations", "landscapeSites"):
        for row in tables[table]:
            tables["locationCache"].append({"_key": row["_key"], "solarSystemID": row["solarSystemID"]})
    tables["universeDeltas"] = [
        build_delta(tables, system, bundle_version) for system in tables["mapSolarSystems"]
    ]
    return tables


def build_delta(tables, system, bundle_version):
    """Precompute one independently decodable page per sandbox system."""
    if schema_meta.SCHEMA_VERSION != 15:
        raise ValueError("Unexpected Cycle 8 universe schema")
    builder = flatbuffers.Builder(2048)
    system_id = system["_key"]

    def rows(name):
        return [row for row in tables[name] if row.get("solarSystemID") == system_id]

    def by_id(table, key):
        row, = (row for row in tables[table] if row["_key"] == key)
        return row

    def offset_vector(start, offsets):
        start(builder, len(offsets))
        for offset in reversed(offsets):
            builder.PrependUOffsetTRelative(offset)
        return builder.EndVector()

    def record(module, row, **fields):
        # FlatBuffers strings and vectors precede their table, Vec3 structs are inline.
        name = row.get("name", {}).get("en")
        if name and hasattr(module, "AddName"):
            fields["Name"] = builder.CreateString(name)
        module.Start(builder)
        module.AddId(builder, row["_key"])
        if "typeID" in row:
            module.AddTypeId(builder, row["typeID"])
        if "radius" in row and hasattr(module, "AddRadiusM"):
            module.AddRadiusM(builder, row["radius"])
        for key, value in fields.items():
            getattr(module, "Add" + key)(builder, value)
        position = row.get("position", row.get("center"))
        add = module.AddCenter if hasattr(module, "AddCenter") else module.AddPosition
        add(builder, Vec3.CreateVec3(builder, **position))
        return module.End(builder)

    def orbit(body, parent):
        return math.dist([body["position"][key] for key in "xyz"],
                         [parent["position"][key] for key in "xyz"])

    def star_record(row):
        return record(Sun, row, Luminosity=0.2, Temperature=row.get("temperature", 4060),
                      SpectralClass=builder.CreateString(row.get("spectralClass", "K7")),
                      CompanionIndex=row.get("companionIndex", 0))

    region_row = by_id("mapRegions", system["regionID"])
    region = record(Region, region_row, NebulaId=region_row["nebulaID"])
    constellation = record(Constellation, by_id("mapConstellations", system["constellationID"]),
                           RegionId=system["regionID"])
    primary = by_id("mapStars", system["starID"])
    star = star_record(primary)
    companions = [star_record(s) for s in rows("mapStars") if s != primary]
    planets = []
    for p in rows("mapPlanets"):
        moons = [record(Moon, m, OrbitIndex=m["orbitIndex"], OrbitRadiusM=orbit(m, p))
                 for m in rows("mapMoons") if m["orbitID"] == p["_key"]]
        points = [record(LagrangePoint, pt, PointIndex=pt["orbitIndex"])
                  for pt in rows("mapLagrangePoints") if pt["orbitID"] == p["_key"]]
        planets.append(record(
            Planet, p, CelestialIndex=p["celestialIndex"], HostCelestialId=p["orbitID"],
            Moons=offset_vector(Planet.StartMoonsVector, moons),
            OrbitRadiusM=orbit(p, by_id("mapStars", p["orbitID"])),
            LagrangePoints=offset_vector(Planet.StartLagrangePointsVector, points),
        ))
    gates = [record(Stargate, g, DestinationGateId=g["destinationID"],
                    DestinationSystemId=g["destinationSolarSystemID"],
                    PlanetId=g.get("planetID", 0), LagrangePointId=g.get("lagrangePointID", 0))
             for g in rows("mapStargates")]
    extra = {}
    if companions:
        extra["CompanionSuns"] = offset_vector(SolarSystem.StartCompanionSunsVector, companions)
    if gates:
        extra["Stargates"] = offset_vector(SolarSystem.StartStargatesVector, gates)
    neighbours = system.get("neighbours")
    if neighbours is None:
        neighbours = [s["_key"] for s in tables["mapSolarSystems"] if s["_key"] != system_id]
    SolarSystem.StartNeighboursVector(builder, len(neighbours))
    for neighbour in reversed(neighbours):
        builder.PrependUint64(neighbour)
    neighbours_offset = builder.EndVector()
    solar = record(
        SolarSystem, system, RegionId=system["regionID"], ConstellationId=system["constellationID"],
        SunTypeId=system["sunTypeID"], Security=system["securityStatus"],
        RevealLevel=RevealLevel.RevealLevel.Visited, Sun=star,
        SunTemperatureK=primary.get("temperature", 4060), Luminosity=0.2,
        SunFlareGraphicId=system["sunFlareGraphicID"],
        Planets=offset_vector(SolarSystem.StartPlanetsVector, planets), Neighbours=neighbours_offset,
        CelestialScopeFull=True, LagrangeScopeFull=True, OreScopeFull=True, **extra,
    )
    regions = offset_vector(UniverseDelta.StartRegionsVector, [region])
    constellations = offset_vector(UniverseDelta.StartConstellationsVector, [constellation])
    systems = offset_vector(UniverseDelta.StartSystemsVector, [solar])
    version = builder.CreateString(bundle_version)
    UniverseDelta.Start(builder)
    UniverseDelta.AddSchemaVersion(builder, schema_meta.SCHEMA_VERSION)
    UniverseDelta.AddBundleVersion(builder, version)
    UniverseDelta.AddSequence(builder, 1)
    UniverseDelta.AddComplete(builder, False)
    UniverseDelta.AddRegions(builder, regions)
    UniverseDelta.AddConstellations(builder, constellations)
    UniverseDelta.AddSystems(builder, systems)
    builder.Finish(UniverseDelta.End(builder))
    payload = bytes(builder.Output())
    delta = UniverseDelta.UniverseDelta.GetRootAsUniverseDelta(payload, 0)
    decoded = delta.Systems(0)
    if (delta.SchemaVersion() != 15 or delta.SystemsLength() != 1 or decoded.Id() != system_id or
            delta.BundleVersion().decode() != bundle_version or decoded.Name().decode() != system["name"]["en"] or
            decoded.Sun().Id() != system["starID"] or decoded.RegionId() != delta.Regions(0).Id() or
            delta.Regions(0).NebulaId() != region_row["nebulaID"] or
            decoded.Sun().TypeId() != system["sunTypeID"] or
            decoded.SunFlareGraphicId() != system["sunFlareGraphicID"] or
            decoded.ConstellationId() != delta.Constellations(0).Id() or
            [decoded.Neighbours(i) for i in range(decoded.NeighboursLength())] != neighbours):
        raise ValueError(f"Cycle 8 client decoder rejected local universe page {system_id}")

    def verify_position(actual, expected):
        point = actual.Position()
        if (actual.Id() != expected["_key"] or actual.TypeId() != expected["typeID"] or
                [point.X(), point.Y(), point.Z()] != [expected["position"][key] for key in "xyz"]):
            raise ValueError(f"Local map object mismatch in {system_id}")

    def children(parent, field, expected):
        if getattr(parent, field + "Length")() != len(expected):
            raise ValueError(f"Local map {field} count mismatch in {system_id}")
        for i, row in enumerate(expected):
            actual = getattr(parent, field)(i)
            verify_position(actual, row)
            yield actual, row

    verify_position(decoded.Sun(), primary)
    for companion, row in children(decoded, "CompanionSuns", [s for s in rows("mapStars") if s != primary]):
        if companion.CompanionIndex() != row["companionIndex"]:
            raise ValueError("Companion star mismatch")
    for planet, row in children(decoded, "Planets", rows("mapPlanets")):
        if planet.HostCelestialId() != row["orbitID"]:
            raise ValueError("Planet host mismatch")
        for field, table in (("Moons", "mapMoons"), ("LagrangePoints", "mapLagrangePoints")):
            list(children(planet, field, [r for r in rows(table) if r["orbitID"] == row["_key"]]))
    for gate, row in children(decoded, "Stargates", rows("mapStargates")):
        if gate.DestinationGateId() != row["destinationID"] or gate.DestinationSystemId() != row["destinationSolarSystemID"]:
            raise ValueError("Stargate routing mismatch")
    return {"_key": system_id, "schema": delta.SchemaVersion(), "version": bundle_version,
            "payload": base64.b64encode(payload).decode("ascii")}
