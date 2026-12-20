// ToolSnap MCP: animacion de marca para redes (params.format: '16x9' por defecto, o '4x5'). Logo y recortes de iconos: archivos originales.
const ROOT = params.root;
const END = 210;
const lin = (h) => [1,3,5].map(i => parseInt(h.slice(i,i+2),16)/255).map(v => v <= 0.04045 ? v/12.92 : Math.pow((v+0.055)/1.055, 2.4));
const rgba = (h) => { const c = lin(h); return [c[0],c[1],c[2],1]; };
const INK='#0b0e14', LIME='#a3e635', HEAD='#f4f4f0', GREY='#c6ccd4';

const V = params.format === '4x5'; // vertical 4:5 (1080x1350): misma pieza, recompuesta
await ba.session.reset({width: V ? 1080 : 1920, height: V ? 1350 : 1080, fps:30, samples:32});
const sc = C.scene;
sc.frame_start = 1; sc.frame_end = END;
sc.render.engine = 'BLENDER_EEVEE';
sc.eevee.taa_render_samples = 32;
sc.view_settings.view_transform = 'Standard';
const w = D.worlds.new('Ink'); w.use_nodes = true; sc.world = w;
w.node_tree.nodes.get('Background').inputs.get('Color').default_value = rgba(INK);

// ---------- utilidades ----------
async function mkMesh(name, pos, quads, uvs) {
  const me = D.meshes.new(name); const ob = D.objects.new(name, me); sc.collection.objects.link(ob);
  const n = quads.length/4; const fs_ = new Int32Array(n).fill(4);
  await bulk.mesh_upload({object:name, positions:new Float32Array(pos), face_vertices:new Int32Array(quads), face_sizes:fs_, uvs:new Float32Array(uvs)});
  return ob;
}
// plano en XZ; x0..x1, z0..z1 locales; uv esquinas
async function plane(name, x0,x1,z0,z1, u0,u1,v0,v1) {
  return mkMesh(name, [x0,0,z0, x1,0,z0, x1,0,z1, x0,0,z1], [0,1,2,3], [u0,v0, u1,v0, u1,v1, u0,v1]);
}
function fcurveOf(ob, path, index) {
  const act = ob.animation_data.action;
  const fcs = act.layers.get(0).strips.get(0).channelbag(act.slots.get(0)).fcurves;
  for (const fc of Array.from(fcs)) if (fc.data_path === path && fc.array_index === index) return fc;
  return null;
}
// keys: [frame, value, interp?, easing?]
function key(ob, path, keys, index) {
  const isProp = path.startsWith('["');
  const pname = isProp ? path.slice(2,-2) : null;
  if (isProp && ob[pname] === undefined) ob[pname] = 0.5;
  for (const k of keys) {
    if (isProp) ob[pname] = k[1];
    else if (index === undefined) ob[path] = [k[1],k[1],k[1]];
    else { const v = Array.from(ob[path]); v[index] = k[1]; ob[path] = v; }
    if (index === undefined) ob.keyframe_insert(path, {frame:k[0]});
    else ob.keyframe_insert(path, {index, frame:k[0]});
  }
  const idxs = (index !== undefined) ? [index] : (isProp ? [0] : [0,1,2]);
  for (const ix of idxs) {
    const fc = fcurveOf(ob, path, ix); if (!fc) continue;
    keys.forEach((k,i) => { const kp = fc.keyframe_points[i]; if (k[2]) kp.interpolation = k[2]; if (k[3]) kp.easing = k[3]; });
    fc.update();
  }
}
function attr(nt, name) { const a = nt.nodes.new('ShaderNodeAttribute'); a.attribute_type='OBJECT'; a.attribute_name=name; return a.outputs.get('Fac'); }
function math(nt, op, a, b, clamp) {
  const n = nt.nodes.new('ShaderNodeMath'); n.operation = op; n.use_clamp = !!clamp;
  [a,b].forEach((v,i) => { if (v === undefined) return; if (typeof v === 'number') n.inputs[i].default_value = v; else nt.links.new(v, n.inputs[i]); });
  return n.outputs[0];
}
// material de emision con alfa: build(nt) devuelve {color, strength, alpha} (sockets o numeros)
function emat(name, build) {
  const m = D.materials.new(name); m.use_nodes = true; m.surface_render_method = 'BLENDED';
  const nt = m.node_tree; Array.from(nt.nodes).forEach(n => nt.nodes.remove(n));
  const out = nt.nodes.new('ShaderNodeOutputMaterial'), em = nt.nodes.new('ShaderNodeEmission'), tr = nt.nodes.new('ShaderNodeBsdfTransparent'), mx = nt.nodes.new('ShaderNodeMixShader');
  const r = build(nt);
  const set = (sock, v) => { if (v === undefined) return; if (Array.isArray(v) || typeof v === 'number') sock.default_value = v; else nt.links.new(v, sock); };
  set(em.inputs.get('Color'), r.color); set(em.inputs.get('Strength'), r.strength === undefined ? 1 : r.strength);
  set(mx.inputs[0], r.alpha === undefined ? 1 : r.alpha);
  nt.links.new(tr.outputs[0], mx.inputs[1]); nt.links.new(em.outputs[0], mx.inputs[2]);
  nt.links.new(mx.outputs[0], out.inputs.get('Surface'));
  return m;
}
function imgTex(nt, file) { const t = nt.nodes.new('ShaderNodeTexImage'); t.image = D.images.load(ROOT + '/tex/' + file, {check_existing:true}); t.extension = 'CLIP'; return t; }
function mixRGB(nt, fac, a, b) {
  const n = nt.nodes.new('ShaderNodeMix'); n.data_type = 'RGBA';
  const set = (s, v) => { if (Array.isArray(v) || typeof v === 'number') s.default_value = v; else nt.links.new(v, s); };
  set(n.inputs.get('Factor'), fac); set(n.inputs.get('A'), a); set(n.inputs.get('B'), b); return n.outputs.get('Result');
}

