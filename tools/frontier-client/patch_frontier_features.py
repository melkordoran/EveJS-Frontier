#!/usr/bin/env python3

import argparse
import dis
import hashlib
import importlib.util
import json
import marshal
import os
from pathlib import Path
import shutil
import sys
import types
import warnings
import zipfile


DEFAULT_CLIENT_BUILD = 3474408

RESOURCE_SYNC_MODULE = "eve/client/script/dogma/clientDogmaLocation.pyc"
RESOURCE_SYNC_METHOD = "DogmaLocation.OnModuleAttributeChanges"
# The retail handler already mirrors these three damage-state numerators into
# docked clientDogma. Frontier Creation uses the same notification contract for
# its two current-resource numerators, but the handler otherwise ignores them.
# Keep this allowlist explicit: instanceDataTypeAttributeIDs is far broader and
# includes locally-derived Creation attributes that must not be rebased.
RESOURCE_SYNC_CURRENT_ATTRIBUTE_IDS = (18, 5635)

# These switches are deliberately narrow. Each one corresponds to a server
# surface implemented and regression-tested by EveJS-Frontier. Do not turn the
# rest of frontier.beta into a blanket "everything enabled" patch: most of
# those switches protect client RPCs that the emulator does not yet implement.
MODULE_PATCHES = {
    "frontier/beta.pyc": (
        "FRONTIER_BETA_HIDE_SKILLS",
        "FRONTIER_BETA_HIDE_MAPVIEW_MARKERS",
        "FRONTIER_BETA_DISABLE_SAFE_LOGOFF",
        "FRONTIER_BETA_HIDE_HUD_SYSTEM_INFO_PANEL",
        "FRONTIER_BETA_HIDE_HUD_ROUTE_PANEL",
        "FRONTIER_BETA_HIDE_HUD_SEARCH_PANEL",
    ),
    "frontier/shell/common/const.pyc": (
        "HIDE_SHELL_IMPLANT_SYSTEM",
        "HIDE_SHELL_REIGNMENT_SYSTEM",
    ),
}

# Build 3474408 renamed the old REIGNMENT switch to RAIMENT and ships the
# corrected switch enabled (False) already. Keep the legacy assignment set for
# 3467658, while changing only the still-hidden implant surface in 3474408.
BUILD_MODULE_PATCHES = {
    3467658: MODULE_PATCHES,
    3474408: {
        "frontier/beta.pyc": MODULE_PATCHES["frontier/beta.pyc"],
        "frontier/shell/common/const.pyc": (
            "HIDE_SHELL_IMPLANT_SYSTEM",
        ),
        RESOURCE_SYNC_MODULE: (),
    },
}

