/**
 * The appliances a site's device can switch, in a fixed order shared by the API, the CoreS3
 * firmware, the USB bridge and the simulator. Commands and telemetry refer to them by index,
 * so every party must build the list the same way: the customer's quoted loads (first
 * MAX_CONTROLLABLE), else a generic home.
 */

/** The CoreS3 has six button slots; one is "calibrate". */
export const MAX_CONTROLLABLE = 5;

export const GENERIC_APPLIANCES = [
  { name: "fridge", watts: 150, defaultOn: true },
  { name: "fans", watts: 140, defaultOn: true },
  { name: "tv", watts: 90, defaultOn: true },
  { name: "ac", watts: 900, defaultOn: false },
] as const;

export interface ControllableAppliance {
  index: number;
  /** Lower-case appliance name, e.g. "fridge". */
  name: string;
  /** Display label, e.g. "8× lights". */
  label: string;
  /** Total watts when on (unit watts × count). */
  watts: number;
  defaultOn: boolean;
}

export function controllableAppliances(loads?: Array<{ name: string; watts: number; count?: number }>): ControllableAppliance[] {
  if (loads && loads.length > 0) {
    return loads.slice(0, MAX_CONTROLLABLE).map((l, index) => {
      const count = l.count ?? 1;
      const name = l.name.trim().toLowerCase();
      return { index, name, label: count > 1 ? `${count}× ${name}` : name, watts: l.watts * count, defaultOn: true };
    });
  }
  return GENERIC_APPLIANCES.map((a, index) => ({ index, name: a.name, label: a.name, watts: a.watts, defaultOn: a.defaultOn }));
}

/** Find an appliance by name or label, forgiving case, plurals and a leading count ("the ACs"). */
export function findAppliance(list: ControllableAppliance[], query: string): ControllableAppliance | undefined {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/^the\s+/, "")
      .replace(/^\d+\s*×?\s*/, "")
      .replace(/[^a-z0-9 ]/g, "")
      .trim()
      .replace(/s$/, "");
  const q = norm(query);
  if (!q) return undefined;
  return list.find((a) => norm(a.name) === q || norm(a.label) === q);
}