// ---------- fondo: tinta con el halo verde de la portada, con grano para que no haga bandas ----------
{
  const m = emat('Fondo', (nt) => {
    const tc = nt.nodes.new('ShaderNodeTexCoord');
    const map = nt.nodes.new('ShaderNodeMapping'); map.inputs.get('Location').default_value = [-0.5,0,-3.2]; map.inputs.get('Scale').default_value = [0.085,1,0.16];
    nt.links.new(tc.outputs.get('Object'), map.inputs.get('Vector'));
    const len = nt.nodes.new('ShaderNodeVectorMath'); len.operation = 'LENGTH'; nt.links.new(map.outputs[0], len.inputs[0]);
    const f = math(nt, 'SUBTRACT', 1, len.outputs.get('Value'), true);
    const f2 = math(nt, 'POWER', f, 1.8);
    const col = mixRGB(nt, f2, rgba(INK), rgba('#1b2a14'));
    const wn = nt.nodes.new('ShaderNodeTexWhiteNoise'); wn.noise_dimensions = '3D'; nt.links.new(tc.outputs.get('Object'), wn.inputs.get('Vector'));
    const g = math(nt, 'MULTIPLY', math(nt, 'SUBTRACT', wn.outputs.get('Value'), 0.5), 0.0016);
    const add = nt.nodes.new('ShaderNodeVectorMath'); add.operation = 'ADD'; nt.links.new(col, add.inputs[0]);
    const comb = nt.nodes.new('ShaderNodeCombineXYZ'); ['X','Y','Z'].forEach(k => nt.links.new(g, comb.inputs.get(k))); nt.links.new(comb.outputs[0], add.inputs[1]);
    return {color: add.outputs.get('Vector')};
  });
  m.surface_render_method = 'DITHERED';
  const bg = await plane('Fondo', -40,40,-24,24, 0,1,0,1); bg.location = [0,10,0]; bg.data.materials.append(m);
}

