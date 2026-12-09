// The drum sequencer in VR: the pattern on a curved wall of pads, a control panel below it, and ten
// drum pads at waist height to play live with drumsticks. It reads and changes the same pattern as
// the flat page (the Seq object from index.html), so both views always agree.
import * as THREE from 'three';

const FONT = 'proxima-nova, "Proxima Nova", "Helvetica Neue", Arial, sans-serif';   // ELB brand type
const CARD = new THREE.Color('#08182a');
const WHITE = new THREE.Color(1, 1, 1);
const LEVEL_H = [0, 0.34, 0.67, 1];       // soft / medium / accent fill a third, two thirds, all
const LEVEL_MIX = [0, 0.75, 0.9, 1];

// Wall layout, in metres. The pads sit on a curve around you, a step beyond arm's reach.
const R = 1.5, LABEL_W = 0.27, PADS_W = 1.78, MARGIN = 0.06, BEAT_GAP = 0.018;
const ROWS = 10, ROW_H = 0.07, ROW_PITCH = 0.083, ROW_TOP = 1.80;
const S_L = -(2 * MARGIN + LABEL_W + PADS_W) / 2, S_R = -S_L;   // arc length, left to right
const PADS_S0 = S_L + MARGIN + LABEL_W;
const NUM_Y = ROW_TOP + 0.07;
const WALL_T = NUM_Y + 0.05, WALL_B = ROW_TOP - (ROWS - 1) * ROW_PITCH - ROW_H / 2 - 0.045;

let S = null, renderer, scene, camera, stage, board, clock, raycaster;
let mode = null, xrSession = null, placed = false, hooks = {}, recording = false;
const wall = { steps: 0, sub: 0, group: null, lastStep: -1 };
const pointers = [];
const pads = [];
const dummy = new THREE.Object3D();
const tmpV = new THREE.Vector3(), tmpM = new THREE.Matrix4(), tmpC = new THREE.Color();

const rowY = r => ROW_TOP - r * ROW_PITCH;
const colS = c => PADS_S0 + c * wall.pitch + Math.floor(c / wall.sub) * BEAT_GAP + wall.pitch / 2;

// Put an object on the wall's curve at arc position s and height y, facing the player.
function onArc(obj, s, y, radius) {
  const a = s / R;
  obj.position.set(radius * Math.sin(a), y, -radius * Math.cos(a));
  obj.rotation.set(0, -a, 0);
}

function roundRectPath(path, x, y, w, h, r) {
  path.moveTo(x + r, y);
  path.lineTo(x + w - r, y); path.quadraticCurveTo(x + w, y, x + w, y + r);
  path.lineTo(x + w, y + h - r); path.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  path.lineTo(x + r, y + h); path.quadraticCurveTo(x, y + h, x, y + h - r);
  path.lineTo(x, y + r); path.quadraticCurveTo(x, y, x + r, y);
  return path;
}
// A rounded outline: the pad's edge, or the hover ring.
function frameGeometry(w, h, r, b) {
  const shape = roundRectPath(new THREE.Shape(), -w / 2, -h / 2, w, h, r);
  shape.holes.push(roundRectPath(new THREE.Path(), -w / 2 + b, -h / 2 + b, w - 2 * b, h - 2 * b, Math.max(0.001, r - b)));
  return new THREE.ShapeGeometry(shape, 4);
}
// A strip of the wall's curve, with u running left to right by arc length.
function arcStrip(s0, s1, y0, y1, radius, segs) {
  const pos = [], uv = [], idx = [];
  for (let k = 0; k <= segs; k++) {
    const a = (s0 + (s1 - s0) * k / segs) / R, u = k / segs;
    const x = radius * Math.sin(a), z = -radius * Math.cos(a);
    pos.push(x, y0, z, x, y1, z);
    uv.push(u, 0, u, 1);
  }
  for (let k = 0; k < segs; k++) { const a = 2 * k; idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3); }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}
