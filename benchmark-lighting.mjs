#!/usr/bin/env node
/**
 * 光照增量优化 —— 固定场景基准脚本（仓库根目录直接运行）：
 *
 *   node benchmark-lighting.mjs
 *
 * 场景（与需求描述逐字对应）：
 *   - 库里的 RNG，种子 7；ROT.Map.Digger 生成 120 x 80 地牢，dugPercentage = 0.5
 *   - 视野：ROT.FOV.PreciseShadowcasting（精确阴影投射，默认 8 拓扑）
 *   - 反射率回调：空地(map 值 0) = 0.3，墙 = 0
 *   - Lighting 参数：range = 12, passes = 2, emissionThreshold = 100
 *   - 同一 RNG 流在空地里不重复地撒 40 个光源；第一个是玩家火把
 *     (255,230,180)，其余 39 个是暖色油灯
 *   - 玩家走 60 步：每步把火把从旧格删除、放到相邻的一格空地，然后整图重算
 *
 * 每一步的流程（与游戏实际用法一致：算完即交回调、快照当步用完即弃）：
 *   1) 两套实例执行完全相同的火把移动调用；
 *   2) 只对优化后的 ./lib 实现的 compute（含回调收集）计时；
 *   3) 用 bench/reference 里冻结的“改动前原始实现”对同一状态从头算一遍，
 *      逐格比较三个颜色值与被照亮格子集合（对照计算不计入优化耗时）；
 *   4) 立即打印这一步的耗时与 OK/FAIL。
 * 最后给出 60 步总耗时、单步分布、原始实现同序列对照总耗时与加速比；
 * 并运行油灯增删 / 清空 / 改阈值 / 改反射率 / 改范围 / 换视野 / 开门地形
 * 变化(reset) 等额外操作的一致性检查。
 *
 * 退出码：主场景与额外检查全部逐格等价且 60 步总耗时 < 500ms 时为 0，否则为 1。
 */
import os from "node:os";
import * as ROT from "./lib/index.js";
import { default as ReferenceLighting } from "./bench/reference/lighting.js";

/* ----------------------------- 固定场景参数 ----------------------------- */
const W = 120;
const H = 80;
const SEED = 7;
const DUG_PERCENTAGE = 0.5;
const LIGHT_COUNT = 40;
const STEPS = 60;
const RANGE = 12;
const PASSES = 2;
const EMISSION_THRESHOLD = 100;
const FLOOR_REFLECTIVITY = 0.3;
const TORCH_COLOR = [255, 230, 180];
const TARGET_TOTAL_MS = 500;
const D4 = [[0, -1], [1, 0], [0, 1], [-1, 0]];

/* ------------------------------- 工具函数 ------------------------------- */
function keyOf(x, y) { return x + "," + y; }

/** 跑一次 compute 并收集完整结果：key -> 回调给出的颜色数组（本次 compute 专用快照）。 */
function collect(lighting) {
	const out = new Map();
	lighting.compute((x, y, color) => {
		out.set(keyOf(x, y), color);
	});
	return out;
}

/** 逐格比较两份结果：键集合必须完全相同，三个通道必须逐个严格相等。 */
function diffSnapshots(a, b) {
	if (a.size !== b.size) {
		const onlyA = [];
		const onlyB = [];
		for (const k of a.keys()) { if (!b.has(k)) onlyA.push(k); }
		for (const k of b.keys()) { if (!a.has(k)) onlyB.push(k); }
		return `照亮格数不同 优化=${a.size} 原始=${b.size}; 多出=${onlyA.slice(0, 6).join("|")} 缺失=${onlyB.slice(0, 6).join("|")}`;
	}
	for (const [k, v] of a) {
		const w = b.get(k);
		if (!w) { return `格子 ${k} 在原始结果中不存在`; }
		if (v[0] !== w[0] || v[1] !== w[1] || v[2] !== w[2]) {
			return `格子 ${k} 颜色不一致 优化=[${v}] 原始=[${w}]`;
		}
	}
	return null;
}