// ---------- logo: el PNG original en tres planos (corchete izq., estrella, corchete der.) ----------
const LW = 3.0; // lado del PNG completo en unidades
function logoMat(name, part) {
  return emat(name, (nt) => {
    const t = imgTex(nt, 'logo.png');
    const sep = nt.nodes.new('ShaderNodeSeparateColor'); nt.links.new(t.outputs.get('Color'), sep.inputs[0]);
    const star = math(nt, 'MULTIPLY', math(nt, 'SUBTRACT', math(nt, 'SUBTRACT', sep.outputs.get('Green'), sep.outputs.get('Blue')), 0.3), 6, true);
    const mask = part === 'star' ? star : math(nt, 'MULTIPLY', math(nt, 'SUBTRACT', sep.outputs.get('Blue'), 0.35), 5, true);
    let alpha = math(nt, 'MULTIPLY', math(nt, 'MULTIPLY', t.outputs.get('Alpha'), mask), attr(nt, 'a'));
    return {color: t.outputs.get('Color'), strength: part === 'star' ? attr(nt, 'glow') : 1, alpha};
  });
}
const h = LW/2;
const brL = await plane('CorcheteIzq', -h/2, h/2, -h, h, 0,0.5,0,1); brL.data.materials.append(logoMat('LogoIzq','br'));
const brR = await plane('CorcheteDer', -h/2, h/2, -h, h, 0.5,1,0,1); brR.data.materials.append(logoMat('LogoDer','br'));
const star = await plane('Estrella', -0.3*LW, 0.3*LW, -0.3*LW, 0.3*LW, 0.2,0.8,0.2,0.8); star.data.materials.append(logoMat('LogoEstrella','star'));
star.location = [0,-0.02,0];

const SNAP = 50;
// corchetes: entran abiertos y girados, se cierran de golpe en SNAP
for (const [ob, s] of [[brL,-1],[brR,1]]) {
  const xf = s*h/2;
  key(ob, 'location', [[1, xf + s*0.95], [16, xf + s*0.62, 'BEZIER'], [SNAP-5, xf + s*0.52, 'BACK', 'EASE_OUT'], [SNAP+5, xf]], 0);
  key(ob, 'rotation_euler', [[1, -s*1.15], [18, -s*0.55], [SNAP-5, -s*0.42, 'CUBIC', 'EASE_IN'], [SNAP, 0]], 2);
  key(ob, '["a"]', [[1,0],[4,0],[14,1]]);
}
key(star, 'scale', [[1,0.001],[SNAP-2,0.001,'BACK','EASE_OUT'],[SNAP+8,1]]);
key(star, 'rotation_euler', [[SNAP-2,-0.9,'CUBIC','EASE_OUT'],[SNAP+12,0]], 1);
key(star, '["a"]', [[1,0],[SNAP-2,0],[SNAP,1]]);
key(star, '["glow"]', [[1,1],[SNAP-1,1],[SNAP+2,9],[SNAP+26,1.5],[112,1.25],[132,2.2],[152,1.25],[172,2.2],[192,1.25],[END,1.6]]);