function canvasTex(canvas) {
  const t = new THREE.CanvasTexture(canvas);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

// =====================================================================================
// The pattern wall
// =====================================================================================
function buildWall() {
  if (wall.group) {
    stage.remove(wall.group);
    wall.group.traverse(o => { o.geometry?.dispose(); o.material?.map?.dispose(); o.material?.dispose(); });
  }
  const g = wall.group = new THREE.Group();
  stage.add(g);
  const steps = wall.steps = S.steps, sub = wall.sub = S.subdivision();
  const beats = Math.ceil(steps / sub);
  wall.pitch = (PADS_W - (beats - 1) * BEAT_GAP) / steps;
  wall.lastStep = -1;
  const padW = wall.pitch * 0.84, B = 0.0045, count = ROWS * steps;

  // Three instanced layers, one draw call each: a dark tinted back (also what the rays hit), the
  // coloured edge, and the fill whose height shows the level.
  const inst = geo => {
    const m = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial(), count);
    m.frustumCulled = false;
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    g.add(m);
    return m;
  };
  wall.back = inst(new THREE.PlaneGeometry(padW, ROW_H));
  wall.frame = inst(frameGeometry(padW, ROW_H, 0.008, B));
  const fw = padW - 2 * B - 0.005, fh = ROW_H - 2 * B - 0.005;
  const fillGeo = new THREE.PlaneGeometry(fw, fh);
  fillGeo.translate(0, fh / 2, 0);                   // grows up from the bottom
  wall.fill = inst(fillGeo);
  wall.fillH = fh;
  wall.edge = S.instruments.map(i => new THREE.Color(S.tone(S.ROW_COLORS[i.id], 3)));
  wall.pulse = new Float32Array(count);
  for (let r = 0; r < ROWS; r++) for (let c = 0; c < steps; c++) {
    const i = r * steps + c;
    onArc(dummy, colS(c), rowY(r), R); dummy.scale.set(1, 1, 1); dummy.updateMatrix();
    wall.back.setMatrixAt(i, dummy.matrix);
    wall.back.setColorAt(i, tmpC.copy(CARD).lerp(wall.edge[r], 0.018));
    wall.frame.setColorAt(i, WHITE);
    wall.fill.setColorAt(i, WHITE);
  }
  wall.back.instanceMatrix.needsUpdate = true;
  wall.back.computeBoundingSphere();

  // The card behind the pads: navy, orange top edge, drum names and step numbers.
  const W = 2560, H = Math.round(W * (WALL_T - WALL_B) / (S_R - S_L));
  const cv = Object.assign(document.createElement('canvas'), { width: W, height: H });
  const c = cv.getContext('2d'), k = W / (S_R - S_L);
  const px = s => (s - S_L) * k, py = y => (WALL_T - y) * k;
  c.fillStyle = 'rgba(8,24,42,0.94)'; c.beginPath(); c.roundRect(3, 3, W - 6, H - 6, 30); c.fill();
  c.strokeStyle = 'rgba(255,255,255,0.18)'; c.lineWidth = 3; c.stroke();
  c.fillStyle = '#ff4800'; c.beginPath(); c.roundRect(3, 3, W - 6, 12, [30, 30, 0, 0]); c.fill();
  c.textBaseline = 'middle';
  c.textAlign = 'right'; c.font = `700 ${Math.round(0.029 * k)}px ${FONT}`; c.letterSpacing = '2px';
  S.instruments.forEach((ins, r) => {
    c.fillStyle = S.tone(S.ROW_COLORS[ins.id], 4.5);
    c.fillText(ins.name.toUpperCase(), px(PADS_S0 - 0.024), py(rowY(r)));
  });
  c.textAlign = 'center'; c.font = `600 ${Math.round(0.026 * k)}px ${FONT}`; c.letterSpacing = '0px';
  for (let s = 0; s < steps; s++) {
    c.fillStyle = s % sub === 0 ? '#ffffff' : '#7d848b';
    c.fillText(String(s + 1), px(colS(s)), py(NUM_Y));
  }
  const backdrop = new THREE.Mesh(arcStrip(S_L, S_R, WALL_B, WALL_T, R + 0.012, 64),
    new THREE.MeshBasicMaterial({ map: canvasTex(cv), transparent: true, side: THREE.DoubleSide, depthWrite: false }));
  backdrop.renderOrder = -1;
  g.add(backdrop);

  // The playing column: a faint light behind it and an orange mark under its number.
  const colH = (ROWS - 1) * ROW_PITCH + ROW_H + 0.012;
  wall.playhead = new THREE.Mesh(new THREE.PlaneGeometry(wall.pitch, colH),
    new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.08, depthWrite: false }));
  wall.playheadY = rowY(0) + ROW_H / 2 + 0.006 - colH / 2;
  wall.mark = new THREE.Mesh(new THREE.PlaneGeometry(Math.min(wall.pitch * 0.6, 0.04), 0.006), new THREE.MeshBasicMaterial({ color: 0xff4800 }));
  wall.playhead.visible = wall.mark.visible = false;
  g.add(wall.playhead, wall.mark);

  // One white outline per pointer, on the pad it's aimed at.
  const hoverGeo = frameGeometry(padW + 0.014, ROW_H + 0.014, 0.012, 0.0035);
  for (const p of pointers) {
    p.hover = new THREE.Mesh(hoverGeo, new THREE.MeshBasicMaterial({ color: 0xffffff }));
    p.hover.visible = false;
    g.add(p.hover);
  }
}

