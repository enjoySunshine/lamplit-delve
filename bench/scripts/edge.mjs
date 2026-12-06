import * as ROT from "/workspace/lib/index.js";
import { default as ReferenceLighting } from "/workspace/bench/reference/lighting.js";

let failures = 0;
function check(name, cond, extra) { console.log(`[${cond ? "PASS" : "FAIL"}] ${name}${extra ? " " + extra : ""}`); if (!cond) failures++; }
const detail = (a,b)=> { const e = eq(a,b); return e ? "— " + e : ""; };

/* small hand-made map: 8x8 with a wall pillar and door-like gap */
const map = {
	"0,0":1,"1,0":1,"2,0":1,"3,0":1,"4,0":1,"5,0":1,"6,0":1,"7,0":1,
	"0,1":1,"7,1":1,
	"0,2":1,"3,2":1,"4,2":1,"7,2":1,
	"0,3":1,"7,3":1,
	"0,4":1,"3,4":1,"4,4":1,"7,4":1,
	"0,5":1,"7,5":1,
	"0,6":1,"7,6":1,
	"0,7":1,"1,7":1,"2,7":1,"3,7":1,"4,7":1,"5,7":1,"6,7":1,"7,7":1
};
const lp = (x,y)=> map[x+","+y] === 0 || map[x+","+y] === undefined ? false : map[x+","+y] === 0;
/* simpler: pass only known floor keys */
const floor = new Set();
for (let x=0;x<8;x++) for (let y=0;y<8;y++) if (map[x+","+y] !== 1) floor.add(x+","+y);
const pass = (x,y)=> floor.has(x+","+y);
const refl = (x,y)=> floor.has(x+","+y) ? 0.3 : 0;

const opt = new ROT.Lighting(refl, {passes:2, range:6, emissionThreshold:100});
const ref = new ReferenceLighting(refl, {passes:2, range:6, emissionThreshold:100});
opt.setFOV(new ROT.FOV.PreciseShadowcasting(pass));
ref.setFOV(new ROT.FOV.PreciseShadowcasting(pass));
opt.setLight(2,2,[255,230,180]); ref.setLight(2,2,[255,230,180]);
opt.setLight(5,5,"#ffaa33"); ref.setLight(5,5,"#ffaa33");
opt.setLight(6,1,"rgb(10,20,30)"); ref.setLight(6,1,"rgb(10,20,30)");

function snap(L){const m=new Map();L.compute((x,y,c)=>m.set(x+","+y,[c[0],c[1],c[2]]));return m;}
function eq(a,b){ if(a.size!==b.size) return `size ${a.size}!=${b.size}`; for(const[k,v]of a){const w=b.get(k); if(!w||v[0]!==w[0]||v[1]!==w[1]||v[2]!==w[2]) return `at ${k}: ${v} vs ${w}`;} return null; }

const s1 = snap(opt), r1 = snap(ref);
check("hand-made map + string colors initial", eq(s1,r1)===null, eq(s1,r1)||`cells ${s1.size}/${r1.size}`);

/* repeated compute with NO API change must be stable and equal */
const s2 = snap(opt);
check("repeated compute idempotent (vs first)", eq(s1,s2)===null, detail(s1,s2));
const r2 = snap(ref);
check("repeated compute still equals reference", eq(s2,r2)===null, eq(s2,r2)||"");

/* move torch once, then compute twice more without changes */
opt.setLight(2,2,null); opt.setLight(2,3,[255,230,180]);
ref.setLight(2,2,null); ref.setLight(2,3,[255,230,180]);
const m1 = snap(opt), mr = snap(ref);
check("after move matches reference", eq(m1,mr)===null, eq(m1,mr)||"");
const m2 = snap(opt);
check("after move repeated compute stable", eq(m1,m2)===null, detail(m1,m2));
const mr2 = snap(ref);
check("after move repeated still matches", eq(m2,mr2)===null, eq(m2,mr2)||"");

/* passes=1 incremental path + idempotency */
const o1 = new ROT.Lighting(refl,{passes:1,range:6});
const r1b = new ReferenceLighting(refl,{passes:1,range:6});
o1.setFOV(new ROT.FOV.PreciseShadowcasting(pass)); r1b.setFOV(new ROT.FOV.PreciseShadowcasting(pass));
o1.setLight(2,2,[200,100,50]); r1b.setLight(2,2,[200,100,50]);
const p1=snap(o1), q1=snap(r1b);
check("passes=1 initial", eq(p1,q1)===null, eq(p1,q1)||"");
o1.setLight(2,2,null); o1.setLight(3,2,[200,100,50]);
r1b.setLight(2,2,null); r1b.setLight(3,2,[200,100,50]);
const p2=snap(o1), q2=snap(r1b);
check("passes=1 after move", eq(p2,q2)===null, eq(p2,q2)||"");
const p3=snap(o1);
check("passes=1 repeated stable", eq(p2,p3)===null, detail(p2,p3));

/* empty lighting compute -> no callbacks */
const oe = new ROT.Lighting(refl,{passes:2}); oe.setFOV(new ROT.FOV.PreciseShadowcasting(pass));
let n=0; oe.compute(()=>n++);
check("empty lights -> zero callbacks", n===0, `got ${n}`);

/* range=0 edge: setOptions({range:0}) is falsy -> neither impl resets caches;
 * drive BOTH instances through the identical sequence and compare. */
const o0 = new ROT.Lighting(refl,{passes:2,range:10}); o0.setFOV(new ROT.FOV.PreciseShadowcasting(pass));
const r0 = new ReferenceLighting(refl,{passes:2,range:10}); r0.setFOV(new ROT.FOV.PreciseShadowcasting(pass));
o0.setLight(2,2,[100,100,100]); r0.setLight(2,2,[100,100,100]);
snap(o0); snap(r0);
o0.setOptions({range:0}); r0.setOptions({range:0}); // original semantics: no reset
const a0=snap(o0), b0=snap(r0);
check("range 10 -> 0 same-sequence matches reference", eq(a0,b0)===null, detail(a0,b0)||`cells ${a0.size}/${b0.size}`);

console.log(failures===0 ? "\nEDGE TESTS ALL PASSED" : `\n${failures} EDGE FAILURES`);
process.exit(failures?1:0);
