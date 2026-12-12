/**
 * Authentic Roblox rig contract (issue #8, research §3.5).
 *
 * The animate-roblox-characters workflow (MIT for its own code) insists
 * on *authentic premade rigs* — real R6/R15 bone hierarchies — rather
 * than ad-hoc meshes with look-alike proportions, because Roblox
 * animation import/playback keys off the actual joint names. madblox
 * reimplements that workflow idea originally: no GPL "Cautioned"
 * extension code and no third-party rig binary is copied or bundled
 * here (decision 004). A rig is supplied by the user's own Blender
 * scene/sidecar at generation time; this module only *validates* the
 * bone/clip names a generated result reports.
 *
 * GUESS (unobserved live): exact canonical bone-name lists below are
 * the well-known R6/R15 hierarchies; confirm against a live Studio
 * import of an authentic rig and localise fixes here if they differ.
 */

export type RigType = "r6" | "r15";

export const REQUIRED_R6_BONES: readonly string[] = [
  "HumanoidRootPart",
  "Torso",
  "Head",
  "Left Arm",
  "Right Arm",
  "Left Leg",
  "Right Leg",
] as const;

export const REQUIRED_R15_BONES: readonly string[] = [
  "HumanoidRootPart",
  "LowerTorso",
  "UpperTorso",
  "Head",
  "LeftUpperArm",
  "LeftLowerArm",
  "LeftHand",
  "RightUpperArm",
  "RightLowerArm",
  "RightHand",
  "LeftUpperLeg",
  "LeftLowerLeg",
  "LeftFoot",
  "RightUpperLeg",
  "RightLowerLeg",
  "RightFoot",
] as const;

export function requiredBonesFor(rigType: RigType): readonly string[] {
  return rigType === "r15" ? REQUIRED_R15_BONES : REQUIRED_R6_BONES;
}

/** What a generated/exported model reports about its rig. */
export interface RigInspection {
  bones: string[];
  /** Animation clip/action names present in the exported model. */
  clips: string[];
  raw?: unknown;
}

export interface RigValidation {
  valid: boolean;
  missingBones: string[];
  missingClips: string[];
  requiredBones: readonly string[];
}

export interface RigInspectorLike {
  inspect(input: { filePath?: string; raw?: unknown }): Promise<RigInspection> | RigInspection;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.length > 0) out.push(item);
    else {
      const rec = asRecord(item);
      const name = rec?.name ?? rec?.bone ?? rec?.joint ?? rec?.clip;
      if (typeof name === "string" && name.length > 0) out.push(name);
    }
  }
  return out;
}

function pickList(rec: Record<string, unknown>, keys: string[]): string[] {
  for (const key of keys) {
    const list = stringList(rec[key]);
    if (list.length > 0) return list;
  }
  return [];
}

/**
 * Tolerant default inspector: reads bone/clip name lists out of a
 * sidecar generate/export result payload (structured fields, nested
 * `rig`/`model`/`result` records, or JSON text). Unrecognised shapes
 * degrade to empty lists, which validation then rejects loudly —
 * never silently passes.
 */
export function parseRigInspection(raw: unknown): RigInspection {
  let payload: Record<string, unknown> = {};
  if (typeof raw === "string") {
    try {
      payload = asRecord(JSON.parse(raw) as unknown) ?? {};
    } catch {
      payload = {};
    }
  } else {
    payload = asRecord(raw) ?? {};
    const structured = asRecord(payload.structuredContent);
    if (structured) payload = structured;
  }
  const nested =
    asRecord(payload.rig) ?? asRecord(payload.model) ?? asRecord(payload.result) ?? {};
  const bones = [
    ...pickList(payload, ["bones", "boneNames", "joints", "jointNames"]),
    ...pickList(nested, ["bones", "boneNames", "joints", "jointNames"]),
  ];
  const clips = [
    ...pickList(payload, ["clips", "clipNames", "animations", "animationClips", "actions"]),
    ...pickList(nested, ["clips", "clipNames", "animations", "animationClips", "actions"]),
  ];
  return { bones: [...new Set(bones)], clips: [...new Set(clips)], raw };
}

/** Default inspector used when no {@link RigInspectorLike} is injected. */
export const rawRigInspector: RigInspectorLike = {
  inspect: ({ raw }) => parseRigInspection(raw),
};

/**
 * Validate an inspection against the authentic-rig requirement for
 * `rigType`. `expectedClip`, when given, must be among the clips the
 * model reports; a model with no reported clips at all is invalid
 * (an "animation" with no clip cannot be audited or played).
 */
export function validateRig(
  rigType: RigType,
  inspection: RigInspection,
  expectedClip?: string,
): RigValidation {
  const requiredBones = requiredBonesFor(rigType);
  const present = new Set(inspection.bones);
  const missingBones = requiredBones.filter((b) => !present.has(b));
  const missingClips: string[] = [];
  if (inspection.clips.length === 0) {
    missingClips.push(expectedClip ?? "(any animation clip — model reported none)");
  } else if (expectedClip && !inspection.clips.includes(expectedClip)) {
    missingClips.push(expectedClip);
  }
  return {
    valid: missingBones.length === 0 && missingClips.length === 0,
    missingBones,
    missingClips,
    requiredBones,
  };
}
