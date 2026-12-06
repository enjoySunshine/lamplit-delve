/*
 * Differential fuzz harness: drives the NEW optimized ROT.Lighting (./lib)
 * and the frozen ORIGINAL implementation (./reference/lighting.js) through
 * identical randomized operation sequences and compares every resulting
 * lit cell (key set + all three channels) after each compute.
 *
 * Run: node bench/scripts/fuzz.mjs
 */
import * as ROT from "../../lib/index.js";
import { default as ReferenceLighting } from "../reference/lighting.js";

/* Tiny deterministic PRNG for operation generation (does not touch ROT.RNG). */
function mulberry32(seed) {
	return function () {
		seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const ri = (rnd, n) => Math.floor(rnd() * n);
const pick = (rnd, arr) => arr[ri(rnd, arr.length)];

function snapshot(lighting) {
	const m = new Map();
	lighting.compute((x, y, c) => { m.set(x + "," + y, [c[0] | 0, c[1] | 0, c[2] | 0]); });
	return m;
}

function compare(a, b) {
	if (a.size !== b.size) {
		let onlyA = [], onlyB = [];
		for (const k of a.keys()) if (!b.has(k)) onlyA.push(k);
		for (const k of b.keys()) if (!a.has(k)) onlyB.push(k);
		return `key set size ${a.size} vs ${b.size}; onlyNew=${onlyA.slice(0, 8)} onlyRef=${onlyB.slice(0, 8)}`;
	}
	for (const [k, v] of a) {
		const w = b.get(k);
		if (!w) return `missing key ${k}`;
		if (v[0] !== w[0] || v[1] !== w[1] || v[2] !== w[2]) {
			return `color mismatch at ${k}: new=[${v}] ref=[${w}]`;
		}
	}
	return null;
}

function buildMap(W, H, seed, dug) {
	ROT.RNG.setSeed(seed);
	const mapData = {};
	new ROT.Map.Digger(W, H, { dugPercentage: dug }).create((x, y, v) => { mapData[x + "," + y] = v; });
	const empties = [];
	for (let x = 0; x < W; x++) for (let y = 0; y < H; y++) if (mapData[x + "," + y] === 0) empties.push([x, y]);
	return { mapData, empties };
}

function makeCallbacks(mapData, overrides) {
	const key = (x, y) => x + "," + y;
	const lightPasses = (x, y) => {
		const o = overrides.get(key(x, y));
		if (o) return o.passes;
		return mapData[key(x, y)] === 0;
	};
	const reflectivity = (x, y) => {
		const o = overrides.get(key(x, y));
		if (o) return o.rho;
		return mapData[key(x, y)] === 0 ? 0.3 : 0;
	};
	return { lightPasses, reflectivity };
}

function makeFov(kind, cb) {
	if (kind === "precise") return new ROT.FOV.PreciseShadowcasting(cb);
	if (kind === "recursive") return new ROT.FOV.RecursiveShadowcasting(cb);
	return new ROT.FOV.DiscreteShadowcasting(cb);
}

const COLOR_STRINGS = ["#ffe6b4", "#ff0000", "rgb(10,20,30)", "goldenrod", "#00ff00", [255, 255, 255]];

function randomColor(rnd) {
	const r = rnd();
	if (r < 0.15) return pick(rnd, COLOR_STRINGS);
	if (r < 0.25) return null; // caller handles removal separately
	return [ri(rnd, 256), ri(rnd, 256), ri(rnd, 256)];
}

let totalChecks = 0;
let failures = 0;

function runTrial(trialId, W, H, seed, opsCount) {
	const rnd = mulberry32(0x9e3779b9 ^ (trialId * 2654435761));
	const { mapData, empties } = buildMap(W, H, seed, 0.5);
	const overrides = new Map();
	const { lightPasses, reflectivity } = makeCallbacks(mapData, overrides);

	let fovKind = "precise";
	const fovNew = makeFov(fovKind, lightPasses);
	const fovRef = makeFov(fovKind, lightPasses);
	const newL = new ROT.Lighting(reflectivity, { passes: 2, emissionThreshold: 100, range: 12 });
	const refL = new ReferenceLighting(reflectivity, { passes: 2, emissionThreshold: 100, range: 12 });
	newL.setFOV(fovNew);
	refL.setFOV(fovRef);

	const trace = [];
	const lightKeys = []; // current keys in the shared operation model

	function randomCell() {
		if (rnd() < 0.85 && empties.length) return pick(rnd, empties);
		return [ri(rnd, W), ri(rnd, H)];
	}

	function applyOp(op) {
		trace.push(op);
		switch (op.t) {
			case "set": {
				newL.setLight(op.x, op.y, op.color);
				refL.setLight(op.x, op.y, op.color);
				const k = op.x + "," + op.y;
				if (!lightKeys.includes(k)) lightKeys.push(k);
				break;
			}
			case "remove": {
				newL.setLight(op.x, op.y, null);
				refL.setLight(op.x, op.y, null);
				const k = op.x + "," + op.y;
				const i = lightKeys.indexOf(k);
				if (i >= 0) lightKeys.splice(i, 1);
				break;
			}
			case "clear":
				newL.clearLights(); refL.clearLights(); lightKeys.length = 0;
				break;
			case "options":
				newL.setOptions(op.opts); refL.setOptions(op.opts);
				break;
			case "fov":
				fovKind = op.kind;
				newL.setFOV(makeFov(op.kind, lightPasses));
				refL.setFOV(makeFov(op.kind, lightPasses));
				break;
			case "terrain": {
				overrides.set(op.k, { passes: op.passes, rho: op.rho });
				newL.reset(); refL.reset();
				break;
			}
			case "reset":
				newL.reset(); refL.reset();
				break;
		}
	}

	function check(label) {
		const a = snapshot(newL);
		const b = snapshot(refL);
		totalChecks++;
		const err = compare(a, b);
		if (err) {
			failures++;
			console.error(`\n[FAIL] trial ${trialId} (${W}x${H}, seed ${seed}) check "${label}"`);
			console.error("  ", err);
			console.error("  trace:", JSON.stringify(trace, null, 1));
			process.exit(1);
		}
	}

	/* initial lights */
	const n0 = 3 + ri(rnd, 12);
	for (let i = 0; i < n0; i++) {
		const [x, y] = randomCell();
		const color = [ri(rnd, 256), ri(rnd, 256), ri(rnd, 256)];
		applyOp({ t: "set", x, y, color });
	}
	check("initial");

	for (let i = 0; i < opsCount; i++) {
		const r = rnd();
		if (r < 0.45 || lightKeys.length === 0) {
			const [x, y] = randomCell();
			const color = randomColor(rnd);
			if (color === null) {
				applyOp({ t: "set", x, y, color: [ri(rnd, 256), ri(rnd, 256), ri(rnd, 256)] });
			} else {
				applyOp({ t: "set", x, y, color });
			}
		} else if (r < 0.62 && lightKeys.length) {
			const k = pick(rnd, lightKeys);
			const [x, y] = k.split(",").map(Number);
			applyOp({ t: "remove", x, y });
		} else if (r < 0.70) {
			applyOp({ t: "clear" });
		} else if (r < 0.85) {
			const opts = {};
			if (rnd() < 0.6) opts.passes = pick(rnd, [1, 2, 2, 2, 3, 4]);
			if (rnd() < 0.6) opts.emissionThreshold = pick(rnd, [0, 1, 50, 100, 100, 255, 500, 1000]);
			if (rnd() < 0.5) opts.range = pick(rnd, [3, 8, 10, 12, 16, 20]);
			applyOp({ t: "options", opts });
		} else if (r < 0.92) {
			applyOp({ t: "fov", kind: pick(rnd, ["precise", "recursive", "discrete"]) });
		} else if (r < 0.97) {
			/* toggle a random map cell between wall-like and floor-like */
			const [x, y] = randomCell();
			const open = rnd() < 0.5;
			applyOp({ t: "terrain", k: x + "," + y, passes: open, rho: open ? 0.3 : 0 });
		} else {
			applyOp({ t: "reset" });
		}

		/* sometimes batch a second op before computing */
		if (rnd() < 0.25) {
			const [x, y] = randomCell();
			applyOp({ t: "set", x, y, color: [ri(rnd, 256), ri(rnd, 256), ri(rnd, 256)] });
		}
		check(`op#${i + 1}`);
	}
}

/* many small maps, many sequences */
const SMALL_TRIALS = Number(process.env.FUZZ_SMALL_TRIALS ?? 40);
const SMALL_OPS = Number(process.env.FUZZ_SMALL_OPS ?? 36);
const BIG_TRIALS = Number(process.env.FUZZ_BIG_TRIALS ?? 4);
for (let t = 0; t < SMALL_TRIALS; t++) {
	runTrial(t, 24 + (t % 5) * 6, 18 + (t % 4) * 5, 1000 + t * 7, SMALL_OPS);
	if ((t + 1) % 10 === 0) console.log(`trials ${t + 1}/${SMALL_TRIALS} ok, checks=${totalChecks}`);
}
/* a few big-map trials */
for (let t = 0; t < BIG_TRIALS; t++) {
	runTrial(100 + t, 120, 80, 7 + t, 24);
	console.log(`big trial ${t + 1}/${BIG_TRIALS} ok, checks=${totalChecks}`);
}

console.log(`\nALL FUZZ CHECKS PASSED: ${totalChecks} computes compared, 0 failures`);
