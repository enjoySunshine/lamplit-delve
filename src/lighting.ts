import FOV from "./fov/fov.js";
import * as Color from "./color.js";

type LightColor = [number, number, number];

/** Callback to retrieve cell reflectivity (0..1) */
interface ReflectivityCallback { (x:number, y:number): number };

/** Will be called for every lit cell */
interface LightingCallback { (x:number, y:number, color: LightColor ): void };

interface LightingMap { [key:string]: LightColor };
interface NumberMap { [key:string]: number };

interface Options {
	/** Number of passes. 1 equals to simple FOV of all light sources, >1 means a *highly simplified* radiosity-like algorithm. Default = 1 */
	passes: number,
	/** Cells with emissivity > threshold will be treated as light source in the next pass. Default = 100 */
	emissionThreshold: number,
	/** Max light range, default = 10 */
	range: number
}

/**
 * Cached FOV ("form factor") for one potential emitter cell, addressed by
 * an internal numeric coordinate id. Parallel arrays keep the hot emission
 * loop allocation-free: `ids[i]` is the target cell id and `factors[i]` is
 * `visibility * (1 - distance / range)`.
 */
interface FovEntry {
	ids: number[];
	factors: number[];
}

/** Dense three-channel integer grid indexed by coordinate id. */
type IdGrid = Array<LightColor | undefined>;

/**
 * Persistent, incrementally maintained state for the 1/2-pass engines.
 *
 * `D` is the accumulated direct (first-pass) light, `R` the accumulated
 * reflected (second-pass) light and `E` the active second-pass emitters
 * (coordinate id -> computed emission color). `cover[id]` counts how many
 * current emitters (direct lights + reflected emitters) have the cell in
 * their FOV; positive entries are exactly the cells the original
 * from-scratch `compute()` would report.
 */
interface IncrementalState {
	D: IdGrid;
	R: IdGrid;
	E: Map<number, LightColor>;
	cover: number[];
	/** Committed direct-light set as API keys ("x,y") -> color. */
	committedLights: Map<string, LightColor>;
}

/** Parse a "x,y" key produced by the public API / generic path. */
function parseKey(key: string): [number, number] {
	const comma = key.indexOf(",");
	return [parseInt(key.slice(0, comma), 10), parseInt(key.slice(comma + 1), 10)];
}

