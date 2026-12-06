import FOV from "./fov/fov.js";
declare type LightColor = [number, number, number];
/** Callback to retrieve cell reflectivity (0..1) */
interface ReflectivityCallback {
    (x: number, y: number): number;
}
/** Will be called for every lit cell */
interface LightingCallback {
    (x: number, y: number, color: LightColor): void;
}
interface Options {
    /** Number of passes. 1 equals to simple FOV of all light sources, >1 means a *highly simplified* radiosity-like algorithm. Default = 1 */
    passes: number;
    /** Cells with emissivity > threshold will be treated as light source in the next pass. Default = 100 */
    emissionThreshold: number;
    /** Max light range, default = 10 */
    range: number;
}
/**
 * Lighting computation, based on a traditional FOV for multiple light sources and multiple passes.
 *
 * The numerical result is identical to a from-scratch recomputation on every
 * `compute()`: every added term is the same independently rounded integer
 * (`Math.round(color[channel] * formFactor)`), and integer addition is
 * associative, so emission order cannot change the result. For the common
 * two-pass setup (direct light + one reflection bounce) the direct and
 * reflected layers are kept persistently and updated by exact deltas when
 * lights are moved/added/removed; topology, FOV algorithm or option changes
 * force a faithful full rebuild.
 */
export default class Lighting {
    private _reflectivityCallback;
    private _options;
    private _fov;
    private _lights;
    private _reflectivityCache;
    private _fovCache;
    /** Coordinate interning: "x,y" -> dense integer id (stable for the instance). */
    private _coordIds;
    private _coordX;
    private _coordY;
    /** Next compute must rebuild all layers from scratch. */
    private _fullRebuild;
    /** Persistent incremental state (only for passes 1/2 after a full build). */
    private _inc;
    constructor(reflectivityCallback: ReflectivityCallback, options?: Partial<Options>);
    /**
     * Adjust options at runtime
     */
    setOptions(options: Partial<Options>): this;
    /**
     * Set the used Field-Of-View algo
     */
    setFOV(fov: FOV): this;
    /**
     * Set (or remove) a light source
     */
    setLight(x: number, y: number, color: null | string | LightColor): this;
    /**
     * Remove all light sources
     */
    clearLights(): void;
    /**
     * Reset the pre-computed topology values. Call whenever the underlying map changes its light-passability.
     */
    reset(): this;
    /**
     * Compute the lighting
     */
    compute(lightingCallback: LightingCallback): this;
    private _idOf;
    private _idOfKey;
    private _computeFull;
    /**
     * Generic pass loop for passes > 2; mirrors the original implementation
     * exactly (fresh litCells/doneCells per compute, same emitter rules).
     */
    private _computeMultiPass;
    /**
     * Compute one iteration from all emitting cells
     */
    private _emitAll;
    /**
     * Prepare a list of emitters for next pass (same rules as the original).
     */
    private _computeEmitters;
    /**
     * Compute one iteration from one cell into a string-keyed color grid
     * (used by the generic multi-pass path).
     */
    private _emitLightFromCell;
    /** Build the persistent D/E/R/cover state for the current light set. */
    private _buildTwoPassState;
    /** Build the persistent state for passes === 1 (direct layer only). */
    private _buildDirectState;
    /** Pass-2 emitter selection from the direct layer (same threshold rule). */
    private _computePass2Emitters;
    /** Incremental compute for passes === 1: only direct-light deltas. */
    private _computeDirectOnlyIncremental;
    /**
     * Incremental compute for passes === 2.
     *
     * The direct layer is updated by the exact difference between the
     * committed light set and the current one. Only cells touched by those
     * direct FOVs can change their reflected-emitter status/color, so the
     * pass-2 emitter set is reconciled on exactly those candidates and the
     * reflected layer is patched with the exact per-emitter term deltas.
     */
    private _computeTwoPassIncremental;
    /**
     * Apply the exact direct-light contribution difference between the
     * committed configuration and `this._lights`. Returns the set of direct
     * light API keys that were added, removed or recolored.
     */
    private _applyLightDiff;
    /** Add (+1) or remove (-1) one direct light's exact contribution. */
    private _applyDirectLight;
    /**
     * Recompute the pass-2 emitter state for every cell whose direct color
     * or direct-source exclusion status could have changed, and patch the
     * reflected layer with exact emitter contribution deltas.
     */
    private _reconcileReflectedEmitters;
    /** Invoke the user callback with fresh snapshot arrays for every lit cell. */
    private _emitResult;
    /** Return the cached FOV entry for an emitter cell, computing it on miss. */
    private _getFov;
    /**
     * Compute FOV ("form factor") for a potential light source at [x,y].
     * The formula and callback filtering are identical to the original
     * `_updateFOV`; the result is stored as a compact parallel-array entry
     * indexed by coordinate id.
     *
     * The original implementation cached targets in a plain object, so a
     * coordinate reported more than once by the FOV algorithm (some FOV
     * implementations, e.g. recursive shadowcasting, can emit duplicates)
     * collapsed to the last assigned form factor. We reproduce that
     * last-write-wins deduplication here so accumulation matches exactly.
     */
    private _buildFov;
    /**
     * Add (sign = +1) or subtract (sign = -1) the independently rounded
     * contribution of one emitter over its FOV into an id-indexed grid.
     */
    private _accumulateId;
    /** Accumulate into the original string-keyed grid (generic multi-pass). */
    private _accumulateString;
    /** Maintain the per-target emitter coverage count used for the lit set. */
    private _bumpCover;
    /** Reflectivity lookup with the same persistent cache as the original. */
    private _getReflectivity;
}
export {};
