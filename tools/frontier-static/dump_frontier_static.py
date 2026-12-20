#!/usr/bin/env python3

import argparse
import importlib
import json
import math
import os
import pickle
import sqlite3
import sys
import types


BOOLEAN_FIELDS = {
    "anchorable",
    "anchored",
    "deleted",
    "disallowAutoRepeat",
    "displayWhenZero",
    "electronicChance",
    "fittableNonSingleton",
    "hasPlayerPersonnelManager",
    "highIsGood",
    "isAssistance",
    "isConquerable",
    "isDynamicType",
    "isOffensive",
    "isWarpSafe",
    "propulsionChance",
    "published",
    "rangeChance",
    "sendCharTerminationMessage",
    "stackable",
    "uniqueName",
    "useBasePrice",
    "useOperationName",
}

NATIVE_TABLES = (
    ("agentTypes", "agentTypesLoader", "agentTypes.jsonl"),
    ("bloodlines", "bloodlinesLoader", "bloodlines.jsonl"),
    ("categories", "categoriesLoader", "categories.jsonl"),
    (
        "creationHardpointTypes",
        "creation_hardpoint_typesLoader",
        "creationHardpointTypes.jsonl",
    ),
    ("creationModules", "creation_modulesLoader", "creationModules.jsonl"),
    ("creationParts", "creation_partsLoader", "creationParts.jsonl"),
    ("creationTemplates", "creation_templatesLoader", "creationTemplates.jsonl"),
    ("dogmaAttributes", "dogmaAttributesLoader", "dogmaAttributes.jsonl"),
    ("dogmaEffects", "dogmaEffectsLoader", "dogmaEffects.jsonl"),
    ("factions", "factionsLoader", "factions.jsonl"),
    ("groups", "groupsLoader", "groups.jsonl"),
    ("npcCharacters", "npcCharactersLoader", "npcCharacters.jsonl"),
    ("npcCorporations", "npcCorporationsLoader", "npcCorporations.jsonl"),
    ("races", "racesLoader", "races.jsonl"),
    (
        "spaceComponentsByType",
        "spaceComponentsByTypeLoader",
        "spaceComponentsByType.jsonl",
    ),
    ("stationOperations", "stationOperationsLoader", "stationOperations.jsonl"),
    ("typeDogma", "typeDogmaLoader", "typeDogma.jsonl"),
    ("typeMaterials", "typeMaterialsLoader", "typeMaterials.jsonl"),
    ("types", "typesLoader", "types.jsonl"),
)


def parse_args():
    parser = argparse.ArgumentParser(
        description="Decode EVE Frontier client static data into EveJS JSONL.",
    )
    parser.add_argument("--request", required=True)
    parser.add_argument("--out", required=True)
    return parser.parse_args()


def install_blue_stub():
    blue = types.ModuleType("blue")
    blue.LoadExtension = lambda name: importlib.import_module(name)
    sys.modules["blue"] = blue


def read_request(path):
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def resource_path(request, key):
    return request["resources"][key]["physicalPath"]


def load_localization(path):
    with open(path, "rb") as handle:
        language, messages = pickle.load(handle)
    if not isinstance(messages, dict):
        raise TypeError("Unexpected Frontier localization payload")
    return language, messages


def localized_text(messages, message_id, fallback=""):
    if message_id in (None, 0):
        return fallback
    entry = messages.get(int(message_id))
    if isinstance(entry, tuple) and entry:
        return entry[0] or fallback
    if isinstance(entry, str):
        return entry
    return fallback


def localized_value(messages, message_id, fallback=""):
    text = localized_text(messages, message_id, fallback)
    return {"en": text} if text else {}


def clean_float(value):
    return value if math.isfinite(value) else None


def object_fields(value):
    result = {}
    unreadable_fields = []
    for name in dir(value):
        if name.startswith("_"):
            continue
        try:
            field_value = getattr(value, name)
            if callable(field_value):
                continue
            result[name] = to_plain(field_value)
        except (AttributeError, KeyError):
            continue
        except (UnicodeError, ValueError):
            unreadable_fields.append(name)
    if unreadable_fields:
        result["_unreadableFields"] = unreadable_fields
    return result