function sameColor(a: LightColor | undefined, b: LightColor | null | undefined): boolean {
	return !!a && !!b && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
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
	private _reflectivityCallback: ReflectivityCallback;
	private _options!: Options;
	private _fov!: FOV;
	private _lights: LightingMap;
	private _reflectivityCache: NumberMap;
	private _fovCache: Map<number, FovEntry>;

	/** Coordinate interning: "x,y" -> dense integer id (stable for the instance). */
	private _coordIds: Map<string, number>;
	private _coordX: number[];
	private _coordY: number[];

	/** Next compute must rebuild all layers from scratch. */
	private _fullRebuild: boolean;
	/** Persistent incremental state (only for passes 1/2 after a full build). */
	private _inc: IncrementalState | null;

	constructor(reflectivityCallback: ReflectivityCallback, options: Partial<Options> = {}) {
		this._reflectivityCallback = reflectivityCallback;
		this._options = {} as Options;
		options = Object.assign({
			passes: 1,
			emissionThreshold: 100,
			range: 10
		}, options);

		this._lights = {};
		this._reflectivityCache = {};
		this._fovCache = new Map();
		this._coordIds = new Map();
		this._coordX = [];
		this._coordY = [];
		this._fullRebuild = true;
		this._inc = null;

		this.setOptions(options);
	}

	/**
	 * Adjust options at runtime
	 */
	setOptions(options: Partial<Options>) {
		Object.assign(this._options, options);
		/* Any parameter change can alter emitter selection / form factors;
		 * drop the incremental layers and rebuild on the next compute. */
		this._fullRebuild = true;
		this._inc = null;
		if (options && options.range) { this.reset(); }
		return this;
	}

	/**
	 * Set the used Field-Of-View algo
	 */
	setFOV(fov: FOV) {
		this._fov = fov;
		this._fovCache.clear();
		this._fullRebuild = true;
		this._inc = null;
		return this;
	}

	/**
	 * Set (or remove) a light source
	 */
	setLight(x: number, y: number, color: null | string | LightColor) {
		let key = x + "," + y;

		if (color) {
			this._lights[key] = (typeof(color) == "string" ? Color.fromString(color) as LightColor : color);
		} else {
			delete this._lights[key];
		}
		return this;
	}

	/**
	 * Remove all light sources
	 */
	clearLights() { this._lights = {}; }

	/**
	 * Reset the pre-computed topology values. Call whenever the underlying map changes its light-passability.
	 */
	reset() {
		this._reflectivityCache = {};
		this._fovCache.clear();
		/* Terrain changed: never reuse layers derived from the old passability. */
		this._fullRebuild = true;
		this._inc = null;

		return this;
	}

	/**
	 * Compute the lighting
	 */
	compute(lightingCallback: LightingCallback) {
		if (!this._fullRebuild && this._inc) {
			if (this._options.passes === 2) {
				this._computeTwoPassIncremental(lightingCallback);
				return this;
			}
			if (this._options.passes === 1) {
				this._computeDirectOnlyIncremental(lightingCallback);
				return this;
			}
		}

		this._computeFull(lightingCallback);
		return this;
	}

	/* ------------------------------------------------------------------ */
	/* Coordinate interning                                                */
	/* ------------------------------------------------------------------ */

	private _idOf(x: number, y: number): number {
		let key = x + "," + y;
		let id = this._coordIds.get(key);
		if (id === undefined) {
			id = this._coordX.length;
			this._coordIds.set(key, id);
			this._coordX.push(x);
			this._coordY.push(y);
		}
		return id;
	}

	private _idOfKey(key: string): number {
		let [x, y] = parseKey(key);
		return this._idOf(x, y);
	}

	/* ------------------------------------------------------------------ */
	/* Full (from-scratch) computation, faithful to the original algorithm */
	/* ------------------------------------------------------------------ */

	private _computeFull(lightingCallback: LightingCallback) {
		if (this._options.passes === 2) {
			let state = this._buildTwoPassState();
			this._inc = state;
			this._fullRebuild = false;
			this._emitResult(lightingCallback, state);
			return;
		}

		if (this._options.passes === 1) {
			let state = this._buildDirectState();
			this._inc = state;
			this._fullRebuild = false;
			this._emitResult(lightingCallback, state);
			return;
		}

		this._computeMultiPass(lightingCallback);
		this._inc = null;
		this._fullRebuild = false;
	}

	/**
	 * Generic pass loop for passes > 2; mirrors the original implementation
	 * exactly (fresh litCells/doneCells per compute, same emitter rules).
	 */
	private _computeMultiPass(lightingCallback: LightingCallback) {
		let doneCells: {[key:string]:number} = {};
		let emittingCells: LightingMap = {};
		let litCells: Map<string, LightColor> = new Map();

		for (let key in this._lights) { /* prepare emitters for first pass */
			let light = this._lights[key];
			let emitter: LightColor = [0, 0, 0];
			Color.add_(emitter, light);
			emittingCells[key] = emitter;
		}

		for (let i=0;i<this._options.passes;i++) { /* main loop */
			this._emitAll(emittingCells, litCells, doneCells);
			if (i+1 == this._options.passes) { continue; } /* not for the last pass */
			emittingCells = this._computeEmitters(litCells, doneCells);
		}

		for (let litKey of litCells.keys()) { /* let the user know what and how is lit */
			let [x, y] = parseKey(litKey);
			let color = litCells.get(litKey) as LightColor;
			lightingCallback(x, y, [color[0], color[1], color[2]]);
		}
	}

	/**
	 * Compute one iteration from all emitting cells
	 */
	private _emitAll(emittingCells: LightingMap, litCells: Map<string, LightColor>, doneCells: {[key:string]:number}) {
		for (let key in emittingCells) {
			let [x, y] = parseKey(key);
			this._emitLightFromCell(x, y, emittingCells[key], litCells);
			doneCells[key] = 1;
		}
	}

	/**
	 * Prepare a list of emitters for next pass (same rules as the original).
	 */
	private _computeEmitters(litCells: Map<string, LightColor>, doneCells: {[key:string]:number}): LightingMap {
		let result: LightingMap = {};

		for (let key of litCells.keys()) {
			if (key in doneCells) { continue; } /* already emitted */

			let color = litCells.get(key) as LightColor;
			let [x, y] = parseKey(key);
			let reflectivity = this._getReflectivity(key, x, y);

			if (reflectivity == 0) { continue; } /* will not reflect at all */

			/* compute emission color */
			let emission: LightColor = [0, 0, 0];
			let intensity = 0;
			for (let i=0;i<3;i++) {
				let part = Math.round(color[i]*reflectivity);
				emission[i] = part;
				intensity += part;
			}
			if (intensity > this._options.emissionThreshold) { result[key] = emission; }
		}

		return result;
	}

	/**
	 * Compute one iteration from one cell into a string-keyed color grid
	 * (used by the generic multi-pass path).
	 */
	private _emitLightFromCell(x: number, y: number, color: LightColor, litCells: Map<string, LightColor>) {
		let fov = this._getFov(x, y);
		this._accumulateString(fov, color, litCells);
	}

	/* ------------------------------------------------------------------ */
	/* Two-pass layered build + exact incremental updates (id grids)       */
	/* ------------------------------------------------------------------ */

	/** Build the persistent D/E/R/cover state for the current light set. */
	private _buildTwoPassState(): IncrementalState {
		let state: IncrementalState = {
			D: [],
			R: [],
			E: new Map(),
			cover: [],
			committedLights: new Map()
		};
		let directIds = new Set<number>();

		for (let key of Object.keys(this._lights)) {
			let color = this._lights[key];
			state.committedLights.set(key, color);
			let id = this._idOfKey(key);
			directIds.add(id);

			let [x, y] = parseKey(key);
			let fov = this._getFov(x, y);
			this._accumulateId(fov, color, state.D, 1);
			this._bumpCover(state.cover, fov, 1);
		}

		state.E = this._computePass2Emitters(state.D, directIds);
		for (let [id, emission] of state.E) {
			let fov = this._getFov(this._coordX[id], this._coordY[id]);
			this._accumulateId(fov, emission, state.R, 1);
			this._bumpCover(state.cover, fov, 1);
		}

		return state;
	}

	/** Build the persistent state for passes === 1 (direct layer only). */
	private _buildDirectState(): IncrementalState {
		let state: IncrementalState = {
			D: [],
			R: [],
			E: new Map(),
			cover: [],
			committedLights: new Map()
		};

		for (let key of Object.keys(this._lights)) {
			let color = this._lights[key];
			state.committedLights.set(key, color);

			let [x, y] = parseKey(key);
			let fov = this._getFov(x, y);
			this._accumulateId(fov, color, state.D, 1);
			this._bumpCover(state.cover, fov, 1);
		}

		return state;
	}

	/** Pass-2 emitter selection from the direct layer (same threshold rule). */
	private _computePass2Emitters(D: IdGrid, directIds: Set<number>): Map<number, LightColor> {
		let result = new Map<number, LightColor>();
		let threshold = this._options.emissionThreshold;

		for (let id = 0; id < D.length; id++) {
			let color = D[id];
			if (!color) { continue; }
			if (directIds.has(id)) { continue; } /* direct sources never re-emit */

			let x = this._coordX[id];
			let y = this._coordY[id];
			let reflectivity = this._getReflectivity(x + "," + y, x, y);
			if (reflectivity == 0) { continue; } /* will not reflect at all */

			let emission: LightColor = [
				Math.round(color[0]*reflectivity),
				Math.round(color[1]*reflectivity),
				Math.round(color[2]*reflectivity)
			];
			let intensity = emission[0] + emission[1] + emission[2];
			if (intensity > threshold) { result.set(id, emission); }
		}

		return result;
	}

	/** Incremental compute for passes === 1: only direct-light deltas. */
	private _computeDirectOnlyIncremental(lightingCallback: LightingCallback) {
		let state = this._inc as IncrementalState;
		this._applyLightDiff(state);
		this._emitResult(lightingCallback, state);
		state.committedLights = new Map(Object.entries(this._lights) as Array<[string, LightColor]>);
	}

	/**
	 * Incremental compute for passes === 2.
	 *
	 * The direct layer is updated by the exact difference between the
	 * committed light set and the current one. Only cells touched by those
	 * direct FOVs can change their reflected-emitter status/color, so the
	 * pass-2 emitter set is reconciled on exactly those candidates and the
	 * reflected layer is patched with the exact per-emitter term deltas.
	 */
	private _computeTwoPassIncremental(lightingCallback: LightingCallback) {
		let state = this._inc as IncrementalState;
		let touchedKeys = this._applyLightDiff(state);

		let touchedIds = new Set<number>();
		for (let key of touchedKeys) { touchedIds.add(this._idOfKey(key)); }
		this._reconcileReflectedEmitters(state, touchedIds);

		this._emitResult(lightingCallback, state);
		state.committedLights = new Map(Object.entries(this._lights) as Array<[string, LightColor]>);
	}

	/**
	 * Apply the exact direct-light contribution difference between the
	 * committed configuration and `this._lights`. Returns the set of direct
	 * light API keys that were added, removed or recolored.
	 */
	private _applyLightDiff(state: IncrementalState): Set<string> {
		let touched = new Set<string>();
		let current = this._lights;
		let committed = state.committedLights;

		/* Removed or recolored sources: undo the old contribution first. */
		for (let [key, oldColor] of committed) {
			let newColor = current[key];
			if (newColor === undefined) {
				this._applyDirectLight(key, oldColor, -1, state);
				touched.add(key);
			} else if (!sameColor(oldColor, newColor)) {
				this._applyDirectLight(key, oldColor, -1, state);
				this._applyDirectLight(key, newColor, 1, state);
				touched.add(key);
			}
		}

		/* New sources. */
		for (let key of Object.keys(current)) {
			if (!committed.has(key)) {
				this._applyDirectLight(key, current[key], 1, state);
				touched.add(key);
			}
		}

		return touched;
	}

	/** Add (+1) or remove (-1) one direct light's exact contribution. */
	private _applyDirectLight(key: string, color: LightColor, sign: 1 | -1, state: IncrementalState) {
		let [x, y] = parseKey(key);
		let fov = this._getFov(x, y);
		this._accumulateId(fov, color, state.D, sign);
		this._bumpCover(state.cover, fov, sign);
	}

	/**
	 * Recompute the pass-2 emitter state for every cell whose direct color
	 * or direct-source exclusion status could have changed, and patch the
	 * reflected layer with exact emitter contribution deltas.
	 */
	private _reconcileReflectedEmitters(state: IncrementalState, touchedIds: Set<number>) {
		let candidates = new Set<number>();

		/* Only targets inside a changed direct light's FOV can change D. */
		for (let id of touchedIds) {
			let fov = this._fovCache.get(id);
			if (fov) {
				for (let targetId of fov.ids) { candidates.add(targetId); }
			}
			candidates.add(id); /* self target (factor 1) / exclusion change */
		}

		let directIds = new Set<number>();
		for (let key of Object.keys(this._lights)) { directIds.add(this._idOfKey(key)); }
		let threshold = this._options.emissionThreshold;

		for (let id of candidates) {
			let oldEmission = state.E.get(id);
			let newEmission: LightColor | null = null;

			/* Current direct sources are in `doneCells` and never re-emit. */
			if (!directIds.has(id)) {
				let directColor = state.D[id];
				if (directColor) {
					let x = this._coordX[id];
					let y = this._coordY[id];
					let reflectivity = this._getReflectivity(x + "," + y, x, y);
					if (reflectivity !== 0) {
						let emission: LightColor = [
							Math.round(directColor[0]*reflectivity),
							Math.round(directColor[1]*reflectivity),
							Math.round(directColor[2]*reflectivity)
						];
						let intensity = emission[0] + emission[1] + emission[2];
						if (intensity > threshold) { newEmission = emission; }
					}
				}
			}

			if (sameColor(oldEmission, newEmission)) { continue; }

			if (oldEmission) { /* emitter disappeared or changed color: undo old terms */
				let fov = this._getFov(this._coordX[id], this._coordY[id]);
				this._accumulateId(fov, oldEmission, state.R, -1);
				this._bumpCover(state.cover, fov, -1);
				state.E.delete(id);
			}

			if (newEmission) { /* new emitter or new color: add exact terms */
				let fov = this._getFov(this._coordX[id], this._coordY[id]);
				this._accumulateId(fov, newEmission, state.R, 1);
				this._bumpCover(state.cover, fov, 1);
				state.E.set(id, newEmission);
			}
		}
	}

	/** Invoke the user callback with fresh snapshot arrays for every lit cell. */
	private _emitResult(lightingCallback: LightingCallback, state: IncrementalState) {
		let { D, R, cover } = state;
		let xs = this._coordX;
		let ys = this._coordY;
		for (let id = 0; id < cover.length; id++) {
			if (!cover[id]) { continue; }
			let d = D[id];
			let r = R[id];
			lightingCallback(xs[id], ys[id], [
				(d ? d[0] : 0) + (r ? r[0] : 0),
				(d ? d[1] : 0) + (r ? r[1] : 0),
				(d ? d[2] : 0) + (r ? r[2] : 0)
			]);
		}
	}

	/* ------------------------------------------------------------------ */
	/* FOV form-factor cache + accumulation                                */
	/* ------------------------------------------------------------------ */

	/** Return the cached FOV entry for an emitter cell, computing it on miss. */
	private _getFov(x: number, y: number): FovEntry {
		let id = this._idOf(x, y);
		let fov = this._fovCache.get(id);
		if (!fov) {
			fov = this._buildFov(x, y);
			this._fovCache.set(id, fov);
		}
		return fov;
	}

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
	private _buildFov(x: number, y: number): FovEntry {
		let dedup = new Map<number, number>();
		let range = this._options.range;
		this._fov.compute(x, y, range, (tx: number, ty: number, r: number, vis: number) => {
			let formFactor = vis * (1 - r/range);
			if (formFactor == 0) { return; }
			dedup.set(this._idOf(tx, ty), formFactor);
		});

		let ids: number[] = [];
		let factors: number[] = [];
		for (let [id, factor] of dedup) {
			ids.push(id);
			factors.push(factor);
		}
		return { ids, factors };
	}

	/**
	 * Add (sign = +1) or subtract (sign = -1) the independently rounded
	 * contribution of one emitter over its FOV into an id-indexed grid.
	 */
	private _accumulateId(fov: FovEntry, color: LightColor, grid: IdGrid, sign: 1 | -1) {
		let ids = fov.ids;
		let factors = fov.factors;
		for (let i = 0; i < ids.length; i++) {
			let id = ids[i];
			let cell = grid[id];
			if (!cell) {
				if (sign < 0) { continue; } /* bookkeeping always keeps prior entries */
				cell = [0, 0, 0];
				grid[id] = cell;
			}
			let formFactor = factors[i];
			cell[0] += sign * Math.round(color[0]*formFactor);
			cell[1] += sign * Math.round(color[1]*formFactor);
			cell[2] += sign * Math.round(color[2]*formFactor);
		}
	}

	/** Accumulate into the original string-keyed grid (generic multi-pass). */
	private _accumulateString(fov: FovEntry, color: LightColor, grid: Map<string, LightColor>) {
		let ids = fov.ids;
		let factors = fov.factors;
		for (let i = 0; i < ids.length; i++) {
			let id = ids[i];
			let key = this._coordX[id] + "," + this._coordY[id];
			let cell = grid.get(key);
			if (!cell) {
				cell = [0, 0, 0];
				grid.set(key, cell);
			}
			let formFactor = factors[i];
			cell[0] += Math.round(color[0]*formFactor);
			cell[1] += Math.round(color[1]*formFactor);
			cell[2] += Math.round(color[2]*formFactor);
		}
	}

	/** Maintain the per-target emitter coverage count used for the lit set. */
	private _bumpCover(cover: number[], fov: FovEntry, sign: 1 | -1) {
		for (let id of fov.ids) {
			let count = (cover[id] ?? 0) + sign;
			cover[id] = count > 0 ? count : 0;
		}
	}

	/** Reflectivity lookup with the same persistent cache as the original. */
	private _getReflectivity(key: string, x: number, y: number): number {
		if (key in this._reflectivityCache) {
			return this._reflectivityCache[key];
		}
		let reflectivity = this._reflectivityCallback(x, y);
		this._reflectivityCache[key] = reflectivity;
		return reflectivity;
	}
}
