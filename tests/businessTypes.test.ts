import { describe, expect, it } from "vitest";
import {
  BUSINESS_TYPE_LABELS,
  BUSINESS_TYPE_OPTIONS,
  BUSINESS_TYPE_OTHER_VALUE,
  DEFAULT_BUSINESS_TYPE,
  deriveBusinessTypeSelection,
  isBusinessTypeSelectionComplete,
  normalizePersistedBusinessType,
  serializeBusinessTypeSelection
} from "@/lib/onboarding/businessTypes";

describe("business type options", () => {
  it("defaults to real estate for onboarding", () => {
    expect(DEFAULT_BUSINESS_TYPE).toBe("real_estate");
    expect(BUSINESS_TYPE_LABELS[DEFAULT_BUSINESS_TYPE]).toBe("Real Estate");
  });

  it("includes the core newCoworker industries", () => {
    expect(BUSINESS_TYPE_LABELS.real_estate).toBe("Real Estate");
    expect(BUSINESS_TYPE_LABELS.dental_care).toBe("Dental Care");
    expect(BUSINESS_TYPE_LABELS.hvac_services).toBe("HVAC Services");
    expect(BUSINESS_TYPE_LABELS.medical_practice).toBe("Medical Practice");
    expect(BUSINESS_TYPE_LABELS.insurance_agency).toBe("Insurance Agency");
    expect(BUSINESS_TYPE_LABELS.mortgage_brokerage).toBe("Mortgage Brokerage");
    expect(BUSINESS_TYPE_LABELS.other).toBe("Other");
  });

  it("builds dropdown options from the labels map", () => {
    expect(BUSINESS_TYPE_OPTIONS).toHaveLength(Object.keys(BUSINESS_TYPE_LABELS).length);
    expect(BUSINESS_TYPE_OPTIONS[0]).toEqual({
      value: "real_estate",
      label: "Real Estate"
    });
    expect(BUSINESS_TYPE_OPTIONS).toContainEqual({
      value: "hvac_services",
      label: "HVAC Services"
    });
    // The dropdown label advertises the custom-text flow; the stored slug
    // and its display label (BUSINESS_TYPE_LABELS.other) stay "Other".
    expect(BUSINESS_TYPE_OPTIONS).toContainEqual({
      value: "other",
      label: "Other (I'll type it in)"
    });
  });
});