/* --------------------------- 构建固定场景 --------------------------- */
ROT.RNG.setSeed(SEED);

const mapData = {};
const digger = new ROT.Map.Digger(W, H, { dugPercentage: DUG_PERCENTAGE });
digger.create((x, y, value) => { mapData[keyOf(x, y)] = value; });

const empties = [];
for (let x = 0; x < W; x++) {
	for (let y = 0; y < H; y++) {
		if (mapData[keyOf(x, y)] === 0) { empties.push([x, y]); }
	}
}

function sceneLightPasses(x, y) { return mapData[keyOf(x, y)] === 0; }
function sceneReflectivity(x, y) { return mapData[keyOf(x, y)] === 0 ? FLOOR_REFLECTIVITY : 0; }

/* 用库里的随机数在空地里不重复地撒 40 个光源（消费同一条种子 RNG 流）。 */
const usedCells = new Set();
const lamps = [];
while (lamps.length < LIGHT_COUNT) {
	const idx = ROT.RNG.getUniformInt(0, empties.length - 1);
	const [x, y] = empties[idx];
	const k = keyOf(x, y);
	if (usedCells.has(k)) { continue; }
	usedCells.add(k);
	lamps.push([x, y]);
}
const torchStart = lamps[0];

/* 其余 39 个油灯的暖色颜色（同样由种子 RNG 决定，保证可复现）。 */
const lampColors = [];
for (let i = 1; i < lamps.length; i++) {
	lampColors.push([
		220 + ROT.RNG.getUniformInt(0, 35),
		150 + ROT.RNG.getUniformInt(0, 60),
		60 + ROT.RNG.getUniformInt(0, 50)
	]);
}

/* 60 步确定性随机游走：每步在 4 邻接空地中用 RNG 选一格。 */
const path = [torchStart];
let walker = torchStart;
for (let step = 0; step < STEPS; step++) {
	const candidates = [];
	for (const [dx, dy] of D4) {
		const nx = walker[0] + dx;
		const ny = walker[1] + dy;
		if (mapData[keyOf(nx, ny)] === 0) { candidates.push([nx, ny]); }
	}
	const next = candidates.length
		? candidates[ROT.RNG.getUniformInt(0, candidates.length - 1)]
		: walker; /* 极端死路时停留（本场景不会发生） */
	path.push(next);
	walker = next;
}
const distinctPathCells = new Set(path.map(([x, y]) => keyOf(x, y))).size;

console.log("========================================================================");
console.log(" rot-js Lighting 增量优化 · 60 步火把移动基准 + 逐帧等价校验");
console.log("========================================================================");
console.log(` 运行环境: Node ${process.version} | ${os.cpus()[0].model.trim()} | ${os.cpus().length} 逻辑核`);
console.log(` 场景参数: Digger ${W}x${H}, RNG 种子 ${SEED}, dugPercentage=${DUG_PERCENTAGE}`);
console.log(`           FOV=PreciseShadowcasting | 空地反射率=${FLOOR_REFLECTIVITY} 墙=0`);
console.log(`           range=${RANGE} passes=${PASSES} emissionThreshold=${EMISSION_THRESHOLD}`);
console.log(`           光源 ${LIGHT_COUNT} 个 = 1 火把 ${JSON.stringify(TORCH_COLOR)} + ${LIGHT_COUNT - 1} 油灯`);
console.log(`           行走 ${STEPS} 步, 目标: 60 步总耗时 < ${TARGET_TOTAL_MS} ms 且结果与原始实现逐格相等`);
console.log("------------------------------------------------------------------------");
console.log(` 地图空地格: ${empties.length}；火把起点: (${torchStart[0]},${torchStart[1]})；` +
	`${STEPS} 步路径共途经 ${distinctPathCells} 个不同空地格，终点 (${path[STEPS][0]},${path[STEPS][1]})`);
console.log("------------------------------------------------------------------------");

function seedAllLights(lighting) {
	lighting.setLight(torchStart[0], torchStart[1], TORCH_COLOR);
	for (let i = 1; i < lamps.length; i++) {
		lighting.setLight(lamps[i][0], lamps[i][1], lampColors[i - 1]);
	}
}