function updateWall(dt) {
  const steps = wall.steps, grid = S.grid, st = S.playing ? S.step : -1;
  if (st !== wall.lastStep) {
    wall.lastStep = st;
    // Each step that sounds pops out of the wall, and its drum pad lights up with it.
    if (st >= 0 && st < steps) S.instruments.forEach((ins, r) => {
      const v = grid[ins.id][st];
      if (v > 0) {
        wall.pulse[r * steps + st] = 0.4 + 0.2 * v;
        pads[r].flash = Math.max(pads[r].flash, 0.2 + 0.15 * v);
      }
    });
  }
  const decay = Math.exp(-dt * 9);
  for (let r = 0; r < ROWS; r++) {
    const row = grid[S.instruments[r].id], edge = wall.edge[r];
    for (let c = 0; c < steps; c++) {
      const i = r * steps + c, v = row[c] || 0, on = c === st;
      const p = (wall.pulse[i] *= decay);
      const pop = p * 0.025, sc = 1 + p * 0.12;
      onArc(dummy, colS(c), rowY(r), R - 0.002 - pop); dummy.scale.set(sc, sc, 1); dummy.updateMatrix();
      wall.frame.setMatrixAt(i, dummy.matrix);
      wall.frame.setColorAt(i, tmpC.copy(edge).lerp(WHITE, on ? 0.35 : 0));
      onArc(dummy, colS(c), rowY(r) - wall.fillH / 2 * sc, R - 0.003 - pop);
      dummy.scale.set(sc, v > 0 ? LEVEL_H[v] * sc : 0, 1); dummy.updateMatrix();
      wall.fill.setMatrixAt(i, dummy.matrix);
      wall.fill.setColorAt(i, tmpC.copy(CARD).lerp(edge, LEVEL_MIX[v]).lerp(WHITE, Math.min(0.6, (on ? 0.2 : 0) + p * 0.4)));
    }
  }
  for (const m of [wall.frame, wall.fill]) { m.instanceMatrix.needsUpdate = true; m.instanceColor.needsUpdate = true; }
  wall.playhead.visible = wall.mark.visible = st >= 0;
  if (st >= 0) {
    onArc(wall.playhead, colS(st), wall.playheadY, R + 0.006);
    onArc(wall.mark, colS(st), NUM_Y - 0.024, R + 0.008);
  }
}

// =====================================================================================
// The control panel, drawn on a canvas in the ELB style (as the other samples' VR panels)
// =====================================================================================
const PW = 2048, PH = 340, PANEL_W = 1.6;
const REPEAT = new Set(['bpm-', 'bpm+', 'sw-', 'sw+']);
let panel, pctx, ptex, regions = [], panelKey = '', pressId = null;

function makePanel() {
  const cv = Object.assign(document.createElement('canvas'), { width: PW, height: PH });
  pctx = cv.getContext('2d');
  ptex = canvasTex(cv);
  panel = new THREE.Mesh(new THREE.PlaneGeometry(PANEL_W, PANEL_W * PH / PW), new THREE.MeshBasicMaterial({ map: ptex, transparent: true }));
  panel.position.set(0, 0.79, -1.27);
  panel.rotation.x = -0.3;                           // tilted up toward you like a mixing desk
  stage.add(panel);
}

function glyph(c, kind, x, y, size) {
  c.beginPath();
  if (kind === 'prev') { c.moveTo(x + size * 0.45, y - size * 0.6); c.lineTo(x - size * 0.55, y); c.lineTo(x + size * 0.45, y + size * 0.6); c.closePath(); c.fill(); }
  else if (kind === 'next') { c.moveTo(x - size * 0.45, y - size * 0.6); c.lineTo(x + size * 0.55, y); c.lineTo(x - size * 0.45, y + size * 0.6); c.closePath(); c.fill(); }
  else if (kind === 'play') { c.moveTo(x - size * 0.4, y - size * 0.6); c.lineTo(x + size * 0.6, y); c.lineTo(x - size * 0.4, y + size * 0.6); c.closePath(); c.fill(); }
  else if (kind === 'stop') { c.roundRect(x - size * 0.5, y - size * 0.5, size, size, 3); c.fill(); }
  else if (kind === 'dot') { c.arc(x, y, size * 0.5, 0, Math.PI * 2); c.fill(); }
  else if (kind === 'x') { c.lineWidth = 6; c.lineCap = 'round'; c.moveTo(x - size / 2, y - size / 2); c.lineTo(x + size / 2, y + size / 2); c.moveTo(x + size / 2, y - size / 2); c.lineTo(x - size / 2, y + size / 2); c.stroke(); }
  else { c.fillRect(x - size * 0.55, y - 3.5, size * 1.1, 7); if (kind === 'plus') c.fillRect(x - 3.5, y - size * 0.55, 7, size * 1.1); }
}