def to_plain(value):
    if value is None or isinstance(value, (str, int, bool)):
        return value
    if isinstance(value, float):
        return clean_float(value)
    if isinstance(value, bytes):
        return value.hex()
    if isinstance(value, (list, tuple)):
        return [to_plain(item) for item in value]
    if isinstance(value, dict):
        return {str(key): to_plain(item) for key, item in value.items()}
    if isinstance(value, set):
        return [to_plain(item) for item in sorted(value)]

    module_name = type(value).__module__
    type_name = type(value).__name__
    if type_name == "VectorLoader" and hasattr(value, "data"):
        return [clean_float(float(item)) for item in value.data]
    if hasattr(value, "items") and (
        module_name == "cfsd" or
        type_name.endswith("DictLoader") or
        type_name == "MultiIndexLoader"
    ):
        return {str(key): to_plain(item) for key, item in value.items()}
    if hasattr(value, "__iter__") and module_name == "cfsd":
        return [to_plain(item) for item in value]
    return object_fields(value)


def native_row(table_name, key, value, messages):
    row = object_fields(value)
    row["_key"] = key

    for field in BOOLEAN_FIELDS:
        if field in row:
            row[field] = bool(row[field])

    translations = {
        "agentTypes": (("agentType", "agentTypeNameID"),),
        "bloodlines": (("name", "nameID"), ("description", "descriptionID")),
        "categories": (("name", "categoryNameID"),),
        "dogmaAttributes": (
            ("displayName", "displayNameID"),
            ("tooltipDescription", "tooltipDescriptionID"),
            ("tooltipTitle", "tooltipTitleID"),
        ),
        "dogmaEffects": (
            ("displayName", "displayNameID"),
            ("description", "descriptionID"),
        ),
        "factions": (
            ("name", "nameID"),
            ("description", "descriptionID"),
            ("shortDescription", "shortDescriptionID"),
        ),
        "groups": (("name", "groupNameID"),),
        "npcCharacters": (("name", "nameID"),),
        "npcCorporations": (
            ("name", "nameID"),
            ("description", "descriptionID"),
        ),
        "races": (("name", "nameID"), ("description", "descriptionID")),
        "stationOperations": (
            ("operationName", "operationNameID"),
            ("description", "descriptionID"),
        ),
        "types": (("name", "typeNameID"), ("description", "descriptionID")),
    }
    for target, source in translations.get(table_name, ()):
        if source in row:
            fallback = row.get(target, "") if isinstance(row.get(target), str) else ""
            if table_name == "types" and target == "name" and not fallback:
                fallback = f"Type {key}"
            row[target] = localized_value(messages, row[source], fallback)

    if table_name == "dogmaAttributes" and "categoryID" in row:
        row["attributeCategoryID"] = row["categoryID"]

    return row


def sorted_keys(mapping):
    return sorted(mapping.keys(), key=lambda value: (not isinstance(value, int), value))


def write_jsonl(out_dir, file_name, rows):
    target = os.path.join(out_dir, file_name)
    temporary = f"{target}.tmp"
    count = 0
    with open(temporary, "w", encoding="utf-8", newline="\n") as handle:
        for row in rows:
            handle.write(
                json.dumps(
                    row,
                    ensure_ascii=True,
                    allow_nan=False,
                    sort_keys=True,
                    separators=(",", ":"),
                ),
            )
            handle.write("\n")
            count += 1
    os.replace(temporary, target)
    return count