BUILD_PROFILES = {
    3467658: {
        "frontier/beta.pyc": {
            "source_member_sha256": "45e3d2487c0a37382c0dec8bdd9792a8c21b2685b24ab4bc1408ce354358eb8d",
            "source_code_sha256": "407cc5255d786655c80aae942db7e73e29bcf00cce34b601236eb71b652eb89b",
            "patched_member_sha256": "ada85572bc7e63d1a7a855cb61f3ae3403ed5727ad29b1c08e543c5d22be1557",
            "patched_code_sha256": "78e6d5f09ef3145b15fad1e195bd76754aa97478b9f9a361332ec68c8d92ab1f",
        },
        "frontier/shell/common/const.pyc": {
            "source_member_sha256": "6bf15cc8a8aa138de48f0f49e4449eb3550791a0802a94e88f6d788f1abd84c6",
            "source_code_sha256": "a340924d86ae5ecc207e823ed1ee7db1cd4f8454c493ffa047b0fe90739cf9ae",
            "patched_member_sha256": "d1d72aae7b651969a29a6f70d8d9c4cc3c4a0d3399ee04a1f1f060008036c559",
            "patched_code_sha256": "d117e6d617d5dc83af9bc413cf9f3c1ed65123a0464f0b028d573138a0168b13",
        },
    },
    3474408: {
        "frontier/beta.pyc": {
            "source_member_sha256": "3ada306336bbef391317ca0ab853d507f2b9bf9934f0eb0eaa1e17634303eb53",
            "source_code_sha256": "5280137bf5d4a200b8da21524069605ae9faf8e6ebbcbd3c0ace46edd8e580ca",
            "patched_member_sha256": "001e04e6d14aeb85e75f03896c84638a6292c8fa9b56f1870a48aaa4fe64c190",
            "patched_code_sha256": "5d53d39d3d1ca156d124540d99c7c771b7ab331a215558bb36f612a48d078495",
        },
        "frontier/shell/common/const.pyc": {
            "source_member_sha256": "6c4c6509534082170d5c05b193b1903f4656229f6b90edcbe0eb4edb4012fdfb",
            "source_code_sha256": "e7a195fbc655411a1ee49abc37a44e0a8a30287cf621165d064de28622c6aa61",
            "patched_member_sha256": "35188747970a852bbeaabdd4a5840a7be5beb2eb46d6dec8de1212610f9fa11c",
            "patched_code_sha256": "d81eed85f3c888fe31025c1420a7f6fbf7bf7d23cee34d409a245a04f2eb0437",
        },
        RESOURCE_SYNC_MODULE: {
            "source_member_sha256": "aff82703076f37cdc977a3d53b53f9209deb137df19e27c8e340f32c3b58f0c6",
            "source_code_sha256": "2038e38893aef7ea346cc80655a7a0bf282f4fc7e642777f2e4171a3eebcec96",
            "source_method_code_sha256": "e1c7aafff2443dcdc7e17a9fd5c33b89e950f0c7e65137bc1accf4b94ecdc319",
            "patched_member_sha256": "f8b0898d5c97e799ab1910b9b0a1165a56694ed5aa1ff90a207ab4a12ac3626c",
            "patched_code_sha256": "a011523242aea78c964089129dc3f8d0100d3ffe9695ee6b143c71b0b8ecac69",
            "patched_method_code_sha256": "e63dfb9ab847cfa66ddec816a604aa18a64149ce1546156884f3704f6d99e2cf",
            "source_member_size": 92787,
            "patched_member_size": 93023,
            "method": RESOURCE_SYNC_METHOD,
            "preservedDamageAttributeIDs": [3, 266, 264],
            "currentResourceAttributeIDs": [18, 5635],
        },
    },
}


class FeaturePatchError(RuntimeError):
    pass


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def normalize_constant(value):
    if isinstance(value, types.CodeType):
        return ["code", code_signature(value)]
    if isinstance(value, tuple):
        return ["tuple", [normalize_constant(item) for item in value]]
    if isinstance(value, frozenset):
        normalized = [normalize_constant(item) for item in value]
        return ["frozenset", sorted(normalized, key=repr)]
    if isinstance(value, bytes):
        return ["bytes", value.hex()]
    if value is Ellipsis:
        return ["ellipsis"]
    return [type(value).__name__, repr(value)]


def code_signature(code):
    return [
        code.co_argcount,
        code.co_posonlyargcount,
        code.co_kwonlyargcount,
        code.co_nlocals,
        code.co_stacksize,
        code.co_flags,
        code.co_code.hex(),
        normalize_constant(code.co_consts),
        list(code.co_names),
        list(code.co_varnames),
        list(code.co_freevars),
        list(code.co_cellvars),
        code.co_filename,
        code.co_name,
        code.co_qualname,
        code.co_firstlineno,
        code.co_linetable.hex(),
        code.co_exceptiontable.hex(),
    ]


def code_sha256(code):
    payload = json.dumps(
        code_signature(code),
        separators=(",", ":"),
        ensure_ascii=True,
    ).encode("ascii")
    return sha256_bytes(payload)