function drawPanel() {
  const hov = pointers.map(p => (p.hit?.type === 'btn' ? p.hit.id : '')).join(',');
  const key = [S.preset, S.timeSig, S.bpm, S.swing, S.playing, recording, hov, pressId, mode].join('|');
  if (key === panelKey) return;
  panelKey = key;
  const hovered = new Set(hov.split(','));
  const c = pctx;
  regions = [];
  c.clearRect(0, 0, PW, PH);
  c.fillStyle = 'rgba(0,12,25,0.95)'; c.beginPath(); c.roundRect(3, 3, PW - 6, PH - 6, 24); c.fill();
  c.strokeStyle = 'rgba(255,255,255,0.16)'; c.lineWidth = 3; c.stroke();
  c.fillStyle = '#ff4800'; c.beginPath(); c.roundRect(3, 3, PW - 6, 12, [24, 24, 0, 0]); c.fill();
  c.textBaseline = 'middle';

  // Same as the page buttons: white outline, solid white with navy type when on.
  const button = (id, x, y, w, h, label, { on = false, icon = null, iconColor = null } = {}) => {
    regions.push({ id, x, y, w, h });
    const hover = hovered.has(id), down = pressId === id;
    c.fillStyle = on ? '#ffffff' : down ? 'rgba(255,255,255,0.32)' : hover ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0)';
    c.strokeStyle = '#ffffff'; c.lineWidth = hover ? 5 : 3;
    c.beginPath(); c.roundRect(x, y, w, h, 8); c.fill(); c.stroke();
    const fg = on ? '#000c19' : '#ffffff';
    c.font = `700 32px ${FONT}`; c.letterSpacing = '1px';
    const text = (label || '').toUpperCase(), tw = text ? c.measureText(text).width : 0;
    const iw = icon ? 26 : 0, gap = icon && text ? 16 : 0, x0 = x + (w - iw - gap - tw) / 2;
    if (icon) { c.fillStyle = iconColor || fg; c.strokeStyle = iconColor || fg; glyph(c, icon, x0 + iw / 2, y + h / 2, 26); }
    if (text) { c.fillStyle = fg; c.textAlign = 'left'; c.fillText(text, x0 + iw + gap, y + h / 2 + 2); }
    c.letterSpacing = '0px';
  };
  const title = (text, x) => {
    c.fillStyle = '#ff4800'; c.font = `700 24px ${FONT}`; c.letterSpacing = '3px'; c.textAlign = 'left';
    c.fillText(text.toUpperCase(), x, 50); c.letterSpacing = '0px';
  };
  // [prev] value [next], the value shrunk to fit if it's long.
  const stepper = (idA, idB, x, w, value, kinds = ['prev', 'next']) => {
    const y = 74, h = 84, bw = 84;
    button(idA, x, y, bw, h, '', { icon: kinds[0] });
    button(idB, x + w - bw, y, bw, h, '', { icon: kinds[1] });
    const room = w - 2 * bw - 30;
    let size = 44;
    c.font = `700 ${size}px ${FONT}`;
    while (c.measureText(value).width > room && size > 24) c.font = `700 ${--size}px ${FONT}`;
    c.fillStyle = '#ffffff'; c.textAlign = 'center'; c.fillText(value, x + w / 2, y + h / 2 + 2);
  };

  title('Preset', 48);   stepper('preset-', 'preset+', 48, 820, S.presets[S.preset]?.name.replace(/—/g, '').trim() || 'Custom');
  title('Time', 916);    stepper('ts-', 'ts+', 916, 340, S.timeSig);
  title('Tempo (bpm)', 1304);  stepper('bpm-', 'bpm+', 1304, 340, String(S.bpm), ['minus', 'plus']);
  title('Swing', 1692);  stepper('sw-', 'sw+', 1692, 308, `${S.swing}%`, ['minus', 'plus']);

  const y2 = 206, h2 = 92;
  button('play', 48, y2, 270, h2, S.playing ? 'Stop' : 'Play', { on: !S.playing, icon: S.playing ? 'stop' : 'play', iconColor: S.playing ? '#ff4800' : null });
  button('clear', 338, y2, 270, h2, 'Clear all', { icon: 'x' });
  button('rec', 628, y2, 270, h2, 'Record', { on: recording, icon: 'dot', iconColor: '#ff4800' });
  c.fillStyle = '#c8cacc'; c.font = `26px ${FONT}`; c.textAlign = 'left';
  c.fillText('Trigger: set a step, hold and sweep to paint · Grip: clear', 940, y2 + 26);
  c.fillText('Play the pads with the sticks · A/X: play · B/Y: record', 940, y2 + 66);
  button('exit', 1730, y2, 270, h2, mode === 'xr' ? 'Exit VR' : 'Close');
  ptex.needsUpdate = true;
}

