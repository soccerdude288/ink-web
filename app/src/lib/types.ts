export type Side = 'left' | 'right';
export type Units = 'cm' | 'in';

export type Circumference = {
  shoulder: number; // cm (deltoid)
  bicep: number;
  elbow: number;
  forearm: number;
  wrist: number;
};

export type ArmLength = {
  shoulderToElbow: number; // cm
  elbowToWrist: number; // cm
};

export type Arm = {
  side: Side;
  units: Units;
  circumference: Circumference;
  length: ArmLength;
};

export type FillMode = 'blackwork' | 'color' | 'greywash';

// Normalized crop rectangle applied to a layer's source image before it's
// painted onto the body surface. All four values are fractions in [0,1] of the
// source image's natural dimensions: (x,y) is the top-left of the kept region,
// (w,h) its size. Missing = use the whole image. The cropped region is still
// stretched to fill the layer's widthCm×heightCm rect (same as an uncropped
// image), so cropping just chooses WHICH part of the source shows.
export type ImageCrop = { x: number; y: number; w: number; h: number };

// Which body surface a layer lives on. The app started arm-only; 'back' adds
// an upper-back / torso panel. Treat a MISSING region as 'arm' everywhere so
// v3-persisted layers and existing tests stay valid without a migration.
export type BodyRegion = 'arm' | 'back';

// A layer's effective region — the single source of truth for "missing = arm".
// Use this instead of reading layer.region directly so the default is uniform.
export function layerRegion(layer: { region?: BodyRegion }): BodyRegion {
  return layer.region ?? 'arm';
}

export type Layer = {
  id: string;
  flashId?: string;
  name: string;
  // Which body surface this layer is placed on. Optional so layers written
  // before this field hydrate cleanly; read sites default a missing value to
  // 'arm'. IMPORTANT — this also re-interprets the two positional fields
  // below for back layers (see angleDeg / y docs).
  region?: BodyRegion;
  // Horizontal position of the layer's CENTER. Its meaning depends on region:
  //
  //   region 'arm' (or missing): ANGLE around the arm, in degrees.
  //     0   = inner-arm front (cylinder's camera-facing side in the default,
  //           palm-forward pose). Verified empirically in
  //           e2e/arm-angle-convention.spec.ts (a layer seeded at angleDeg=0
  //           is hit by a pointerdown on the untouched default camera view; a
  //           layer at 180 never is) — this was previously documented as
  //           "outer-arm front" here, which had it backwards. See
  //           src/lib/arm.ts's INNER_ARM_DEG/OUTER_ARM_DEG for the full
  //           evidence trail.
  //     ±90 = sides of the arm.
  //     ±180 = outer-arm seam (back of cylinder); wraps continuously.
  //     Independent of circumference, so it means the same anatomical thing at
  //     every y — fixes the 2D/3D drift that came from "cm-from-canvas-left".
  //
  //   region 'back': reused as xNorm — a horizontal position in [-100, +100]
  //     as a PERCENT from the spine centerline. Negative = left of spine,
  //     positive = right, 0 = on the spine. The back panel is a flat-ish
  //     surface with no wrap, so this is a linear coordinate, NOT an angle.
  //     (Deliberate reuse of one numeric field to keep Layer monomorphic and
  //     keep serialization unchanged — see Back3D's paintBackTexture.)
  angleDeg: number;
  // Vertical position of the layer's top edge, in cm. Its origin depends on
  // region:
  //   region 'arm' (or missing): cm from the SHOULDER (0 = shoulder; increases
  //     toward the wrist).
  //   region 'back': cm DOWN from the C7 / neck reference (0 = top of the back
  //     panel; increases toward mid-back).
  y: number;
  widthCm: number;
  heightCm: number;
  rotation: number; // deg
  // Number of evenly-spaced copies of this layer drawn around the arm. 1 =
  // single placement (default). N > 1 = N copies at angleDeg + k·(360/N) for
  // k = 0..N-1 — used for designs that wrap around the arm multiple times
  // (chain bands, repeated motifs) without leaving a visible seam where a
  // single stretched copy would meet itself at the back of the cylinder.
  // Optional so v3-persisted layers (which predate this field) hydrate
  // cleanly without a migration; read sites default to 1.
  repeats?: number;
  wrapCorrection: number; // 0..1
  opacity: number; // 0..1
  fillMode: FillMode;
  locked: boolean;
  hidden: boolean;
  // Visual placeholder color before AI flash is generated.
  swatch: string;
  // Optional IndexedDB key (in flashStore) pointing to a generated PNG blob.
  imageBlobId?: string;
  // Optional crop applied to the source image before painting (see ImageCrop).
  // Optional so layers without a crop (the default) serialize unchanged.
  imageCrop?: ImageCrop;
};

export type Session = {
  id: string;
  index: number;
  phase: string;
  durationHours: number;
  layerIds: string[];
};

export type Flash = {
  id: string;
  name: string;
  imageBlobId: string;
  widthCm: number;
  heightCm: number;
  prompt?: string;
  style?: string;
  favorited: boolean;
  placed: boolean;
  createdAt: number;
};

export type Project = {
  id: string;
  name: string;
  version: number;
  arm: Arm;
  layers: Layer[];
  sessions: Session[];
  library: Flash[];
  rate: number;
  createdAt: number;
  updatedAt: number;
};

export type Tool = 'select' | 'grid';