def export_native_tables(request, out_dir, messages, report):
    tables = list(NATIVE_TABLES)
    if request.get("universe"):
        tables = [t for t in tables if t[0] not in ("agentTypes", "creationHardpointTypes", "stationOperations")]
        with open(os.path.join(os.path.dirname(__file__), "cycle8-tables.json"), encoding="utf8") as handle:
            for key, loader in json.load(handle).items():
                tables.append((key, f"{loader}Loader", f"{key}.jsonl"))
    for resource_key, module_name, file_name in tables:
        loader = importlib.import_module(module_name)
        table = loader.load(resource_path(request, resource_key))
        def rows():
            for key in sorted_keys(table):
                row = native_row(resource_key, key, table[key], messages)
                if request.get("universe") and resource_key == "creationTemplates":
                    from frontier.creation.common.structure.template_layout import layout_from_template
                    row["layout"] = layout_from_template(key).to_dict()
                    row["composition"] = template_composition(row)
                yield row
        report["outputs"][file_name] = write_jsonl(out_dir, file_name, rows())


def prepare_assembly_layouts(request):
    """Adapt the client's offline FSD readers to its pure template geometry API."""
    module = types.ModuleType("frontier.creation.common.data_loader")
    parts = importlib.import_module("creation_partsLoader").load(resource_path(request, "creationParts"))
    templates = importlib.import_module("creation_templatesLoader").load(resource_path(request, "creationTemplates"))
    # The engine's live-reload bus is absent during a one-shot export.
    module.CreationPartsLoader = types.SimpleNamespace(
        GetData=lambda: parts, ConnectToOnReload=lambda *args: None,
    )
    module.get_creation_template = templates.get
    sys.modules[module.__name__] = module
    for name, key, loader in (
        ("CreationModulesLoader", "creationModules", "creation_modulesLoader"),
        ("CreationConnectorKindsLoader", "creationConnectorKinds", "creation_connector_kindsLoader"),
    ):
        mapping = importlib.import_module(loader).load(resource_path(request, key))
        setattr(module, name, types.SimpleNamespace(
            GetData=lambda data=mapping: data, ConnectToOnReload=lambda *args: None,
        ))
    # Composition uses geometry and hatch links. The game-only live dogma
    # service isn't present in the exporter. The link reader imports just
    # this constant from onlineability, which otherwise starts runtime services.
    sys.modules.setdefault("dogma.data", types.ModuleType("dogma.data"))
    name = "frontier.creation.common.onlineability"
    sys.modules[name] = types.ModuleType(name)
    sys.modules[name].NOT_FACING_AFT_HOLD = frozenset({0})


def template_composition(row):
    from frontier.creation.common.model import Creation
    from frontier.creation.common.structure.composition import Composition
    modules = {}
    placements = {}
    for slot, member in row["modules"].items():
        if any(v != int(v) for v in member["position"] + member["rotation"]):
            raise ValueError("Non-integral assembly grid coordinates")
        # Use a nonzero temporary ID, then store the authored module slot.
        item_id = int(slot) + 1
        modules[item_id] = {"item_id": item_id, "type_id": member["type_id"]}
        placements[item_id] = {
            "section_id": member["part_id"],
            "position": dict(zip("xyz", map(int, member["position"]))),
            "rotation": dict(zip("xyz", map(int, member["rotation"]))),
        }
    links = [(link["output"] + 1, link["input"] + 1, link["kind"]) for link in row.get("links", [])]
    creation = Creation.from_dict({
        "item_id": 1_000_000, "type_id": 95968, "owner_id": 1,
        "access_control": {"default": "owner"}, "layout": row["layout"],
        "modules": modules, "placements": placements, "links": links,
    })
    result = Composition.from_creation(creation).to_dict()
    for mount in result["hardpoints"]:
        mount["attached_item_id"] -= 1
    Composition.from_dict(result)
    return result


def load_static(resource, schema=None):
    from fsd.schemas.binaryLoader import LoadFSDDataInPython
    return LoadFSDDataInPython(resource, schema)


def vector(value):
    if value is None:
        return {"x": 0.0, "y": 0.0, "z": 0.0}
    data = value.data if hasattr(value, "data") else value
    return {
        "x": clean_float(float(data[0])),
        "y": clean_float(float(data[1])),
        "z": clean_float(float(data[2])),
    }