function doBtn(id) {
  const cycle = (list, cur, d) => list[((list.indexOf(cur) < 0 ? (d > 0 ? -1 : 0) : list.indexOf(cur)) + d + list.length) % list.length];
  switch (id) {
    case 'play': S.togglePlay(); break;
    case 'clear': S.clearGrid(); break;
    case 'rec': recording = !recording; break;
    case 'exit': if (xrSession) xrSession.end(); else hooks.onExitPreview?.(); break;
    case 'preset-': case 'preset+':
      S.loadPreset(cycle(S.presetOrder().filter(k => k !== 'empty'), S.preset, id === 'preset+' ? 1 : -1)); break;
    case 'ts-': case 'ts+':
      S.setTimeSig(cycle(Object.keys(S.timeSignatures), S.timeSig, id === 'ts+' ? 1 : -1)); break;
    case 'bpm-': S.setBpm(S.bpm - 1); break;
    case 'bpm+': S.setBpm(S.bpm + 1); break;
    case 'sw-': S.setSwing(S.swing - 5); break;
    case 'sw+': S.setSwing(S.swing + 5); break;
  }
}

// =====================================================================================
// Drum pads at waist height, played with drumsticks
// =====================================================================================
const PAD_R = 0.052, PAD_TOP = 0.014;

function makeBoard() {
  board = new THREE.Group();
  board.position.set(0, 0.98, -0.42);
  board.rotation.x = 0.3;                            // far edge raised, toward you like a drum kit
  scene.add(board);
  const bw = 0.74, bd = 0.36, bh = 0.022;
  const shape = roundRectPath(new THREE.Shape(), -bw / 2, -bd / 2, bw, bd, 0.03);
  const baseGeo = new THREE.ExtrudeGeometry(shape, { depth: bh, bevelEnabled: false, curveSegments: 6 });
  baseGeo.rotateX(-Math.PI / 2); baseGeo.translate(0, -bh, 0);
  board.add(new THREE.Mesh(baseGeo, new THREE.MeshLambertMaterial({ color: 0x0a1a2c })));
  const edge = new THREE.Mesh(new THREE.PlaneGeometry(bw - 0.08, 0.006), new THREE.MeshBasicMaterial({ color: 0xff4800 }));
  edge.position.set(0, -bh / 2, bd / 2 + 0.0005);
  board.add(edge);

  const bodyMat = new THREE.MeshLambertMaterial({ color: 0x1a3352 });
  const bodyGeo = new THREE.CylinderGeometry(PAD_R, PAD_R * 1.04, PAD_TOP, 40);
  const topGeo = new THREE.CircleGeometry(PAD_R * 0.97, 48).rotateX(-Math.PI / 2);
  const glowGeo = new THREE.RingGeometry(PAD_R * 1.02, PAD_R * 1.4, 48).rotateX(-Math.PI / 2);
  S.instruments.forEach((ins, k) => {
    const col = k % 5, near = k < 5;
    const x = (col - 2) * 0.138, z = near ? 0.078 : -0.078;
    const group = new THREE.Group();
    group.position.set(x, 0, z);
    const body = new THREE.Mesh(bodyGeo, bodyMat);
    body.position.y = PAD_TOP / 2;
    const top = new THREE.Mesh(topGeo, new THREE.MeshBasicMaterial({ map: padTexture(ins), color: 0xb3b3b3 }));
    top.position.y = PAD_TOP + 0.0006;
    const colour = new THREE.Color(S.tone(S.ROW_COLORS[ins.id], 3));
    const glow = new THREE.Mesh(glowGeo, new THREE.MeshBasicMaterial({ color: colour, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }));
    glow.position.y = 0.001;
    group.add(body, top, glow);
    board.add(group);
    pads.push({ id: ins.id, x, z, group, top, glow, flash: 0 });
  });
}

function padTexture(ins) {
  const N = 256, cv = Object.assign(document.createElement('canvas'), { width: N, height: N });
  const c = cv.getContext('2d'), edge = S.tone(S.ROW_COLORS[ins.id], 3);
  c.fillStyle = '#08182a'; c.beginPath(); c.arc(N / 2, N / 2, N / 2, 0, Math.PI * 2); c.fill();
  c.globalAlpha = 0.4; c.fillStyle = edge; c.fill(); c.globalAlpha = 1;
  c.strokeStyle = edge; c.lineWidth = 16; c.beginPath(); c.arc(N / 2, N / 2, N / 2 - 10, 0, Math.PI * 2); c.stroke();
  c.fillStyle = '#ffffff'; c.font = `700 40px ${FONT}`; c.letterSpacing = '1px';
  c.textAlign = 'center'; c.textBaseline = 'middle';
  c.fillText(ins.name.toUpperCase(), N / 2, N / 2 + 2);
  return canvasTex(cv);
}

function strike(pad, vel, p) {
  S.liveHit(pad.id, vel, recording);
  pad.flash = 1;
  haptic(p, 0.25 + 0.6 * vel, 30);
}