// ---------- lineas de la portada: cintas con revelado y pulso en el sombreador ----------
const lineMat = emat('Linea', (nt) => {
  const uvn = nt.nodes.new('ShaderNodeUVMap'); const sx = nt.nodes.new('ShaderNodeSeparateXYZ'); nt.links.new(uvn.outputs[0], sx.inputs[0]);
  const u = sx.outputs.get('X');
  const rev = math(nt, 'DIVIDE', math(nt, 'SUBTRACT', attr(nt,'prog'), u), 0.05, true);
  const dist = math(nt, 'ABSOLUTE', math(nt, 'SUBTRACT', u, attr(nt,'pulse')));
  const g0 = math(nt, 'SUBTRACT', 1, math(nt, 'DIVIDE', dist, 0.07), true);
  const g = math(nt, 'MULTIPLY', g0, g0);
  // se apaga hacia el extremo lejano, como en la portada
  const far = math(nt, 'ADD', 0.35, math(nt, 'MULTIPLY', u, 0.65), true);
  const base = math(nt, 'MULTIPLY', math(nt, 'MULTIPLY', rev, far), 0.34);
  const alpha = math(nt, 'ADD', base, math(nt, 'MULTIPLY', g, rev), true);
  return {color: mixRGB(nt, g, rgba(GREY), rgba(LIME)), strength: math(nt, 'ADD', 1, math(nt, 'MULTIPLY', g, 7)), alpha};
});
const bez = (P, t) => { const a=(1-t)**3, b=3*(1-t)**2*t, c=3*(1-t)*t*t, d=t**3; return [a*P[0][0]+b*P[1][0]+c*P[2][0]+d*P[3][0], a*P[0][1]+b*P[1][1]+c*P[2][1]+d*P[3][1]]; };
const EX = -1.52; // donde convergen: borde izquierdo del logo
// [inicio, control1, desplazamiento vertical en la llegada, iconos:[nombre,t]]
const LINES = V ? [
  {P:[[-5.8,3.6],[-4.3,3.3],[-2.8,0.30]], end:0.20, icons:[['image',0.58]]},
  {P:[[-5.8,1.8],[-4.3,1.65],[-2.8,0.15]], end:0.10, icons:[['doc',0.34]]},
  {P:[[-5.8,0.3],[-4.3,0.36],[-2.8,0.02]], end:0.0, icons:[['globe',0.50]]},
  {P:[[-5.8,-2.0],[-4.3,-1.8],[-2.8,-0.13]], end:-0.10, icons:[['chart',0.33]]},
  {P:[[-5.8,-3.5],[-4.3,-3.15],[-2.8,-0.28]], end:-0.20, icons:[['gear',0.61]]},
] : [
  {P:[[-12.5,2.05],[-7.0,1.75],[-4.6,0.14]], end:0.10, icons:[['doc',0.46],['globe',0.68]]},
  {P:[[-8.6,5.6],[-6.2,2.6],[-4.0,0.26]], end:0.20, icons:[['image',0.58]]},
  {P:[[-7.5,5.6],[-5.7,2.5],[-3.5,0.36]], end:0.30, icons:[]},
  {P:[[-12.5,0.55],[-8.0,0.65],[-4.6,0.02]], end:0.0, icons:[]},
  {P:[[-12.5,-3.3],[-7.4,-1.35],[-4.4,-0.12]], end:-0.10, icons:[['chart',0.585]]},
  {P:[[-9.4,-5.6],[-6.2,-2.3],[-3.8,-0.24]], end:-0.20, icons:[['gear',0.66]]},
  {P:[[-6.0,-5.6],[-4.6,-2.5],[-3.3,-0.34]], end:-0.30, icons:[]},
];
const WL = 0.0075, N = 220, GAP = V ? 0.40 : 0.47;
const iconObs = [];
for (let li = 0; li < LINES.length; li++) {
  const L = LINES[li]; const P = [L.P[0], L.P[1], L.P[2], [EX, L.end]];
  const pts = []; for (let i = 0; i <= N; i++) pts.push(bez(P, i/N));
  const cum = [0]; for (let i = 1; i <= N; i++) cum.push(cum[i-1] + Math.hypot(pts[i][0]-pts[i-1][0], pts[i][1]-pts[i-1][1]));
  const tot = cum[N];
  const centers = L.icons.map(([nm,t]) => ({nm, c:bez(P,t), u:0}));
  const pos = [], quads = [], uvs = [];
  let vi = 0;
  for (let i = 0; i < N; i++) {
    const a = pts[i], b = pts[i+1]; const mid = [(a[0]+b[0])/2, (a[1]+b[1])/2];
    if (centers.some(k => Math.hypot(mid[0]-k.c[0], mid[1]-k.c[1]) < GAP)) continue;
    const pa = pts[Math.max(0,i-1)], nb = pts[Math.min(N,i+2)];
    const na = [-(b[1]-pa[1]), b[0]-pa[0]], nn = [-(nb[1]-a[1]), nb[0]-a[0]];
    const la = Math.hypot(na[0],na[1]), ln = Math.hypot(nn[0],nn[1]);
    const A = [na[0]/la*WL, na[1]/la*WL], B = [nn[0]/ln*WL, nn[1]/ln*WL];
    pos.push(a[0]-A[0],0,a[1]-A[1], b[0]-B[0],0,b[1]-B[1], b[0]+B[0],0,b[1]+B[1], a[0]+A[0],0,a[1]+A[1]);
    const ua = cum[i]/tot, ub = cum[i+1]/tot;
    uvs.push(ua,0, ub,0, ub,1, ua,1); quads.push(vi,vi+1,vi+2,vi+3); vi += 4;
  }
  const ob = await mkMesh('Linea' + li, pos, quads, uvs); ob.data.materials.append(lineMat); ob.location = [0,0.4,0];
  const t0 = 1 + li*2;
  key(ob, '["prog"]', [[t0, 0, 'CUBIC', 'EASE_OUT'], [t0 + 30, 1.06]]);
  // pulsos: uno que llega justo en SNAP, y dos mas durante la espera
  const d = 15 + (li*5)%9;
  const idle1 = 96 + ((li*37)%7)*9, idle2 = 158 + ((li*23)%7)*6;
  key(ob, '["pulse"]', [[1,-0.3], [SNAP-d-1,-0.3,'CONSTANT'], [SNAP-d, 0.0, 'QUAD','EASE_IN'], [SNAP, 1.08, 'CONSTANT'],
    [idle1-1,-0.3,'CONSTANT'], [idle1,-0.1,'LINEAR'], [idle1+34,1.08,'CONSTANT'], [idle2-1,-0.3,'CONSTANT'], [idle2,-0.1,'LINEAR'], [idle2+34,1.08,'CONSTANT'], [END,-0.3]]);
  // iconos
  for (const k of centers) {
    let best = 0, bd = 1e9; for (let i = 0; i <= N; i++) { const dd = Math.hypot(pts[i][0]-k.c[0], pts[i][1]-k.c[1]); if (dd < bd) { bd = dd; best = i; } }
    const u = cum[best]/tot;
    const m = emat('Icono_' + k.nm, (nt) => {
      const t = imgTex(nt, k.nm + '.png'); const bw = nt.nodes.new('ShaderNodeRGBToBW'); nt.links.new(t.outputs.get('Color'), bw.inputs[0]);
      const a0 = math(nt, 'DIVIDE', math(nt, 'SUBTRACT', bw.outputs[0], 0.03), 0.28, true);
      return {color: rgba(GREY), strength: attr(nt,'glow'), alpha: math(nt, 'MULTIPLY', a0, attr(nt,'a'))};
    });
    const S = V ? 0.30 : 0.36; const io = await plane('Icono_' + k.nm, -S,S,-S,S, 0,1,0,1); io.data.materials.append(m); io.location = [k.c[0], 0.38, k.c[1]];
    const late = (V ? {globe:80, image:82, chart:84, gear:86, doc:88} : {image:70, chart:72, doc:78})[k.nm];
    const fa = late || Math.round(t0 + 30*(1 - Math.pow(1 - Math.min(1,u/1.06), 1/3))); // cuando pasa la cabeza de la linea (inversa del cubic ease-out)
    key(io, '["a"]', [[1,0],[fa-2,0],[fa+7,0.82]]);
    key(io, 'scale', [[fa-2,0.72,'BACK','EASE_OUT'],[fa+10,1]]);
    // destello cuando lo cruza cada pulso
    const fp = (f0, f1, ease) => Math.round(ease ? f0 + (f1-f0)*Math.sqrt(Math.max(0,u/1.08)) : f0 + (f1-f0)*((u+0.1)/1.18));
    const p0 = fp(SNAP-d, SNAP, true), p1 = fp(idle1, idle1+34, false), p2 = fp(idle2, idle2+34, false);
    key(io, '["glow"]', [[1,1],[p0-2,1],[p0,2.6],[p0+12,1],[p1-2,1],[p1,2.6],[p1+12,1],[p2-2,1],[p2,2.6],[p2+12,1]]);
    iconObs.push(io.name);
  }
}