def optional(value, field, default=None):
    try:
        return getattr(value, field)
    except (AttributeError, KeyError, UnicodeError, ValueError):
        return default


LANDSCAPE_LOCATOR_ROLES = {
    91211: "resourceLocator",
    91212: "eventLocator",
    91232: "poiLocator",
    91302: "entryLocator",
}


def landscape_pattern_row(pattern):
    return {
        "dungeonID": int(optional(pattern, "dungeonID", 0) or 0),
        "maxOccurrences": int(optional(pattern, "maxOccurrences", 0) or 0),
        "minOccurrences": int(optional(pattern, "minOccurrences", 0) or 0),
        "weight": clean_float(float(optional(pattern, "weight", 0.0) or 0.0)),
    }


def landscape_dungeon_row(dungeon_id, dungeon):
    rooms = []
    for room_id in sorted_keys(optional(dungeon, "rooms", {}) or {}):
        room = dungeon.rooms[room_id]
        objects = []
        for object_id in sorted_keys(optional(room, "objects", {}) or {}):
            dungeon_object = room.objects[object_id]
            type_id = int(optional(dungeon_object, "typeID", 0) or 0)
            objects.append({
                "groupTag": str(optional(dungeon_object, "groupTag", "") or ""),
                "objectID": int(object_id),
                "position": vector(optional(dungeon_object, "position")),
                "role": LANDSCAPE_LOCATOR_ROLES.get(type_id, "scenery"),
                "roomID": int(room_id),
                "typeID": type_id,
            })
        rooms.append({
            "objects": objects,
            "position": {
                "x": clean_float(float(optional(room, "x", 0.0) or 0.0)),
                "y": clean_float(float(optional(room, "y", 0.0) or 0.0)),
                "z": clean_float(float(optional(room, "z", 0.0) or 0.0)),
            },
            "roomID": int(room_id),
        })
    return {
        "_key": int(dungeon_id),
        "archetypeID": int(optional(dungeon, "archetypeID", 0) or 0),
        "dungeonID": int(dungeon_id),
        "dungeonNameID": int(optional(dungeon, "dungeonNameID", 0) or 0),
        "entryObjectID": int(optional(dungeon, "entryObjectID", 0) or 0),
        "entryTypeID": int(optional(dungeon, "entryTypeID", 0) or 0),
        "rooms": rooms,
    }


def frontier_dungeon_row(dungeon_id, dungeon, messages):
    rooms = []
    for room_id in sorted_keys(optional(dungeon, "rooms", {}) or {}):
        room = dungeon.rooms[room_id]
        objects = []
        for object_id in sorted_keys(optional(room, "objects", {}) or {}):
            dungeon_object = room.objects[object_id]
            type_id = int(optional(dungeon_object, "typeID", 0) or 0)
            object_row = object_fields(dungeon_object)
            object_row.update({
                "objectID": int(object_id),
                "position": vector(optional(dungeon_object, "position")),
                "role": LANDSCAPE_LOCATOR_ROLES.get(type_id, "scenery"),
                "roomID": int(room_id),
                "typeID": type_id,
            })
            objects.append(object_row)

        room_row = object_fields(room)
        room_row.update({
            "objects": objects,
            "position": {
                "x": clean_float(float(optional(room, "x", 0.0) or 0.0)),
                "y": clean_float(float(optional(room, "y", 0.0) or 0.0)),
                "z": clean_float(float(optional(room, "z", 0.0) or 0.0)),
            },
            "roomID": int(room_id),
        })
        rooms.append(room_row)

    triggers = []
    for trigger_id in sorted_keys(optional(dungeon, "triggers", {}) or {}):
        trigger = dungeon.triggers[trigger_id]
        events = []
        for event_id in sorted_keys(optional(trigger, "triggerEvents", {}) or {}):
            event = trigger.triggerEvents[event_id]
            event_row = object_fields(event)
            event_row["eventID"] = int(event_id)
            events.append(event_row)
        trigger_row = object_fields(trigger)
        trigger_row.update({
            "triggerEvents": events,
            "triggerID": int(trigger_id),
        })
        triggers.append(trigger_row)

    dungeon_name_id = int(optional(dungeon, "dungeonNameID", 0) or 0)
    row = object_fields(dungeon)
    row.update({
        "_key": int(dungeon_id),
        "archetypeID": int(optional(dungeon, "archetypeID", 0) or 0),
        "dungeonID": int(dungeon_id),
        "dungeonName": localized_text(messages, dungeon_name_id, ""),
        "dungeonNameID": dungeon_name_id,
        "entryObjectID": int(optional(dungeon, "entryObjectID", 0) or 0),
        "entryTypeID": int(optional(dungeon, "entryTypeID", 0) or 0),
        "rooms": rooms,
        "triggers": triggers,
    })
    return row