def require_python_312():
    if sys.version_info[:2] != (3, 12):
        raise FeaturePatchError(
            "Frontier feature patch requires Python 3.12 to preserve client bytecode."
        )


def resolve_build_profile(client_build):
    profile = BUILD_PROFILES.get(client_build)
    if profile is None:
        raise FeaturePatchError(
            f"No exact Frontier feature patch profile is available for build {client_build}."
        )
    return profile


def resolve_module_patches(client_build):
    module_patches = BUILD_MODULE_PATCHES.get(client_build)
    if module_patches is None:
        raise FeaturePatchError(
            "No exact Frontier feature assignment profile is available for "
            f"build {client_build}."
        )
    return module_patches


def load_modules(archive_path, module_patches=MODULE_PATCHES):
    modules = {}
    try:
        with zipfile.ZipFile(archive_path, "r") as archive:
            for module_name in module_patches:
                matches = [
                    entry for entry in archive.infolist()
                    if entry.filename == module_name
                ]
                if len(matches) != 1:
                    raise FeaturePatchError(
                        f"Expected one {module_name} entry, found {len(matches)}."
                    )
                member = archive.read(matches[0])
                if len(member) < 16 or member[:4] != importlib.util.MAGIC_NUMBER:
                    raise FeaturePatchError(
                        f"Unexpected Python bytecode header in {module_name}."
                    )
                try:
                    code = marshal.loads(member[16:])
                except (EOFError, TypeError, ValueError) as error:
                    raise FeaturePatchError(
                        f"Could not decode {module_name}: {error}"
                    ) from error
                modules[module_name] = (member, code)
    except (OSError, KeyError, zipfile.BadZipFile) as error:
        raise FeaturePatchError(
            f"Could not read Frontier feature modules from {archive_path}: {error}"
        ) from error
    return modules


def find_assignments(code, names):
    instructions = list(dis.get_instructions(code))
    assignments = {}
    for index, instruction in enumerate(instructions):
        if instruction.opname != "STORE_NAME" or instruction.argval not in names:
            continue
        if instruction.argval in assignments or index == 0:
            raise FeaturePatchError(
                f"Could not identify a unique assignment for {instruction.argval}."
            )
        load_instruction = instructions[index - 1]
        if load_instruction.opname != "LOAD_CONST" or not isinstance(
            load_instruction.argval, bool
        ):
            raise FeaturePatchError(
                f"{instruction.argval} is not assigned from a boolean constant."
            )
        assignments[instruction.argval] = load_instruction
    missing = sorted(set(names).difference(assignments))
    if missing:
        raise FeaturePatchError(
            f"Missing Frontier feature assignments: {', '.join(missing)}."
        )
    return assignments


def find_code_object(code, qualname):
    matches = []

    def visit(candidate):
        if candidate.co_qualname == qualname:
            matches.append(candidate)
        for constant in candidate.co_consts:
            if isinstance(constant, types.CodeType):
                visit(constant)

    visit(code)
    if len(matches) != 1:
        raise FeaturePatchError(
            f"Expected one {qualname} code object, found {len(matches)}."
        )
    return matches[0]


def replace_code_object(code, target, replacement):
    changed = False
    constants = []
    for constant in code.co_consts:
        if constant is target:
            constants.append(replacement)
            changed = True
        elif isinstance(constant, types.CodeType):
            nested = replace_code_object(constant, target, replacement)
            constants.append(nested)
            changed = changed or nested is not constant
        else:
            constants.append(constant)
    if not changed:
        return code
    return code.replace(co_consts=tuple(constants))