/* --------------------- 两套实现：优化版 vs 冻结原版 --------------------- */
const fovOptimized = new ROT.FOV.PreciseShadowcasting(sceneLightPasses);
const fovReference = new ROT.FOV.PreciseShadowcasting(sceneLightPasses);

const optimized = new ROT.Lighting(sceneReflectivity, {
	passes: PASSES,
	emissionThreshold: EMISSION_THRESHOLD,
	range: RANGE
});
const reference = new ReferenceLighting(sceneReflectivity, {
	passes: PASSES,
	emissionThreshold: EMISSION_THRESHOLD,
	range: RANGE
});
optimized.setFOV(fovOptimized);
reference.setFOV(fovReference);
seedAllLights(optimized);
seedAllLights(reference);

/* 初始帧：进入场景的第一次整图计算（冷启动，含全部 FOV 预计算），不计入 60 步。 */
let t0 = performance.now();
const initialOptimized = collect(optimized);
let t1 = performance.now();
const initialReference = collect(reference);
let t2 = performance.now();
const initialError = diffSnapshots(initialOptimized, initialReference);
const initialOk = initialError === null;
console.log(`[初始帧] 优化实现冷启动 compute ${(t1 - t0).toFixed(2)} ms（缓存 ${optimized._fovCache.size} 个 FOV）；` +
	`原始实现 ${(t2 - t1).toFixed(2)} ms；逐格一致: ${initialOk ? "OK" : "FAIL"}` +
	(initialError ? `\n         ${initialError}` : `（${initialOptimized.size} 个被照亮格）`));
if (!initialOk) {
	console.error("初始帧即不一致，终止。");
	process.exit(1);
}
console.log("------------------------------------------------------------------------");
console.log(" 步序 | 优化 compute 耗时(ms) | 照亮格数 | 与从头算结果");
console.log("------+-----------------------+----------+----------------");

/* ------------------------------ 60 步主循环 ------------------------------ */
const stepTimes = [];
let optimizedTotal = 0;
let referenceTotal = 0;
let allStepsMatch = true;

for (let step = 0; step < STEPS; step++) {
	const oldPos = path[step];
	const newPos = path[step + 1];

	/* 火把从旧位置拿掉、放到相邻空地（两套实例执行完全相同的调用）。 */
	optimized.setLight(oldPos[0], oldPos[1], null);
	optimized.setLight(newPos[0], newPos[1], TORCH_COLOR);
	reference.setLight(oldPos[0], oldPos[1], null);
	reference.setLight(newPos[0], newPos[1], TORCH_COLOR);

	const ta = performance.now();
	const optSnap = collect(optimized);
	const tb = performance.now();
	const refSnap = collect(reference);
	const tc = performance.now();

	const optMs = tb - ta;
	const refMs = tc - tb;
	optimizedTotal += optMs;
	referenceTotal += refMs;
	stepTimes.push(optMs);

	const error = diffSnapshots(optSnap, refSnap);
	const ok = error === null;
	if (!ok) { allStepsMatch = false; }

	const idx = String(step + 1).padStart(3, " ");
	const ms = optMs.toFixed(2).padStart(7, " ");
	const cells = String(optSnap.size).padStart(5, " ");
	console.log(`  ${idx} | ${ms}        | ${cells}   | ${ok ? "OK" : "FAIL " + error}`);
}

stepTimes.sort((a, b) => a - b);
const minMs = stepTimes[0];
const maxMs = stepTimes[stepTimes.length - 1];
const avgMs = optimizedTotal / STEPS;
const timePass = optimizedTotal < TARGET_TOTAL_MS;

console.log("------------------------------------------------------------------------");
console.log(` 60 步总耗时（优化实现，逐步计时求和）: ${optimizedTotal.toFixed(2)} ms   ` +
	`目标 < ${TARGET_TOTAL_MS} ms ............ ${timePass ? "PASS ✅" : "FAIL ❌"}`);