describe("custom business type selection helpers", () => {
  it("derives known slugs to themselves with no custom text", () => {
    expect(deriveBusinessTypeSelection("consulting")).toEqual({
      selection: "consulting",
      otherText: ""
    });
  });

  it("derives empty/blank storage to the unset state", () => {
    expect(deriveBusinessTypeSelection("")).toEqual({ selection: "", otherText: "" });
    expect(deriveBusinessTypeSelection("   ")).toEqual({ selection: "", otherText: "" });
    expect(deriveBusinessTypeSelection(null)).toEqual({ selection: "", otherText: "" });
    expect(deriveBusinessTypeSelection(undefined)).toEqual({ selection: "", otherText: "" });
  });

  it("derives the bare other sentinel to Other with empty text", () => {
    expect(deriveBusinessTypeSelection("other")).toEqual({
      selection: BUSINESS_TYPE_OTHER_VALUE,
      otherText: ""
    });
  });

  it("derives unknown free-text values to Other with the text preserved", () => {
    expect(deriveBusinessTypeSelection("Drone Photography")).toEqual({
      selection: BUSINESS_TYPE_OTHER_VALUE,
      otherText: "Drone Photography"
    });
  });

  it("serializes known slugs unchanged and keeps spaces in Other text while typing", () => {
    expect(serializeBusinessTypeSelection("consulting", "")).toBe("consulting");
    expect(serializeBusinessTypeSelection("", "ignored")).toBe("");
    // Keystroke path: surrounding spaces stay so the next word can be typed.
    // Save-time normalization is what strips them.
    expect(
      serializeBusinessTypeSelection(BUSINESS_TYPE_OTHER_VALUE, " Drone Photography ")
    ).toBe(" Drone Photography ");
  });

  it("serializes Other with empty text to the bare sentinel so the form keeps its state", () => {
    expect(serializeBusinessTypeSelection(BUSINESS_TYPE_OTHER_VALUE, "")).toBe(
      BUSINESS_TYPE_OTHER_VALUE
    );
    expect(serializeBusinessTypeSelection(BUSINESS_TYPE_OTHER_VALUE, "   ")).toBe(
      BUSINESS_TYPE_OTHER_VALUE
    );
  });

  it("stores custom text of exactly 'other' as the display label so it doesn't collide with the sentinel", () => {
    // Exact "other" is the in-flight sentinel. Rewriting it to the label
    // on this keystroke keeps the text visible and lets the user advance.
    const stored = serializeBusinessTypeSelection(BUSINESS_TYPE_OTHER_VALUE, "other");
    expect(stored).toBe("Other");
    expect(deriveBusinessTypeSelection(stored)).toEqual({
      selection: BUSINESS_TYPE_OTHER_VALUE,
      otherText: "Other"
    });
    expect(isBusinessTypeSelectionComplete(stored)).toBe(true);
    expect(normalizePersistedBusinessType(stored)).toBe("Other");

    // Padding around the word is still an answer, not the bare sentinel.
    // The field keeps those spaces while typing; save stores the label.
    const padded = serializeBusinessTypeSelection(BUSINESS_TYPE_OTHER_VALUE, " other ");
    expect(padded).toBe(" other ");
    expect(deriveBusinessTypeSelection(padded)).toEqual({
      selection: BUSINESS_TYPE_OTHER_VALUE,
      otherText: " other "
    });
    expect(isBusinessTypeSelectionComplete(padded)).toBe(true);
    expect(normalizePersistedBusinessType(padded)).toBe("Other");
  });

  it("round-trips custom text through serialize → derive", () => {
    const stored = serializeBusinessTypeSelection(BUSINESS_TYPE_OTHER_VALUE, "Notary Services");
    expect(deriveBusinessTypeSelection(stored)).toEqual({
      selection: BUSINESS_TYPE_OTHER_VALUE,
      otherText: "Notary Services"
    });
  });

  it("gates advance on empty and bare-other values only", () => {
    expect(isBusinessTypeSelectionComplete("")).toBe(false);
    expect(isBusinessTypeSelectionComplete("   ")).toBe(false);
    expect(isBusinessTypeSelectionComplete(null)).toBe(false);
    expect(isBusinessTypeSelectionComplete(undefined)).toBe(false);
    expect(isBusinessTypeSelectionComplete("other")).toBe(false);
    expect(isBusinessTypeSelectionComplete("consulting")).toBe(true);
    expect(isBusinessTypeSelectionComplete("Drone Photography")).toBe(true);
    // A trailing space on a real answer is still an answer.
    expect(isBusinessTypeSelectionComplete("Drone Photography ")).toBe(true);
  });

  it("keeps internal and trailing spaces through a keystroke round-trip", () => {
    const midWord = serializeBusinessTypeSelection(
      BUSINESS_TYPE_OTHER_VALUE,
      "Drone Photography"
    );
    expect(midWord).toBe("Drone Photography");
    expect(deriveBusinessTypeSelection(midWord)).toEqual({
      selection: BUSINESS_TYPE_OTHER_VALUE,
      otherText: "Drone Photography"
    });

    const trailing = serializeBusinessTypeSelection(BUSINESS_TYPE_OTHER_VALUE, "Drone ");
    expect(trailing).toBe("Drone ");
    expect(deriveBusinessTypeSelection(trailing).otherText).toBe("Drone ");
    expect(isBusinessTypeSelectionComplete(trailing)).toBe(true);

    // A custom value that starts with a known slug must not snap to that
    // option the moment the user types the space before the next word.
    const slugPrefix = serializeBusinessTypeSelection(
      BUSINESS_TYPE_OTHER_VALUE,
      "photography "
    );
    expect(slugPrefix).toBe("photography ");
    expect(deriveBusinessTypeSelection(slugPrefix)).toEqual({
      selection: BUSINESS_TYPE_OTHER_VALUE,
      otherText: "photography "
    });

    const doubled = serializeBusinessTypeSelection(
      BUSINESS_TYPE_OTHER_VALUE,
      "Drone  Photography"
    );
    expect(doubled).toBe("Drone  Photography");
    expect(deriveBusinessTypeSelection(doubled).otherText).toBe("Drone  Photography");
  });

  it("trims custom text only when persisting, and keeps the sentinel collision", () => {
    expect(normalizePersistedBusinessType(" Drone Photography ")).toBe("Drone Photography");
    expect(normalizePersistedBusinessType("Drone ")).toBe("Drone");
    expect(normalizePersistedBusinessType("Drone  Photography")).toBe("Drone  Photography");
    expect(normalizePersistedBusinessType("photography ")).toBe("photography");
    expect(normalizePersistedBusinessType("   ")).toBe("");
    expect(normalizePersistedBusinessType("other")).toBe("other");
    expect(normalizePersistedBusinessType(" other ")).toBe("Other");
    expect(normalizePersistedBusinessType("Other")).toBe("Other");
    expect(normalizePersistedBusinessType("consulting")).toBe("consulting");
    expect(normalizePersistedBusinessType("  consulting  ")).toBe("consulting");
    expect(normalizePersistedBusinessType(null)).toBe("");
    expect(normalizePersistedBusinessType(undefined)).toBe("");
    expect(isBusinessTypeSelectionComplete("   ")).toBe(false);
    expect(isBusinessTypeSelectionComplete("other")).toBe(false);
  });
});