def export_landscape_sites(request, out_dir, messages, report):
    ecosystem_loader = importlib.import_module("ecosystemLoader")
    dungeon_loader = importlib.import_module("dungeonsLoader")
    ecosystems = ecosystem_loader.load(resource_path(request, "ecosystems"))
    dungeons = dungeon_loader.load(resource_path(request, "dungeons"))

    referenced_dungeon_ids = set()

    def ecosystem_rows():
        for ecosystem_id in sorted_keys(ecosystems):
            ecosystem = ecosystems[ecosystem_id]
            entry_pattern = optional(ecosystem, "entryPattern")
            entry_dungeon_id = int(optional(entry_pattern, "dungeonID", 0) or 0)
            natural_patterns = [
                landscape_pattern_row(pattern)
                for pattern in (optional(ecosystem, "naturalWorldPatterns", []) or [])
            ]
            broken_patterns = [
                landscape_pattern_row(pattern)
                for pattern in (optional(ecosystem, "brokenWorldPatterns", []) or [])
            ]
            if entry_dungeon_id > 0:
                referenced_dungeon_ids.add(entry_dungeon_id)
            referenced_dungeon_ids.update(
                pattern["dungeonID"]
                for pattern in natural_patterns + broken_patterns
                if pattern["dungeonID"] > 0
            )
            yield {
                "_key": int(ecosystem_id),
                "brokenWorldPatterns": broken_patterns,
                "ecosystemID": int(ecosystem_id),
                **({"entryPattern": to_plain(entry_pattern),
                    "tags": to_plain(optional(ecosystem, "tags", []))}
                   if request.get("universe") else {"entryDungeonID": entry_dungeon_id}),
                "maxBrokenWorldPatterns": int(
                    optional(ecosystem, "maxBrokenWorldPatterns", 0) or 0
                ),
                "maxNaturalWorldPatterns": int(
                    optional(ecosystem, "maxNaturalWorldPatterns", 0) or 0
                ),
                "minBrokenWorldPatterns": int(
                    optional(ecosystem, "minBrokenWorldPatterns", 0) or 0
                ),
                "minNaturalWorldPatterns": int(
                    optional(ecosystem, "minNaturalWorldPatterns", 0) or 0
                ),
                "name": str(optional(ecosystem, "name", "") or ""),
                "naturalWorldPatterns": natural_patterns,
            }

    report["outputs"]["landscapeEcosystems.jsonl"] = write_jsonl(
        out_dir,
        "landscapeEcosystems.jsonl",
        ecosystem_rows(),
    )
    report["outputs"]["landscapeDungeonTemplates.jsonl"] = write_jsonl(
        out_dir,
        "landscapeDungeonTemplates.jsonl",
        (
            landscape_dungeon_row(dungeon_id, dungeons[dungeon_id])
            for dungeon_id in sorted(referenced_dungeon_ids)
            if dungeon_id in dungeons
        ),
    )
    report["outputs"]["frontierDungeonTemplates.jsonl"] = write_jsonl(
        out_dir,
        "frontierDungeonTemplates.jsonl",
        (
            frontier_dungeon_row(dungeon_id, dungeons[dungeon_id], messages)
            for dungeon_id in sorted_keys(dungeons)
        ),
    )

    if request.get("universe"):
        return
    landscapes = importlib.import_module("landscapeLoader").load(resource_path(request, "landscapes"))

    def rows():
        for solar_system_id in sorted_keys(landscapes):
            landscape = landscapes[solar_system_id]
            feature_sets = (
                ("asteroidBelt", optional(landscape, "asteroidBelts", {})),
                ("trojan", optional(landscape, "trojans", {})),
            )
            for feature_kind, features in feature_sets:
                for feature_id in sorted_keys(features):
                    feature = features[feature_id]
                    feature_tags = [
                        str(tag)
                        for tag in (optional(feature, "tags", []) or [])
                    ]
                    sites = optional(feature, "sites", {}) or {}
                    for site_id in sorted_keys(sites):
                        site = sites[site_id]
                        ecosystem_id = int(site.ecosystemID)
                        ecosystem = ecosystems.get(ecosystem_id)
                        entry_pattern = optional(ecosystem, "entryPattern")
                        dungeon_id = int(optional(entry_pattern, "dungeonID", 0) or 0)
                        dungeon = dungeons.get(dungeon_id)
                        type_id = int(optional(dungeon, "entryTypeID", 46541) or 46541)
                        position = site.position
                        yield {
                            "_key": int(site_id),
                            "archetypeID": int(optional(dungeon, "archetypeID", 0) or 0),
                            "dungeonEntryObjectID": int(
                                optional(dungeon, "entryObjectID", 0) or 0
                            ),
                            "dungeonID": dungeon_id,
                            "dungeonNameID": int(
                                optional(dungeon, "dungeonNameID", 0) or 0
                            ),
                            "ecosystemID": ecosystem_id,
                            "ecosystemName": str(optional(ecosystem, "name", "") or ""),
                            "featureID": int(feature_id),
                            "featureKind": feature_kind,
                            "featureTags": feature_tags,
                            "position": {
                                "x": clean_float(float(position.x)),
                                "y": clean_float(float(position.y)),
                                "z": clean_float(float(position.z)),
                            },
                            "siteID": int(site_id),
                            "solarSystemID": int(solar_system_id),
                            "typeID": type_id,
                        }

    report["outputs"]["landscapeSites.jsonl"] = write_jsonl(
        out_dir,
        "landscapeSites.jsonl",
        rows(),
    )