// ---------- haz de salida ----------
{
  const BL = 9.0;
  const m = emat('Haz', (nt) => {
    const uvn = nt.nodes.new('ShaderNodeUVMap'); const sx = nt.nodes.new('ShaderNodeSeparateXYZ'); nt.links.new(uvn.outputs[0], sx.inputs[0]);
    const u = sx.outputs.get('X');
    const col = mixRGB(nt, math(nt, 'POWER', u, 1.6), rgba(LIME), rgba(HEAD));
    const dist = math(nt, 'ABSOLUTE', math(nt, 'SUBTRACT', u, attr(nt,'pulse')));
    const g0 = math(nt, 'SUBTRACT', 1, math(nt, 'DIVIDE', dist, 0.09), true);
    return {color: col, strength: math(nt, 'ADD', attr(nt,'glow'), math(nt, 'MULTIPLY', math(nt,'MULTIPLY',g0,g0), 6)), alpha: 1};
  });
  const hz = await plane('Haz', 0, BL, -0.011, 0.011, 0,1,0,1); hz.data.materials.append(m); hz.location = [1.58, 0, 0];
  key(hz, 'scale', [[1,0],[SNAP,0,'EXPO','EASE_OUT'],[SNAP+22,1]], 0);
  key(hz, '["glow"]', [[1,6],[SNAP,6],[SNAP+30,1.7]]);
  key(hz, '["pulse"]', [[1,-0.3],[117,-0.3,'CONSTANT'],[118,-0.1,'LINEAR'],[150,1.1,'CONSTANT'],[177,-0.3,'CONSTANT'],[178,-0.1,'LINEAR'],[210,1.1]]);
}