console.log(` 单步耗时 min/avg/max: ${minMs.toFixed(2)} / ${avgMs.toFixed(2)} / ${maxMs.toFixed(2)} ms`);
console.log(` 原始实现同序列 60 步总耗时（冻结对照，不含优化计时）: ${referenceTotal.toFixed(2)} ms；` +
	`加速比约 ${(referenceTotal / optimizedTotal).toFixed(1)}x`);
console.log(` 初始帧 + 60 步共 ${STEPS + 1} 帧，每帧每个被照亮格的三个颜色值、以及照亮格集合: ` +
	`${allStepsMatch ? "全部与原始从头算结果逐个相等 ✅" : "存在不一致 ❌"}`);

/* --------------------- 额外操作一致性（需求中的其它场景） --------------------- */
console.log("------------------------------------------------------------------------");
console.log("[额外操作一致性检查] 独立 48x32 地牢，所有操作同样双实例对照：");

let extraOk = true;
function extraCheck(label, optLighting, refLighting) {
	const a = collect(optLighting);
	const b = collect(refLighting);
	const err = diffSnapshots(a, b);
	const ok = err === null;
	if (!ok) { extraOk = false; }
	console.log(`  [${ok ? "PASS" : "FAIL"}] ${label}（${a.size} 格${err ? "；" + err : ""}）`);
	return ok;
}

const EW = 48, EH = 32;
ROT.RNG.setSeed(4242);
const extraMap = {};
new ROT.Map.Digger(EW, EH, { dugPercentage: 0.5 }).create((x, y, v) => { extraMap[keyOf(x, y)] = v; });
const extraEmpty = [];
for (let x = 0; x < EW; x++) for (let y = 0; y < EH; y++) {
	if (extraMap[keyOf(x, y)] === 0) { extraEmpty.push([x, y]); }
}
const terrainOverrides = new Map();
const rhoState = { base: FLOOR_REFLECTIVITY };
function extraLightPasses(x, y) {
	const o = terrainOverrides.get(keyOf(x, y));
	return o ? o.passes : extraMap[keyOf(x, y)] === 0;
}
function extraReflectivity(x, y) {
	const o = terrainOverrides.get(keyOf(x, y));
	if (o) { return o.rho; }
	return extraMap[keyOf(x, y)] === 0 ? rhoState.base : 0;
}
const eFovO = new ROT.FOV.PreciseShadowcasting(extraLightPasses);
const eFovR = new ROT.FOV.PreciseShadowcasting(extraLightPasses);
const eOpt = new ROT.Lighting(extraReflectivity, { passes: 2, emissionThreshold: EMISSION_THRESHOLD, range: RANGE });
const eRef = new ReferenceLighting(extraReflectivity, { passes: 2, emissionThreshold: EMISSION_THRESHOLD, range: RANGE });
eOpt.setFOV(eFovO);
eRef.setFOV(eFovR);

/* 6 盏固定位置油灯 + 1 把火把（门口使用）。 */
const eLampPositions = [
	extraEmpty[0],
	extraEmpty[Math.floor(extraEmpty.length * 0.15)],
	extraEmpty[Math.floor(extraEmpty.length * 0.35)],
	extraEmpty[Math.floor(extraEmpty.length * 0.55)],
	extraEmpty[Math.floor(extraEmpty.length * 0.75)],
	extraEmpty[extraEmpty.length - 1]
];
const eLampColors = [[255, 190, 90], [240, 170, 80], [255, 210, 120], [230, 160, 70], [250, 200, 110], [220, 150, 60]];
eLampPositions.forEach(([x, y], i) => {
	eOpt.setLight(x, y, eLampColors[i]);
	eRef.setLight(x, y, eLampColors[i]);
});
extraCheck("初始 6 盏油灯，双实现一致", eOpt, eRef);

/* 油灯偶尔被怪物打灭。 */
const [deadX, deadY] = eLampPositions[2];
eOpt.setLight(deadX, deadY, null);
eRef.setLight(deadX, deadY, null);
extraCheck("油灯被打灭（setLight(x,y,null) 移除）后一致", eOpt, eRef);