def static_row(key, value, name_field=None):
    row = object_fields(value)
    row["_key"] = key
    if "center" in row:
        row["position"] = vector(optional(value, "center"))
    if name_field and isinstance(row.get(name_field), str):
        row["name"] = {"en": row[name_field]}
    return row


def export_universe_tables(request, out_dir, report):
    systems = load_static(
        resource_path(request, "systems"),
        resource_path(request, "systemsSchema"),
    )
    regions = load_static(
        resource_path(request, "regions"),
        resource_path(request, "regionsSchema"),
    )
    constellations = load_static(
        resource_path(request, "constellations"),
        resource_path(request, "constellationsSchema"),
    )
    content = load_static(resource_path(request, "solarSystemContent"))
    location_cache = load_static(resource_path(request, "locationCache"))
    jumps = load_static(
        resource_path(request, "jumps"),
        resource_path(request, "jumpsSchema"),
    )

    report["outputs"]["mapRegions.jsonl"] = write_jsonl(
        out_dir,
        "mapRegions.jsonl",
        (static_row(key, regions[key], "name") for key in sorted_keys(regions)),
    )
    report["outputs"]["mapConstellations.jsonl"] = write_jsonl(
        out_dir,
        "mapConstellations.jsonl",
        (static_row(key, constellations[key], "name") for key in sorted_keys(constellations)),
    )

    def solar_system_rows():
        for key in sorted_keys(systems):
            system = systems[key]
            system_content = content.get(key, None)
            star = optional(system_content, "star")
            yield {
                "_key": key,
                "constellationID": int(system.constellationID),
                "name": {"en": str(system.name)},
                "nameID": int(system.nameID),
                "position": vector(system.center),
                "radius": float(optional(system_content, "radius", 0.0)),
                "regionID": int(system.regionID),
                "securityClass": str(optional(system, "securityClass", "")),
                "securityStatus": float(optional(system, "securityStatus", 0.0)),
                "starID": int(optional(star, "id", 0) or 0),
                "sunTypeID": int(optional(system, "sunTypeID", 0) or 0),
            }

    report["outputs"]["mapSolarSystems.jsonl"] = write_jsonl(
        out_dir,
        "mapSolarSystems.jsonl",
        solar_system_rows(),
    )

    def jump_rows():
        for jump in sorted(jumps, key=lambda row: int(row.jumpID)):
            row = object_fields(jump)
            row["_key"] = int(jump.jumpID)
            row["fromCoordinate"] = vector(jump.fromCoordinate)
            row["toCoordinate"] = vector(jump.toCoordinate)
            yield row

    report["outputs"]["mapJumps.jsonl"] = write_jsonl(
        out_dir,
        "mapJumps.jsonl",
        jump_rows(),
    )
    report["outputs"]["locationCache.jsonl"] = write_jsonl(
        out_dir,
        "locationCache.jsonl",
        (
            {"_key": key, "solarSystemID": int(location_cache[key])}
            for key in sorted_keys(location_cache)
        ),
    )

    gate_details = {}
    gate_systems = {}
    for system_id in sorted_keys(content):
        system_content = content[system_id]
        gates = optional(system_content, "stargates")
        if gates is None:
            continue
        for gate_id in sorted_keys(gates):
            gate = gates[gate_id]
            gate_details[int(gate_id)] = {
                "destinationID": int(gate.destination),
                "planetID": int(optional(gate, "planetID", 0) or 0),
                "position": vector(gate.position),
                "solarSystemID": int(system_id),
                "typeID": int(gate.typeID),
            }
            gate_systems[int(gate_id)] = int(system_id)

    database_path = request["mapObjectsDb"]["physicalPath"]
    connection = sqlite3.connect(f"file:{database_path}?mode=ro", uri=True)
    connection.row_factory = sqlite3.Row
    try:
        celestial_rows = connection.execute(
            "SELECT celestialID, celestialNameID, solarSystemID, typeID, groupID, "
            "radius, x, y, z, orbitID, orbitIndex, celestialIndex "
            "FROM celestials ORDER BY celestialID",
        )
        by_group = {6: [], 7: [], 8: [], 10: [], 4870: []}
        for raw in celestial_rows:
            row = {
                "_key": int(raw["celestialID"]),
                "celestialIndex": raw["celestialIndex"],
                "celestialNameID": raw["celestialNameID"],
                "groupID": int(raw["groupID"]),
                "orbitID": raw["orbitID"],
                "orbitIndex": raw["orbitIndex"],
                "position": {
                    "x": clean_float(float(raw["x"])),
                    "y": clean_float(float(raw["y"])),
                    "z": clean_float(float(raw["z"])),
                },
                "radius": int(raw["radius"]) if raw["radius"] is not None else None,
                "solarSystemID": int(raw["solarSystemID"]),
                "typeID": int(raw["typeID"]),
            }
            by_group.setdefault(row["groupID"], []).append(row)

        stars = by_group.pop(6)
        planets = by_group.pop(7)
        moons = by_group.pop(8)
        stargates = by_group.pop(10)
        lagrange_points = by_group.pop(4870)
        if any(by_group.values()):
            unknown = {key: len(value) for key, value in by_group.items() if value}
            raise ValueError(f"Unhandled mapObjects celestial groups: {unknown}")

        for row in stargates:
            detail = gate_details.get(row["_key"])
            if detail is None:
                raise KeyError(f"Stargate {row['_key']} is absent from solarSystemContent.static")
            destination_id = detail["destinationID"]
            row["destination"] = {
                "solarSystemID": gate_systems.get(destination_id, 0),
                "stargateID": destination_id,
            }
            row["planetID"] = detail["planetID"]
            row["position"] = detail["position"]

        report["outputs"]["mapStars.jsonl"] = write_jsonl(
            out_dir, "mapStars.jsonl", iter(stars),
        )
        report["outputs"]["mapPlanets.jsonl"] = write_jsonl(
            out_dir, "mapPlanets.jsonl", iter(planets),
        )
        report["outputs"]["mapMoons.jsonl"] = write_jsonl(
            out_dir, "mapMoons.jsonl", iter(moons),
        )
        report["outputs"]["mapStargates.jsonl"] = write_jsonl(
            out_dir, "mapStargates.jsonl", iter(stargates),
        )
        report["outputs"]["mapLagrangePoints.jsonl"] = write_jsonl(
            out_dir, "mapLagrangePoints.jsonl", iter(lagrange_points),
        )

        station_rows = connection.execute(
            "SELECT stationID, orbitID, solarSystemID, ownerID, typeID, x, y, z, "
            "operationID, reprocessingEfficiency, reprocessingStationsTake, "
            "reprocessingHangarFlag, isConquerable, useOperationName, orbitIndex, "
            "celestialIndex FROM npcStations ORDER BY stationID",
        )

        def stations():
            for raw in station_rows:
                yield {
                    "_key": int(raw["stationID"]),
                    "celestialIndex": raw["celestialIndex"],
                    "isConquerable": bool(raw["isConquerable"]),
                    "operationID": int(raw["operationID"]),
                    "orbitID": int(raw["orbitID"]),
                    "orbitIndex": raw["orbitIndex"],
                    "ownerID": int(raw["ownerID"]),
                    "position": {
                        "x": clean_float(float(raw["x"])),
                        "y": clean_float(float(raw["y"])),
                        "z": clean_float(float(raw["z"])),
                    },
                    "reprocessingEfficiency": float(raw["reprocessingEfficiency"]),
                    "reprocessingHangarFlag": int(raw["reprocessingHangarFlag"]),
                    "reprocessingStationsTake": float(raw["reprocessingStationsTake"]),
                    "solarSystemID": int(raw["solarSystemID"]),
                    "typeID": int(raw["typeID"]),
                    "useOperationName": bool(raw["useOperationName"]),
                }

        report["outputs"]["npcStations.jsonl"] = write_jsonl(
            out_dir, "npcStations.jsonl", stations(),
        )
    finally:
        connection.close()