// ---------- texto: Inter, la fuente del sitio ----------
function textMat(name, hex) {
  return emat(name, (nt) => {
    const tc = nt.nodes.new('ShaderNodeTexCoord'); const sx = nt.nodes.new('ShaderNodeSeparateXYZ'); nt.links.new(tc.outputs.get('Object'), sx.inputs[0]);
    const alpha = math(nt, 'DIVIDE', math(nt, 'SUBTRACT', attr(nt,'wipe'), sx.outputs.get('X')), 0.9, true);
    return {color: rgba(hex), strength: 1, alpha};
  });
}
const mW = textMat('TextoClaro', HEAD), mG = textMat('TextoLima', LIME);
function text(name, body, font, size, z, limeFrom, limeTo, f0, f1) {
  const cu = D.curves.new(name, 'FONT'); cu.body = body; cu.font = D.fonts.load(ROOT + '/fonts/' + font); cu.size = size; cu.align_x = 'CENTER'; cu.space_character = 0.97;
  const ob = D.objects.new(name, cu); sc.collection.objects.link(ob); ob.rotation_euler = [Math.PI/2,0,0]; ob.location = [0,0,z];
  cu.materials.append(mW); cu.materials.append(mG);
  for (let i = limeFrom; i < limeTo; i++) cu.body_format[i].material_index = 1;
  C.view_layer.update();
  const half = ob.dimensions[0]/2 + 0.3;
  key(ob, '["wipe"]', [[1,-half-1],[f0,-half,'CUBIC','EASE_OUT'],[f1,half+1]]);
  key(ob, 'location', [[f0, z-0.16, 'CUBIC','EASE_OUT'],[f1, z]], 2);
  return {name, width: ob.dimensions[0], height: ob.dimensions[1]};
}
const tA = text('Titulo', 'ToolSnap MCP', 'Inter_28pt-Bold.ttf', V ? 1.55 : 1.95, V ? 3.6 : 2.42, 4, 8, SNAP+26, SNAP+52);
const tB = V
  ? text('Lema', 'One connection.\nSuperpowers for your agent.', 'Inter_28pt-Medium.ttf', 0.8, -3.55, 0, 15, SNAP+50, SNAP+78)
  : text('Lema', 'One connection. Superpowers for your agent.', 'Inter_28pt-Medium.ttf', 0.68, -3.2, 0, 15, SNAP+50, SNAP+78);

// ---------- camara: cerca del encuentro, y se abre a la portada completa ----------
const cd = D.cameras.new('Cam'); cd.lens = 100; cd.sensor_width = 36; cd.clip_end = 200;
const cam = D.objects.new('Cam', cd); sc.collection.objects.link(cam); sc.camera = cam;
cam.rotation_euler = [Math.PI/2, 0, 0];
if (V) { cd.sensor_fit = 'VERTICAL'; cd.sensor_height = 36; }
const DF = (V ? 12 : 16)/0.36; // 16 unidades de ancho en 16:9; 12 de alto (9,6 de ancho) en 4:5
const K = V ? {x0:-0.6, x1:-0.4, y0:-20, y1:-22} : {x0:-1.55, x1:-1.0, y0:-19.5, y1:-22.5};
key(cam, 'location', [[1,K.x0],[SNAP-4,K.x1,'CUBIC','EASE_IN_OUT'],[SNAP+42,0]], 0);
key(cam, 'location', [[1,K.y0],[SNAP-4,K.y1,'CUBIC','EASE_IN_OUT'],[SNAP+42,-DF],[END,-DF-1.1]], 1);

await ba.session.save({path: ROOT + (V ? '/toolsnap-anim-4x5.blend' : '/toolsnap-anim.blend')});
return {tA, tB, icons: iconObs, objects: D.objects.length};