function updatePads(dt) {
  const decay = Math.exp(-dt * 7);
  for (const pad of pads) {
    pad.flash *= decay;
    pad.top.material.color.setScalar(0.7 + 0.3 * pad.flash);
    pad.glow.material.opacity = 0.9 * pad.flash;
    pad.group.position.y = -0.004 * pad.flash;
  }
}

function makeStick() {
  const g = new THREE.Group(), len = 0.3;
  const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.006, 0.008, len, 12), new THREE.MeshLambertMaterial({ color: 0xc8cacc }));
  shaft.rotation.x = Math.PI / 2;
  shaft.position.z = -len / 2;
  const tip = new THREE.Mesh(new THREE.SphereGeometry(0.012, 16, 12), new THREE.MeshBasicMaterial({ color: 0xff4800 }));
  tip.position.z = -len;
  g.add(shaft, tip);
  g.rotation.x = -0.45;                              // tip angled down, the way a stick sits in the hand
  g.visible = false;
  return { g, tip };
}

// A stick tip (or a hand) passing down through a pad's top plays it, harder the faster it moves.
function updateSticks(dt) {
  for (const p of pointers) {
    if (p.preview || !p.source || !p.grip.visible) { p.prevY = null; continue; }
    if (p.stick.g.visible) p.stick.tip.getWorldPosition(tmpV); else p.grip.getWorldPosition(tmpV);
    board.worldToLocal(tmpV);
    const y = tmpV.y - PAD_TOP;
    if (p.prevY !== null && p.armed && p.prevY > 0 && y <= 0 && y > -0.08) {
      const pad = pads.find(d => (tmpV.x - d.x) ** 2 + (tmpV.z - d.z) ** 2 <= (PAD_R + 0.012) ** 2);
      if (pad) {
        const speed = (p.prevY - y) / Math.max(dt, 1 / 120);
        strike(pad, THREE.MathUtils.clamp(speed / 2.2, 0.15, 1), p);
        p.armed = false;
      }
    }
    if (y > 0.012) p.armed = true;
    p.prevY = y;
  }
}

// =====================================================================================
// Pointing: controller rays in the headset, the mouse in the preview
// =====================================================================================
function haptic(p, v, ms) { try { p?.source?.gamepad?.hapticActuators?.[0]?.pulse(v, ms); } catch { /* not supported */ } }

function pick(preview) {
  if (!wall.back) return null;
  const targets = [wall.back, panel];
  if (preview) targets.push(...pads.map(d => d.top));
  const h = raycaster.intersectObjects(targets, false)[0];
  if (!h) return null;
  if (h.object === wall.back) return { type: 'pad', r: Math.floor(h.instanceId / wall.steps), c: h.instanceId % wall.steps, point: h.point, dist: h.distance };
  if (h.object === panel) {
    const x = h.uv.x * PW, y = (1 - h.uv.y) * PH;
    const reg = regions.find(g => x >= g.x && x <= g.x + g.w && y >= g.y && y <= g.y + g.h);
    return { type: reg ? 'btn' : 'panel', id: reg?.id, point: h.point, dist: h.distance };
  }
  const pad = pads.find(d => d.top === h.object);
  return pad ? { type: 'drum', pad, point: h.point, dist: h.distance } : null;
}

function press(p) {
  const h = p.hit;
  if (!h) return;
  if (h.type === 'pad') { p.paint = S.cycleStep(S.instruments[h.r].id, h.c); haptic(p, 0.3, 20); }
  else if (h.type === 'btn') {
    pressId = h.id; doBtn(h.id); haptic(p, 0.4, 25);
    if (REPEAT.has(h.id)) p.repeat = { id: h.id, at: clock.elapsedTime + 0.45 };
  } else if (h.type === 'drum') strike(h.pad, 0.75, p);
}
function release(p) { p.paint = null; p.repeat = null; pressId = null; }
function squeeze(p) {
  if (p.hit?.type !== 'pad') return;
  S.setStep(S.instruments[p.hit.r].id, p.hit.c, 0);
  p.paint = 0;
  haptic(p, 0.2, 15);
}

function makePointer(i) {
  const ctrl = renderer.xr.getController(i), grip = renderer.xr.getControllerGrip(i);
  const ray = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 0, -1)]),
    new THREE.LineBasicMaterial({ color: 0xff4800, transparent: true, opacity: 0.8 }));
  ray.visible = false;
  ctrl.add(ray);
  const cursor = new THREE.Mesh(new THREE.SphereGeometry(0.007, 12, 8), new THREE.MeshBasicMaterial({ color: 0xffffff }));
  cursor.visible = false;
  scene.add(cursor);
  const stick = makeStick();
  grip.add(stick.g);
  const p = { ctrl, grip, ray, cursor, stick, source: null, hit: null, hover: null, paint: null, repeat: null, prevY: null, armed: true };
  ctrl.addEventListener('connected', e => {
    p.source = e.data;
    ray.visible = e.data.targetRayMode !== 'gaze';
    stick.g.visible = !!e.data.gamepad && !e.data.hand;   // sticks for controllers; bare hands play the pads directly
  });
  ctrl.addEventListener('disconnected', () => { p.source = null; ray.visible = false; stick.g.visible = false; cursor.visible = false; });
  ctrl.addEventListener('selectstart', () => press(p));
  ctrl.addEventListener('selectend', () => release(p));
  ctrl.addEventListener('squeezestart', () => squeeze(p));
  ctrl.addEventListener('squeezeend', () => { if (p.paint === 0) p.paint = null; });
  scene.add(ctrl, grip);                             // controllers live in the room, not on the stage
  pointers.push(p);
}