def validate_resource_sync_method(method, patched):
    if method.co_qualname != RESOURCE_SYNC_METHOD:
        raise FeaturePatchError("Unexpected resource-sync method identity.")
    if tuple(method.co_varnames[:10]) != (
        "self",
        "changes",
        "change",
        "eventName",
        "ownerID",
        "itemID",
        "attributeID",
        "time",
        "newValue",
        "oldValue",
    ):
        raise FeaturePatchError("Resource-sync method arguments or locals changed.")
    if patched:
        if RESOURCE_SYNC_CURRENT_ATTRIBUTE_IDS not in method.co_consts:
            raise FeaturePatchError("Patched current-resource allowlist is missing.")
        if "damageStateAttributes" not in method.co_names:
            raise FeaturePatchError("Patched method lost its damage-state gate.")
        if method.co_names.count("ScatterEvent") != 1:
            raise FeaturePatchError("Patched method changed damage event dispatch.")
    else:
        instructions = {
            instruction.offset: instruction
            for instruction in dis.get_instructions(method)
        }
        expected = (
            (1036, "LOAD_FAST", "attributeID"),
            (1038, "LOAD_FAST", "self"),
            (1040, "LOAD_ATTR", "dogmaStaticMgr"),
            (1060, "LOAD_ATTR", "damageStateAttributes"),
            (1080, "CONTAINS_OP", 0),
            (1082, "POP_JUMP_IF_FALSE", 1248),
        )
        actual = tuple(
            (
                offset,
                instructions[offset].opname,
                instructions[offset].argval,
            )
            for offset, _opname, _argval in expected
        )
        if actual != expected:
            raise FeaturePatchError(
                "Retail resource-sync predicate no longer matches its proven shape."
            )


def build_resource_sync_method(source_method):
    # Recompile only this authenticated method so the new resource branch has
    # its own control flow and does not emit the damage-only ScatterEvent. The
    # surrounding module, archive member, globals, and every other method stay
    # byte-for-byte untouched.
    source = """\
class DogmaLocation:
    def OnModuleAttributeChanges(self, changes):
        changes.sort(key=lambda change: change[4])
        for change in changes:
            try:
                eventName, ownerID, itemID, attributeID, time, newValue, oldValue, _ = change
                if attributeID == const.attributeQuantity:
                    if isinstance(itemID, tuple) and not self.IsItemLoaded(itemID[0]):
                        self.LogInfo("got an module attribute change and the item wasn't loaded", itemID)
                        continue
                    if newValue == 0:
                        self.SetAttributeValue(itemID, const.attributeQuantity, newValue)
                        self.UnfitAndUnloadItem(itemID[0], itemID)
                    else:
                        if itemID != self.GetSubLocation(itemID[0], itemID[1]):
                            self.FitItemToLocation(itemID[0], itemID, itemID[1])
                        self.dogma_item_registry.get_dogma_item(itemID).attributes[attributeID].SetBaseValue(newValue)
                elif attributeID == const.attributeIsOnline:
                    if not self.IsItemLoaded(itemID):
                        continue
                    dogmaItem = self.SafeGetDogmaItem(itemID)
                    shipID = dogmaItem.GetShipID()
                    if shipID is not None and not self.IsItemLoaded(shipID):
                        self.LogInfo("got a module online attribute change and the ship wasn't loaded", itemID, shipID)
                        continue
                    if newValue == self.GetAttributeValue(itemID, const.attributeIsOnline):
                        continue
                    if newValue == 0:
                        self.StopEffect(const.effectOnline, itemID)
                    else:
                        self.Activate(itemID, const.effectOnline)
                elif self.IsItemLoaded(itemID) and attributeID in (18, 5635):
                    dogmaItem = self.dogma_item_registry.get_dogma_item(itemID)
                    dogmaItem.attributes[attributeID].SetBaseValue(newValue)
                elif self.IsItemLoaded(itemID) and attributeID in self.dogmaStaticMgr.damageStateAttributes:
                    dogmaItem = self.dogma_item_registry.get_dogma_item(itemID)
                    dogmaItem.attributes[attributeID].SetBaseValue(newValue)
                    sm.ScatterEvent("OnDamageStateChanged", itemID, attributeID, newValue, oldValue)
            except Exception:
                log.LogException("OnModuleAttributeChanges::Unexpected exception", toMsgWindow=0)
"""
    compiled = compile(source, source_method.co_filename, "exec")
    replacement = find_code_object(compiled, RESOURCE_SYNC_METHOD)
    replacement = replacement.replace(
        co_firstlineno=source_method.co_firstlineno,
        co_filename=source_method.co_filename,
        co_name=source_method.co_name,
        co_qualname=source_method.co_qualname,
    )
    validate_resource_sync_method(replacement, patched=True)
    return replacement


