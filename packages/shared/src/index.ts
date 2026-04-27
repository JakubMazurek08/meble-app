// Constants shared between web and CAD service.
export const IKEA_ISO_DIRECTION = [-1, -2, 0.5] as const;
export const Z_UP = [0, 0, 1] as const;

/** 15% tolerance when grouping identical small parts (from requirements.md). */
export const PART_GROUP_TOLERANCE = 0.15;

export * from "./schemas";