function updatePointers(now) {
  for (const p of pointers) {
    if (!p.preview && !p.source) { p.hit = null; if (p.hover) p.hover.visible = false; continue; }
    if (p.preview) raycaster.setFromCamera(p.ndc, camera);
    else {
      tmpM.identity().extractRotation(p.ctrl.matrixWorld);
      raycaster.ray.origin.setFromMatrixPosition(p.ctrl.matrixWorld);
      raycaster.ray.direction.set(0, 0, -1).applyMatrix4(tmpM);
    }
    p.hit = pick(!!p.preview);
    if (!p.preview) {
      p.ray.scale.z = p.hit ? p.hit.dist : 1.2;
      p.ray.material.opacity = p.hit ? 0.9 : 0.35;
      p.cursor.visible = !!p.hit;
      if (p.hit) p.cursor.position.copy(p.hit.point);
    }
    const onPad = p.hit?.type === 'pad' ? p.hit : null;
    if (p.hover) { p.hover.visible = !!onPad; if (onPad) onArc(p.hover, colS(onPad.c), rowY(onPad.r), R - 0.005); }
    // Holding the trigger (or grip) and sweeping paints the same level onto every step passed over.
    if (p.paint !== null && onPad) {
      const id = S.instruments[onPad.r].id;
      if ((S.grid[id][onPad.c] || 0) !== p.paint) { S.setStep(id, onPad.c, p.paint); haptic(p, 0.15, 10); }
    }
    if (p.repeat && now >= p.repeat.at) {
      if (p.hit?.type === 'btn' && p.hit.id === p.repeat.id) doBtn(p.repeat.id);
      p.repeat.at = now + 0.08;
    }
  }
}

// Face buttons: A/X plays and stops, B/Y turns Record on and off.
const padPrev = new Map();
function updateGamepads() {
  if (!xrSession) return;
  for (const src of xrSession.inputSources) {
    const gp = src.gamepad;
    if (!gp) continue;
    const prev = padPrev.get(src) || [];
    const pressed = i => gp.buttons[i]?.pressed && !prev[i];
    if (pressed(4)) S.togglePlay();
    if (pressed(5)) recording = !recording;
    padPrev.set(src, gp.buttons.map(b => b.pressed));
  }
}

// Fit the room to the player once the headset reports where their head is: the wall at eye level,
// the drum pads at about waist height, standing or seated.
function placeForHead() {
  tmpV.setFromMatrixPosition(renderer.xr.getCamera().matrixWorld);
  if (tmpV.y < 0.3) return;
  placed = true;
  stage.position.y = THREE.MathUtils.clamp(tmpV.y - 1.6, -0.55, 0.3);
  board.position.y = THREE.MathUtils.clamp(tmpV.y - 0.62, 0.5, 1.25);
  board.updateMatrixWorld(true);
}

// =====================================================================================
// Scene
// =====================================================================================
function setup(seq) {
  if (renderer) return;
  S = seq;
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(innerWidth, innerHeight);
  renderer.xr.enabled = true;
  renderer.xr.setReferenceSpaceType('local-floor');   // origin on the floor under the player
  renderer.domElement.className = 'vr-canvas';
  document.body.appendChild(renderer.domElement);

  scene = new THREE.Scene();
  scene.background = new THREE.Color('#000c19');
  camera = new THREE.PerspectiveCamera(70, innerWidth / innerHeight, 0.02, 100);
  camera.position.set(0, 1.6, 0);
  scene.add(new THREE.HemisphereLight(0xc8d8f0, 0x000c19, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 1.2);
  sun.position.set(0.5, 2, 1);
  scene.add(sun);
  raycaster = new THREE.Raycaster();
  clock = new THREE.Clock();

  // A soft dark sky, and a floor of faint rings with an orange one where you stand.
  const sky = new THREE.Mesh(new THREE.SphereGeometry(40, 32, 16), new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false,
    vertexShader: 'varying vec3 vP; void main(){ vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
    fragmentShader: `varying vec3 vP;
      void main(){ float h = clamp(normalize(vP).y, -1.0, 1.0);
        vec3 horizon = vec3(0.106, 0.2, 0.314), zenith = vec3(0.0, 0.047, 0.098), ground = vec3(0.0, 0.03, 0.06);
        vec3 c = h > 0.0 ? mix(horizon, zenith, pow(h, 0.6)) : mix(horizon, ground, pow(-h, 0.5));
        gl_FragColor = vec4(c, 1.0); }`,
  }));
  sky.renderOrder = -2;
  scene.add(sky);
  scene.add(makeFloor());

  stage = new THREE.Group();
  scene.add(stage);
  makePanel();
  makeBoard();
  for (let i = 0; i < 2; i++) makePointer(i);

  addEventListener('resize', () => {
    if (renderer.xr.isPresenting) return;
    camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
  });
}