/* 新的油灯被点起来。 */
const [newLampX, newLampY] = extraEmpty[Math.floor(extraEmpty.length * 0.9)];
eOpt.setLight(newLampX, newLampY, [255, 200, 100]);
eRef.setLight(newLampX, newLampY, [255, 200, 100]);
extraCheck("新油灯被点起（setLight 新增）后一致", eOpt, eRef);

/* 清空全部光源。 */
eOpt.clearLights();
eRef.clearLights();
const clearedOpt = collect(eOpt);
const clearedRef = collect(eRef);
const clearedOk = clearedOpt.size === 0 && clearedRef.size === 0;
extraOk = extraOk && clearedOk;
console.log(`  [${clearedOk ? "PASS" : "FAIL"}] clearLights() 清空光源后两边回调均为 0 格`);

/* 重新布置，准备调参 / 换视野 / 开门检查。 */
eLampPositions.forEach(([x, y], i) => {
	eOpt.setLight(x, y, eLampColors[i]);
	eRef.setLight(x, y, eLampColors[i]);
});
eOpt.setLight(newLampX, newLampY, [255, 200, 100]);
eRef.setLight(newLampX, newLampY, [255, 200, 100]);

/* 美术调 emissionThreshold（门槛会被改动）。 */
for (const threshold of [0, 50, 500, 100]) {
	eOpt.setOptions({ emissionThreshold: threshold });
	eRef.setOptions({ emissionThreshold: threshold });
	extraCheck(`emissionThreshold 改为 ${threshold} 后一致`, eOpt, eRef);
}

/* 美术改反射率（回调读数变化，配合 reset 清反射率缓存）。 */
rhoState.base = 0.55;
eOpt.reset();
eRef.reset();
extraCheck("空地反射率 0.3 -> 0.55 并 reset 后一致", eOpt, eRef);
rhoState.base = 0.12;
eOpt.reset();
eRef.reset();
extraCheck("空地反射率 0.55 -> 0.12 并 reset 后一致", eOpt, eRef);
rhoState.base = FLOOR_REFLECTIVITY;
eOpt.reset();
eRef.reset();

/* 美术改光照范围（setOptions 内会按原逻辑 reset 清 FOV 缓存）。 */
eOpt.setOptions({ range: 8 });
eRef.setOptions({ range: 8 });
extraCheck("range 12 -> 8 后一致", eOpt, eRef);
eOpt.setOptions({ range: 12 });
eRef.setOptions({ range: 12 });
extraCheck("range 8 -> 12 后一致", eOpt, eRef);

/* 换视野算法。 */
for (const [kind, Ctor] of [
	["RecursiveShadowcasting", ROT.FOV.RecursiveShadowcasting],
	["DiscreteShadowcasting", ROT.FOV.DiscreteShadowcasting],
	["PreciseShadowcasting", ROT.FOV.PreciseShadowcasting]
]) {
	eOpt.setFOV(new Ctor(extraLightPasses));
	eRef.setFOV(new Ctor(extraLightPasses));
	extraCheck(`换视野算法为 ${kind} 后一致`, eOpt, eRef);
}

/* 开门 / 关门：地形透光变化 -> 通知 reset；当步允许慢，之后必须恢复快速且不用旧结果。 */
const door = extraEmpty[Math.floor(extraEmpty.length * 0.5)];
const [doorX, doorY] = door;
eOpt.setFOV(new ROT.FOV.PreciseShadowcasting(extraLightPasses));
eRef.setFOV(new ROT.FOV.PreciseShadowcasting(extraLightPasses));
eOpt.setLight(doorX, doorY, TORCH_COLOR);
eRef.setLight(doorX, doorY, TORCH_COLOR);
extraCheck("火把放到门口、门开着（默认空地）一致", eOpt, eRef);