def main():
    args = parse_args()
    request = read_request(args.request)
    out_dir = os.path.abspath(args.out)
    os.makedirs(out_dir, exist_ok=True)

    install_blue_stub()
    language, messages = load_localization(resource_path(request, "localization"))
    report = {
        "build": request["client"]["build"],
        "localizationLanguage": language,
        "localizationMessages": len(messages),
        "outputs": {},
    }

    sde_meta = {
        "_key": "sde",
        "buildNumber": request["client"]["build"],
        "branch": request["client"]["branch"],
        "codename": request["client"]["codename"],
        "provider": "EVE Frontier installed client cache",
        "releaseDate": None,
        "version": request["client"]["version"],
    }
    if request.get("universe"):
        sde_meta["universe"] = request["universe"]
    report["outputs"]["_sde.jsonl"] = write_jsonl(
        out_dir, "_sde.jsonl", iter((sde_meta,)),
    )

    if request.get("universe"):
        prepare_assembly_layouts(request)
    export_native_tables(request, out_dir, messages, report)
    export_landscape_sites(request, out_dir, messages, report)
    if request.get("universe"):
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        from local_universe import build_sandbox
        graphics = importlib.import_module("graphicIDsLoader").load(resource_path(request, "graphicIDs"))
        for table, rows in build_sandbox(out_dir, graphics, request["client"]["build"]).items():
            name = table + ".jsonl"
            report["outputs"][name] = write_jsonl(out_dir, name, rows)
    else:
        export_universe_tables(request, out_dir, report)
    print(json.dumps(report, sort_keys=True))


if __name__ == "__main__":
    main()