def inspect_module_state(
    module_name,
    member,
    code,
    profile,
    module_patches=MODULE_PATCHES,
):
    if module_name == RESOURCE_SYNC_MODULE:
        member_digest = sha256_bytes(member)
        code_digest = code_sha256(code)
        if (
            member_digest == profile["source_member_sha256"]
            and code_digest == profile["source_code_sha256"]
            and len(member) == profile["source_member_size"]
        ):
            method = find_code_object(code, RESOURCE_SYNC_METHOD)
            if sha256_bytes(method.co_code) != profile["source_method_code_sha256"]:
                raise FeaturePatchError("Source resource-sync method hash changed.")
            validate_resource_sync_method(
                method, patched=False
            )
            return "source"
        if (
            member_digest == profile["patched_member_sha256"]
            and code_digest == profile["patched_code_sha256"]
            and len(member) == profile["patched_member_size"]
        ):
            method = find_code_object(code, RESOURCE_SYNC_METHOD)
            if sha256_bytes(method.co_code) != profile["patched_method_code_sha256"]:
                raise FeaturePatchError("Patched resource-sync method hash changed.")
            validate_resource_sync_method(
                method, patched=True
            )
            return "patched"
        raise FeaturePatchError(
            f"{module_name} is not the supported source or patched module "
            f"(member_sha256={member_digest}, code_sha256={code_digest})."
        )
    assignments = find_assignments(code, module_patches[module_name])
    values = {instruction.argval for instruction in assignments.values()}
    member_digest = sha256_bytes(member)
    code_digest = code_sha256(code)
    if (
        values == {True}
        and member_digest == profile["source_member_sha256"]
        and code_digest == profile["source_code_sha256"]
    ):
        return "source"
    if (
        values == {False}
        and member_digest == profile["patched_member_sha256"]
        and code_digest == profile["patched_code_sha256"]
    ):
        return "patched"
    raise FeaturePatchError(
        f"{module_name} is not the supported source or patched module "
        f"(values={sorted(values)!r}, member_sha256={member_digest}, "
        f"code_sha256={code_digest})."
    )


def inspect_states(modules, build_profile, module_patches=MODULE_PATCHES):
    states = {
        module_name: inspect_module_state(
            module_name,
            member,
            code,
            build_profile[module_name],
            module_patches,
        )
        for module_name, (member, code) in modules.items()
    }
    unique_states = set(states.values())
    if unique_states == {"source"}:
        return "source", states
    if unique_states == {"patched"}:
        return "patched", states
    return "partial", states