/* 关门：该格变为不透光墙，反射率 0，并照旧通知地形变化。 */
terrainOverrides.set(keyOf(doorX, doorY), { passes: false, rho: 0 });
eOpt.reset();
eRef.reset();
let d0 = performance.now();
const doorClosedOpt = collect(eOpt);
let d1 = performance.now();
const doorClosedRef = collect(eRef);
const doorClosedErr = diffSnapshots(doorClosedOpt, doorClosedRef);
const doorClosedOk = doorClosedErr === null;
extraOk = extraOk && doorClosedOk;
console.log(`  [${doorClosedOk ? "PASS" : "FAIL"}] 关门（地形变墙 + reset）当步一致；优化实现该步 ` +
	`${(d1 - d0).toFixed(2)} ms（全量重建 + FOV 重算，慢一步可接受）${doorClosedErr ? "；" + doorClosedErr : ""}`);

/* 开门：恢复透光空地。 */
terrainOverrides.set(keyOf(doorX, doorY), { passes: true, rho: FLOOR_REFLECTIVITY });
eOpt.reset();
eRef.reset();
d0 = performance.now();
const doorOpenOpt = collect(eOpt);
d1 = performance.now();
const doorOpenRef = collect(eRef);
const doorOpenErr = diffSnapshots(doorOpenOpt, doorOpenRef);
const doorOpenOk = doorOpenErr === null;
extraOk = extraOk && doorOpenOk;
console.log(`  [${doorOpenOk ? "PASS" : "FAIL"}] 开门（地形恢复透光 + reset）当步一致；优化实现该步 ` +
	`${(d1 - d0).toFixed(2)} ms（不得使用关门前的旧结果）${doorOpenErr ? "；" + doorOpenErr : ""}`);

/* 开门后连续 5 步移动火把：必须回到增量快路径且逐步一致。 */
const doorWalkTimes = [];
let doorWalkOk = true;
let dw = door;
for (let i = 0; i < 5; i++) {
	const cands = [];
	for (const [dx, dy] of D4) {
		const nx = dw[0] + dx, ny = dw[1] + dy;
		if (extraMap[keyOf(nx, ny)] === 0 || (nx === doorX && ny === doorY)) { cands.push([nx, ny]); }
	}
	const nxt = cands[i % cands.length];
	eOpt.setLight(dw[0], dw[1], null);
	eOpt.setLight(nxt[0], nxt[1], TORCH_COLOR);
	eRef.setLight(dw[0], dw[1], null);
	eRef.setLight(nxt[0], nxt[1], TORCH_COLOR);

	const a = performance.now();
	const so = collect(eOpt);
	const b = performance.now();
	const sr = collect(eRef);
	const err = diffSnapshots(so, sr);
	doorWalkTimes.push(b - a);
	if (err) { doorWalkOk = false; extraOk = false; }
	console.log(`  [${err ? "FAIL" : "PASS"}] 开门后第 ${i + 1} 步移动到 (${nxt[0]},${nxt[1]})：` +
		`${(b - a).toFixed(2)} ms，逐格一致${err ? "；" + err : ""}`);
	dw = nxt;
}
const doorWalkAvg = doorWalkTimes.reduce((s, v) => s + v, 0) / doorWalkTimes.length;
console.log(`  -> 开门后 5 步平均 ${doorWalkAvg.toFixed(2)} ms/步，快路径恢复: ${doorWalkAvg < 10 ? "PASS ✅" : "CHECK"}；` +
	`5 步全部一致: ${doorWalkOk ? "YES ✅" : "NO ❌"}`);

/* ------------------------------- 总结论 ------------------------------- */
console.log("========================================================================");
const correctnessAll = initialOk && allStepsMatch && extraOk;
console.log(` 总结: 主场景 60 步优化总耗时 ${optimizedTotal.toFixed(2)} ms（目标 < ${TARGET_TOTAL_MS} ms: ${timePass ? "达标" : "未达标"}）；`);
console.log(`       对照原始实现 ${referenceTotal.toFixed(2)} ms，加速 ${(referenceTotal / optimizedTotal).toFixed(1)}x；`);
console.log(`       主场景 ${STEPS + 1} 帧 + 额外操作检查全部逐格等价: ${correctnessAll ? "是 ✅" : "否 ❌"}`);
console.log("========================================================================");

process.exit(correctnessAll && timePass ? 0 : 1);
