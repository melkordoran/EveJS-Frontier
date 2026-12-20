"use strict";

const INSTANCE_ATTRIBUTE_ID_BY_FIELD = Object.freeze({
  online: 2,
  damage: 3,
  charge: 18,
  shieldCharge: 264,
  armorDamage: 266,
  skillPoints: 276,
});

const FRONTIER_ACTIVATION_SEED_ATTRIBUTE_IDS = Object.freeze([
  18, // capacitor charge, absolute GJ
  5635, // Frontier fuel charge, absolute units
]);

function usesTimestampedInfoAttributes(compatibilityProfile) {
  return String(compatibilityProfile || "").trim().toLowerCase() === "frontier";
}

function normalizePackedInstanceRowForProfile(
  packedInstanceRow,
  compatibilityProfile,
  attributeOverrides = null,
) {
  if (
    !usesTimestampedInfoAttributes(compatibilityProfile) ||
    !packedInstanceRow ||
    packedInstanceRow.type !== "packedrow" ||
    !packedInstanceRow.fields ||
    typeof packedInstanceRow.fields !== "object"
  ) {
    return packedInstanceRow;
  }

  const entries = [];
  for (const [field, attributeID] of Object.entries(
    INSTANCE_ATTRIBUTE_ID_BY_FIELD,
  )) {
    if (Object.prototype.hasOwnProperty.call(packedInstanceRow.fields, field)) {
      entries.push([attributeID, packedInstanceRow.fields[field]]);
    }
  }

  const entryIndexByAttributeID = new Map(
    entries.map(([attributeID], index) => [Number(attributeID), index]),
  );
  const overrideEntries = attributeOverrides instanceof Map
    ? [...attributeOverrides.entries()]
    : attributeOverrides && typeof attributeOverrides === "object"
      ? Object.entries(attributeOverrides)
      : [];
  for (const [rawAttributeID, rawValue] of overrideEntries) {
    const attributeID = Number(rawAttributeID);
    const value = Number(rawValue);
    if (!Number.isInteger(attributeID) || !Number.isFinite(value)) {
      continue;
    }
    const existingIndex = entryIndexByAttributeID.get(attributeID);
    if (existingIndex !== undefined) {
      entries[existingIndex] = [attributeID, value];
      continue;
    }
    entryIndexByAttributeID.set(attributeID, entries.length);
    entries.push([attributeID, value]);
  }

  return {
    type: "dict",
    entries,
  };
}

function normalizeInstanceCacheForProfile(
  instanceCache,
  compatibilityProfile,
  attributeOverridesByItemID = null,
) {
  if (
    !usesTimestampedInfoAttributes(compatibilityProfile) ||
    !instanceCache ||
    instanceCache.type !== "dict" ||
    !Array.isArray(instanceCache.entries)
  ) {
    return instanceCache;
  }

  return {
    ...instanceCache,
    entries: instanceCache.entries.map(([itemID, instanceAttributes]) => {
      const attributeOverrides = attributeOverridesByItemID instanceof Map
        ? attributeOverridesByItemID.get(itemID) ??
          attributeOverridesByItemID.get(Number(itemID)) ??
          attributeOverridesByItemID.get(String(itemID))
        : attributeOverridesByItemID &&
            typeof attributeOverridesByItemID === "object"
          ? attributeOverridesByItemID[itemID]
          : null;
      return [
        itemID,
        normalizePackedInstanceRowForProfile(
          instanceAttributes,
          compatibilityProfile,
          attributeOverrides,
        ),
      ];
    }),
  };
}

function buildFrontierActivationSeedOverrides(itemID, attributes = {}) {
  const numericItemID = Number(itemID);
  if (
    !Number.isInteger(numericItemID) ||
    numericItemID <= 0 ||
    !attributes ||
    typeof attributes !== "object"
  ) {
    return null;
  }

  const attributeOverrides = {};
  for (const attributeID of FRONTIER_ACTIVATION_SEED_ATTRIBUTE_IDS) {
    if (!Object.prototype.hasOwnProperty.call(attributes, attributeID)) {
      continue;
    }
    const value = Number(attributes[attributeID]);
    if (Number.isFinite(value)) {
      attributeOverrides[attributeID] = value;
    }
  }
  if (Object.keys(attributeOverrides).length === 0) {
    return null;
  }
  return new Map([[numericItemID, attributeOverrides]]);
}

function normalizeActivationStateForProfile(
  activationState,
  compatibilityProfile,
  attributeOverridesByItemID = null,
) {
  if (
    usesTimestampedInfoAttributes(compatibilityProfile) &&
    Array.isArray(activationState)
  ) {
    const normalizedState = activationState.slice(0, 3);
    normalizedState[0] = normalizeInstanceCacheForProfile(
      normalizedState[0],
      compatibilityProfile,
      attributeOverridesByItemID,
    );
    return normalizedState;
  }
  return activationState;
}

function normalizeInfoAttributesForProfile(
  attributes,
  timestamp,
  compatibilityProfile,
) {
  if (
    !usesTimestampedInfoAttributes(compatibilityProfile) ||
    !attributes ||
    attributes.type !== "dict" ||
    !Array.isArray(attributes.entries)
  ) {
    return attributes;
  }

  return {
    ...attributes,
    entries: attributes.entries.map(([attributeID, value]) => [
      attributeID,
      [value, timestamp],
    ]),
  };
}

module.exports = {
  buildFrontierActivationSeedOverrides,
  normalizeActivationStateForProfile,
  normalizeInfoAttributesForProfile,
  normalizeInstanceCacheForProfile,
  normalizePackedInstanceRowForProfile,
  usesTimestampedInfoAttributes,
};