def build_patched_member(
    module_name,
    member,
    code,
    profile,
    module_patches=MODULE_PATCHES,
):
    if module_name == RESOURCE_SYNC_MODULE:
        method = find_code_object(code, RESOURCE_SYNC_METHOD)
        validate_resource_sync_method(method, patched=False)
        patched_method = build_resource_sync_method(method)
        patched_code = replace_code_object(code, method, patched_method)
        patched_member = member[:16] + marshal.dumps(patched_code)
        if code_sha256(patched_code) != profile["patched_code_sha256"]:
            raise FeaturePatchError(f"Patched {module_name} code did not match.")
        if sha256_bytes(patched_member) != profile["patched_member_sha256"]:
            raise FeaturePatchError(f"Patched {module_name} member did not match.")
        return patched_member
    assignments = find_assignments(code, module_patches[module_name])
    if any(instruction.argval is not True for instruction in assignments.values()):
        raise FeaturePatchError(f"{module_name} is not in the source-disabled state.")

    constants = list(code.co_consts)
    false_index = next(
        (index for index, value in enumerate(constants) if value is False),
        None,
    )
    if false_index is None:
        false_index = len(constants)
        constants.append(False)
    if false_index >= 256:
        raise FeaturePatchError(f"{module_name} needs an extended constant operand.")

    bytecode = bytearray(code.co_code)
    for name, instruction in assignments.items():
        if instruction.arg is None or instruction.arg >= 256:
            raise FeaturePatchError(f"Unexpected LOAD_CONST operand for {name}.")
        if (
            bytecode[instruction.offset] != instruction.opcode
            or bytecode[instruction.offset + 1] != instruction.arg
        ):
            raise FeaturePatchError(f"Bytecode changed while patching {name}.")
        bytecode[instruction.offset + 1] = false_index

    patched_code = code.replace(
        co_code=bytes(bytecode),
        co_consts=tuple(constants),
    )
    patched_member = member[:16] + marshal.dumps(patched_code)
    if code_sha256(patched_code) != profile["patched_code_sha256"]:
        raise FeaturePatchError(f"Patched {module_name} code did not match.")
    if sha256_bytes(patched_member) != profile["patched_member_sha256"]:
        raise FeaturePatchError(f"Patched {module_name} member did not match.")
    return patched_member


def rewrite_archive(archive_path, patched_members):
    temporary_path = archive_path.with_name(
        f".{archive_path.name}.features-{os.getpid()}.tmp"
    )
    try:
        found = {module_name: 0 for module_name in patched_members}
        with warnings.catch_warnings():
            warnings.filterwarnings("ignore", message="Duplicate name:.*")
            with zipfile.ZipFile(archive_path, "r") as source:
                with zipfile.ZipFile(temporary_path, "w", allowZip64=True) as target:
                    target.comment = source.comment
                    for entry in source.infolist():
                        payload = source.read(entry)
                        if entry.filename in patched_members:
                            payload = patched_members[entry.filename]
                            found[entry.filename] += 1
                        target.writestr(entry, payload)
        invalid = [name for name, count in found.items() if count != 1]
        if invalid:
            raise FeaturePatchError(
                "Could not replace exact Frontier feature members: "
                + ", ".join(invalid)
            )
        shutil.copystat(archive_path, temporary_path)
        with temporary_path.open("r+b") as handle:
            os.fsync(handle.fileno())
        os.replace(temporary_path, archive_path)
    finally:
        temporary_path.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(
        description="Enable tested Frontier UI and gameplay surfaces in staged code.ccp."
    )
    parser.add_argument("--archive", type=Path, required=True)
    parser.add_argument("--build", type=int, default=DEFAULT_CLIENT_BUILD)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()

    require_python_312()
    build_profile = resolve_build_profile(args.build)
    module_patches = resolve_module_patches(args.build)
    archive_path = args.archive.expanduser().resolve()
    modules = load_modules(archive_path, module_patches)
    state, states = inspect_states(modules, build_profile, module_patches)
    if args.check:
        print(state)
        return 0

    patched_members = {}
    for module_name, module_state in states.items():
        if module_state != "source":
            continue
        member, code = modules[module_name]
        patched_members[module_name] = build_patched_member(
            module_name,
            member,
            code,
            build_profile[module_name],
            module_patches,
        )
    if patched_members:
        rewrite_archive(archive_path, patched_members)

    patched_state, _patched_states = inspect_states(
        load_modules(archive_path, module_patches),
        build_profile,
        module_patches,
    )
    if patched_state != "patched":
        raise FeaturePatchError("Frontier feature patch verification failed.")
    print("patched")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except FeaturePatchError as error:
        print(f"[evejs-frontier] {error}", file=sys.stderr)
        raise SystemExit(1)