function makeFloor() {
  const N = 1024, cv = Object.assign(document.createElement('canvas'), { width: N, height: N });
  const c = cv.getContext('2d'), m = N / 2;
  const grd = c.createRadialGradient(m, m, 0, m, m, m);
  grd.addColorStop(0, 'rgba(27,51,80,0.9)'); grd.addColorStop(0.55, 'rgba(11,29,49,0.55)'); grd.addColorStop(1, 'rgba(0,12,25,0)');
  c.fillStyle = grd; c.fillRect(0, 0, N, N);
  c.strokeStyle = 'rgba(255,255,255,0.07)'; c.lineWidth = 2;
  for (let r = 96; r < m; r += 64) { c.beginPath(); c.arc(m, m, r, 0, Math.PI * 2); c.stroke(); }
  c.strokeStyle = 'rgba(255,255,255,0.025)';
  for (let a = 0; a < 24; a++) {
    const t = a / 24 * Math.PI * 2;
    c.beginPath(); c.moveTo(m + Math.cos(t) * 96, m + Math.sin(t) * 96); c.lineTo(m + Math.cos(t) * m, m + Math.sin(t) * m); c.stroke();
  }
  c.strokeStyle = 'rgba(255,72,0,0.6)'; c.lineWidth = 4;
  c.beginPath(); c.arc(m, m, 48, 0, Math.PI * 2); c.stroke();
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(10, 10).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ map: canvasTex(cv), transparent: true, depthWrite: false }));
  floor.renderOrder = -1;
  return floor;
}

function frame() {
  const dt = Math.min(clock.getDelta(), 0.05), now = clock.elapsedTime;
  if (mode === 'xr' && !placed) placeForHead();
  if (S.steps !== wall.steps || S.subdivision() !== wall.sub) buildWall();
  updatePointers(now);
  updateSticks(dt);
  updateGamepads();
  updateWall(dt);
  updatePads(dt);
  drawPanel();
  renderer.render(scene, camera);
}

// =====================================================================================
// Entry points
// =====================================================================================
export async function enter(seq, h = {}) {
  // Called from a click: browsers only start VR from a user gesture, so ask for the session first.
  const session = await navigator.xr.requestSession('immersive-vr', { optionalFeatures: ['local-floor', 'hand-tracking'] });
  setup(seq);
  hooks = h;
  mode = 'xr'; placed = false; panelKey = '';
  renderer.domElement.style.display = 'none';
  await renderer.xr.setSession(session);
  xrSession = session;
  session.addEventListener('end', () => {
    xrSession = null; mode = null;
    renderer.setAnimationLoop(null);
    hooks.onEnd?.();
  });
  clock.getDelta();
  renderer.setAnimationLoop(frame);
}

export function exit() { xrSession?.end(); }

// The same scene in the page, the mouse standing in for a controller: click to set a step or press
// a button, right-click to clear, click a drum pad to play it.
export function preview(seq) {
  setup(seq);
  mode = 'preview'; panelKey = '';
  hooks = { onExitPreview: () => { location.href = location.pathname; } };
  const el = renderer.domElement;
  el.style.display = 'block';
  camera.position.set(0, 1.62, 0.3);
  camera.lookAt(0, 1.28, -1.4);
  const p = { preview: true, ndc: new THREE.Vector2(9, 9), hit: null, hover: null, paint: null, repeat: null };
  pointers.push(p);
  wall.steps = 0;                                    // rebuild so this pointer gets its hover outline
  el.addEventListener('pointermove', e => p.ndc.set(e.clientX / innerWidth * 2 - 1, -(e.clientY / innerHeight) * 2 + 1));
  el.addEventListener('pointerdown', e => {
    p.ndc.set(e.clientX / innerWidth * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    raycaster.setFromCamera(p.ndc, camera);
    p.hit = pick(true);
    if (e.button === 2) squeeze(p); else press(p);
  });
  addEventListener('pointerup', () => release(p));
  el.addEventListener('contextmenu', e => e.preventDefault());
  addEventListener('keydown', e => { if (e.key === 'Escape') hooks.onExitPreview(); });
  renderer.setAnimationLoop(frame);
}
