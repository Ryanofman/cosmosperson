/* Turning a galaxy: the photograph laid on the plane of the galaxy's disc.

   A spiral galaxy's disc is thin and, inside its warp, flat; its tilt and the direction of
   its long axis are published. So each point of the photograph can be put where its line of
   sight meets that plane, and the plane can be turned to face us. Nothing is generated: the
   only light is the photograph's, moved along its own lines of sight, so the view from Earth
   is the photograph itself.

   What turning cannot do is add knowledge. We see the disc foreshortened, so the photograph
   samples it finely along its long axis and thinly across it. The "rows" drawn on the disc
   are the photograph's own rows across the short axis: evenly spaced from Earth, they spread
   apart as the disc turns, showing how little light stands behind each stretch of it.
   Whatever is not in the plane (the central bulge, companions, dust above the disc) is
   smeared by the same stretch and is called out as such.

   Plain WebGL2, no libraries. Units: kiloparsecs. x right, y up, z away from Earth. */

const KPC_LY = 3261.56;
const $ = (id) => document.getElementById(id);
const id = new URLSearchParams(location.search).get('id') || 'andromeda';
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
const fmt = (n) => Math.round(n).toLocaleString('en-US');
const fail = (msg) => { $('lede').textContent = msg; $('panel').hidden = true; $('hint').hidden = true; };

let data, entry;
try {
    [data, entry] = await Promise.all([
        fetch(`/3d/data/${encodeURIComponent(id)}.disc.json`).then(r => { if (!r.ok) throw new Error('no data'); return r.json(); }),
        fetch('/gallery.json').then(r => r.json()).then(m => (m.images || []).find(e => e.id === id)),
    ]);
} catch (err) { fail('There is no disc model for this photo yet.'); throw err; }
const disc = data.disc;
if (!entry || !disc || !data.object) { fail('There is no disc model for this photo yet.'); throw new Error('no disc'); }

const canvas = $('stage');
const gl = canvas.getContext('webgl2', { antialias: true, alpha: false });
if (!gl) { fail('This view needs WebGL 2, which this browser does not offer.'); throw new Error('no webgl2'); }

/* ---------- geometry ---------- */

const W = data.image.width, H = data.image.height;
const S = data.image.pixscale * Math.PI / 648000;                 // radians per photo pixel
const D = data.object.pc / 1000;                                   // kiloparsecs
const INC = disc.inclination * Math.PI / 180;
const RMAX = disc.radius_kpc;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const add = (a, b, k = 1) => [a[0] + k * b[0], a[1] + k * b[1], a[2] + k * b[2]];
const scale = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const norm = (a) => scale(a, 1 / Math.hypot(...a));
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const ray = (x, y) => norm([(x - W / 2) * S, -(y - H / 2) * S, 1]);
const perpTo = (v, n) => norm(add(v, n, -dot(v, n)));
const turnAbout = (v, axis, ang) => add(add(scale(v, Math.cos(ang)), cross(axis, v), Math.sin(ang)), axis, dot(axis, v) * (1 - Math.cos(ang)));

const [cx, cy] = disc.centre;
const los = ray(cx, cy);                                          // from Earth to the galaxy's centre
const C = scale(los, D);
const major = perpTo(add(ray(cx + 200 * disc.major[0], cy + 200 * disc.major[1]), los, -1), los);   // the long axis, on the sky
const nearSky = perpTo(perpTo(add(ray(cx + 200 * disc.near[0], cy + 200 * disc.near[1]), los, -1), los), major);
const minor = add(scale(nearSky, Math.cos(INC)), los, -Math.sin(INC));   // in the plane, towards the side nearer to us
let N = norm(cross(major, minor));
if (dot(N, los) > 0) N = scale(N, -1);                            // the face of the disc that is turned to us
const sign = dot(turnAbout(los, major, INC), N) < dot(turnAbout(los, major, -INC), N) ? 1 : -1;   // which way round faces it
const onPlane = (x, y) => {                                        // where a photo pixel's line of sight meets the disc
    const r = [(x - W / 2) * S, -(y - H / 2) * S, 1], P = scale(r, dot(C, N) / dot(r, N)), d = add(P, C, -1);
    return { P, rho: Math.hypot(dot(d, major), dot(d, minor)) };
};
const view = { turn: 0, rows: true, guides: true };

/* ---------- shader ---------- */

const program = (vs, fs) => {
    const p = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
        const sh = gl.createShader(type);
        gl.shaderSource(sh, '#version 300 es\nprecision highp float;\n' + src);
        gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
        gl.attachShader(p, sh);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
};
const U = (p, n) => gl.getUniformLocation(p, n);
const prog = program(`
    in vec2 aUv;
    uniform mat4 uVP; uniform vec2 uImg, uCentrePx, uNearPx; uniform float uS, uD, uRmax;
    uniform vec3 uC, uN, uMajor, uMinor;
    out vec2 vImg; out float vRho; out float vRow; out vec2 vPx;
    void main() {
        vec2 px = aUv * uImg;
        vec3 r = vec3((px.x - uImg.x * 0.5) * uS, -(px.y - uImg.y * 0.5) * uS, 1.0);      // this pixel's line of sight
        float t = dot(uC, uN) / dot(r, uN);
        vec3 onDisc = r * t;                                                              // where it meets the disc's plane
        vec3 atDistance = r * uC.z;                                                       // or simply at the galaxy's distance
        float rho = length(vec2(dot(onDisc - uC, uMajor), dot(onDisc - uC, uMinor)));     // kiloparsecs from the centre, in the plane
        float inPlane = (t > 0.0) ? 1.0 - smoothstep(1.25 * uRmax, 1.7 * uRmax, rho) : 0.0;
        gl_Position = uVP * vec4(mix(atDistance, onDisc, inPlane), 1.0);
        vImg = vec2(aUv.x, 1.0 - aUv.y);
        vRho = (t > 0.0) ? rho : 1e6;
        vRow = dot(px - uCentrePx, uNearPx);                                              // the photograph's rows across the short axis
        vPx = px;
    }`, `
    in vec2 vImg; in float vRho; in float vRow; in vec2 vPx;
    uniform sampler2D uTex, uStar; uniform float uTurn, uRows, uRmax, uPitch;
    uniform vec3 uCut[4]; out vec4 c;
    void main() {
        float away = smoothstep(0.0, 0.12, uTurn);
        vec3 col = mix(texture(uTex, vImg).rgb, texture(uStar, vImg).rgb, away);
        float w = mix(1.0, 1.0 - smoothstep(0.86 * uRmax, uRmax, vRho), away);           // off Earth, only the disc is in the plane
        for (int i = 0; i < 4; i++) {                                                     // companions are not in the plane: lift them out
            if (uCut[i].z > 0.0) w *= mix(1.0, smoothstep(0.8, 1.15, distance(vPx, uCut[i].xy) / uCut[i].z), away);
        }
        float u = vRow / uPitch, f = fwidth(u) * 1.2;
        float line = smoothstep(0.12 - f, 0.12 + f, abs(fract(u) - 0.5) * 2.0);          // fine dark lines, like an engraving
        col *= mix(1.0, 0.5 + 0.56 * line, uRows * smoothstep(0.08, 0.5, uTurn));
        if (w < 0.003) discard;                                                           // nothing here: do not paint over the disc
        c = vec4(col * w, w);
    }`);

const GX = 320, GY = 214;
const verts = new Float32Array((GX + 1) * (GY + 1) * 2), index = new Uint32Array(GX * GY * 6);
for (let j = 0, n = 0; j <= GY; j++) for (let i = 0; i <= GX; i++) { verts[n++] = i / GX; verts[n++] = j / GY; }
for (let j = 0, n = 0; j < GY; j++) for (let i = 0; i < GX; i++) {
    const a = j * (GX + 1) + i, b = a + 1, c2 = a + GX + 1, d = c2 + 1;
    index.set([a, c2, b, b, c2, d], n); n += 6;
}
const vao = gl.createVertexArray();
gl.bindVertexArray(vao);
gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
gl.enableVertexAttribArray(gl.getAttribLocation(prog, 'aUv'));
gl.vertexAttribPointer(gl.getAttribLocation(prog, 'aUv'), 2, gl.FLOAT, false, 0, 0);
gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, index, gl.STATIC_DRAW);

let pending = 2;
const load = (src) => {
    const t = gl.createTexture(), img = new Image();
    img.onload = () => {
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        const aniso = gl.getExtension('EXT_texture_filter_anisotropic');                  // the turned disc is seen very obliquely in texture space
        if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        pending--;
        draw();
    };
    img.src = '/' + src;
    return t;
};
const cap = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), 3200);
const jpgs = ((entry.sources && entry.sources.jpg) || []).filter(s => Math.max(s.w, s.h) <= cap);
const tex = load(jpgs.length ? jpgs[jpgs.length - 1].src : entry.original);
const starTex = data.starless ? load(data.starless.src) : (pending--, tex);

/* ---------- camera: swing round the long axis, keeping Earth's distance ---------- */

function camera() {
    const cw = canvas.clientWidth, ch = canvas.clientHeight, aspect = cw / ch;
    const ang = sign * view.turn * INC;
    const f = turnAbout(los, major, ang);
    const r = turnAbout(norm(cross([0, 1, 0], los)), major, ang), u = cross(f, r);
    const eye = add(C, f, -D);
    const fitPhoto = 1.06 * Math.max(H / 2 * S, W / 2 * S / aspect);
    const fitDisc = 1.12 * (RMAX / D) / Math.min(1, aspect);
    const e = view.turn * view.turn * (3 - 2 * view.turn);
    const tanY = fitPhoto + (fitDisc - fitPhoto) * e;
    const near = D * 0.5, far = D * 2;
    const proj = [1 / (tanY * aspect), 0, 0, 0, 0, 1 / tanY, 0, 0, 0, 0, (far + near) / (far - near), 1, 0, 0, -2 * far * near / (far - near), 0];
    const off = (a) => -dot(a, eye);
    const look = [r[0], u[0], f[0], 0, r[1], u[1], f[1], 0, r[2], u[2], f[2], 0, off(r), off(u), off(f), 1];
    const vp = new Float32Array(16);
    for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) vp[j * 4 + i] = proj[i] * look[j * 4] + proj[4 + i] * look[j * 4 + 1] + proj[8 + i] * look[j * 4 + 2] + proj[12 + i] * look[j * 4 + 3];
    return { vp, cw, ch, deg: view.turn * disc.inclination, travel: 2 * D * Math.sin(view.turn * INC / 2) };
}
const toScreen = (cam, p) => {
    const m = cam.vp, w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
    return [((m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12]) / w + 1) / 2 * cam.cw, (1 - (m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]) / w) / 2 * cam.ch];
};

/* ---------- drawing ---------- */

let queued = false;
function draw() { if (!queued) { queued = true; requestAnimationFrame(render); } }
const cuts = new Float32Array(12);
(disc.companions || []).slice(0, 4).forEach((c, i) => cuts.set([c.x, c.y, c.r * 1.6], i * 3));

function render() {
    queued = false;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    const cam = camera();
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (pending <= 0) {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);              // light already multiplied by its weight
        gl.useProgram(prog);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, starTex);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.uniform1i(U(prog, 'uTex'), 0); gl.uniform1i(U(prog, 'uStar'), 1);
        gl.uniformMatrix4fv(U(prog, 'uVP'), false, cam.vp);
        gl.uniform2f(U(prog, 'uImg'), W, H);
        gl.uniform2f(U(prog, 'uCentrePx'), cx, cy);
        gl.uniform2f(U(prog, 'uNearPx'), disc.near[0], disc.near[1]);
        gl.uniform1f(U(prog, 'uS'), S); gl.uniform1f(U(prog, 'uD'), D); gl.uniform1f(U(prog, 'uRmax'), RMAX);
        gl.uniform3fv(U(prog, 'uC'), C); gl.uniform3fv(U(prog, 'uN'), N); gl.uniform3fv(U(prog, 'uMajor'), major); gl.uniform3fv(U(prog, 'uMinor'), minor);
        gl.uniform1f(U(prog, 'uTurn'), view.turn);
        gl.uniform1f(U(prog, 'uRows'), view.rows ? 1 : 0);
        gl.uniform1f(U(prog, 'uPitch'), W / 760);                 // one drawn row = this many photo pixels
        gl.uniform3fv(U(prog, 'uCut'), cuts);
        gl.bindVertexArray(vao);
        gl.drawElements(gl.TRIANGLES, index.length, gl.UNSIGNED_INT, 0);
    }

    // published landmarks, drawn in the plane, and the companions with how well their depth is known
    let svg = '';
    const on = view.guides && view.turn > 0.12, op = Math.min(1, (view.turn - 0.12) / 0.2).toFixed(2);
    if (on) {
        for (const ft of disc.features || []) {
            const pts = [...Array(97).keys()].map(k => toScreen(cam, add(add(C, major, ft.radius_kpc * Math.cos(k / 96 * 2 * Math.PI)), minor, ft.radius_kpc * Math.sin(k / 96 * 2 * Math.PI))));
            const lab = toScreen(cam, add(C, major, ft.radius_kpc));
            svg += `<polyline points="${pts.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ')}" fill="none" stroke="rgba(124,209,200,0.55)" stroke-width="1" stroke-dasharray="4 5" opacity="${op}"/>`
                + `<text x="${(lab[0] + 8).toFixed(1)}" y="${(lab[1] - 6).toFixed(1)}" fill="#7cd1c8" opacity="${op}">${ft.name} · ${ft.source}</text>`;
        }
        for (const lm of disc.landmarks || []) {                  // named objects, placed as if they lie in the plane
            const q = onPlane(lm.x, lm.y), m = toScreen(cam, q.P);
            svg += `<circle cx="${m[0].toFixed(1)}" cy="${m[1].toFixed(1)}" r="9" fill="none" stroke="#eef1f3" stroke-width="1" opacity="${op}"/>`
                + `<text x="${(m[0] + 14).toFixed(1)}" y="${(m[1] + 4).toFixed(1)}" fill="#eef1f3" opacity="${op}">${lm.name} · ${fmt(Math.round(q.rho * KPC_LY / 100) * 100)} light-years from the centre</text>`;
        }
        for (const co of disc.companions || []) {
            const d = ray(co.x, co.y), a = toScreen(cam, scale(d, co.kpc - co.err)), b = toScreen(cam, scale(d, co.kpc + co.err)), m = toScreen(cam, scale(d, co.kpc));
            svg += `<line x1="${a[0].toFixed(1)}" y1="${a[1].toFixed(1)}" x2="${b[0].toFixed(1)}" y2="${b[1].toFixed(1)}" stroke="#eef1f3" stroke-width="1" opacity="${op}"/>`
                + `<circle cx="${m[0].toFixed(1)}" cy="${m[1].toFixed(1)}" r="4" fill="#eef1f3" opacity="${op}"/>`
                + `<text x="${(m[0] + 9).toFixed(1)}" y="${(m[1] + 4).toFixed(1)}" fill="#eef1f3" opacity="${op}">${co.name} · ${(co.kpc * KPC_LY / 1e6).toFixed(2)} million light-years, give or take ${fmt(co.err * KPC_LY / 1000)},000</text>`;
        }
    }
    $('arrows').setAttribute('viewBox', `0 0 ${cam.cw} ${cam.ch}`);
    $('arrows').innerHTML = svg;

    $('turn-label').textContent = `${cam.deg.toFixed(0)}° of ${disc.inclination.toFixed(0)}°`;
    $('moved').textContent = view.turn < 0.004 ? 'Seen from Earth: this is the photograph.'
        : view.turn > 0.996 ? `Face-on. To see it like this you would travel ${(cam.travel * KPC_LY / 1e6).toFixed(1)} million light-years. Every bit of light here is from the photograph, laid on the disc's plane.`
        : `Turned ${cam.deg.toFixed(0)}° towards face-on: a view from ${(cam.travel * KPC_LY / 1e6).toFixed(1)} million light-years away from here.`;
    canvas.dataset.turn = view.turn.toFixed(4);
}

/* ---------- page text ---------- */

const stretch = 1 / Math.cos(INC);
const depth = 2 * RMAX * Math.sin(INC);
const ring = disc.photo && disc.photo.ring;
const ringLong = ring ? (ring.long_kpc[0] + ring.long_kpc[1]) / 2 : 0;
document.title = `Turning ${data.title} — Cosmos Person`;
$('title').textContent = `${data.title}, turned to face us`;
$('back').href = `/photo/${encodeURIComponent(id)}/`;
$('lede').textContent = `We see this galaxy's disc tilted ${disc.inclination.toFixed(0)}° from face-on. Its tilt and direction are published, so the photograph can be laid on the disc's plane and turned. Nothing is added: every bit of light is the photograph's own.`;
$('numbers').textContent = `The far edge of the disc is about ${fmt(depth * KPC_LY / 1000)},000 light-years farther from us than the near edge, so its light is that much older. Face-on, each row of the photograph covers ${stretch.toFixed(1)} times more of the disc across its short axis than along its long one.`
    + (ring ? ` Measured in my photograph, the ring of young blue stars is ${ringLong.toFixed(1)} kiloparsecs out (published: ${ring.published_kpc}) and its proportions give a tilt of ${ring.tilt_if_round.toFixed(0)}° (published: ${disc.inclination.toFixed(0)}°).` : '');
const src = disc.sources;
$('method').innerHTML = [
    'Photographed: the light. Every point keeps the colour and brightness my camera recorded, and only moves along its own line of sight, so from Earth the view is the photograph itself.',
    `Measured: the distance, ${src.distance}.`,
    `Published: the tilt, ${src.inclination}; the direction of the long axis, ${src.pa}; the size, ${src.size}.`,
    ...(ring ? [`From my photograph, as a check on that plane: its ring of young blue stars lies ${ringLong.toFixed(1)} kiloparsecs out along the long axis (published: ${ring.published_kpc}) and ${ring.short_kpc.near_side.toFixed(1)} and ${ring.short_kpc.far_side.toFixed(1)} along the short one. A round ring with those proportions is tilted ${ring.tilt_if_round.toFixed(0)}° (published: ${disc.inclination.toFixed(0)}°). The photograph's light is elongated along ${disc.photo.pa.toFixed(0)}° east of north.`]
        : [`From my photograph, as a check on the direction: its light is elongated along ${disc.photo.pa.toFixed(0)}° east of north (published: ${disc.pa.toFixed(0)}°)${disc.photo.pa_reliable ? '' : '. The frame cuts the galaxy off, so this is a rough check'}.`]),
    `Assumed: everything shown lies in one flat, thin plane. ${src.flat[0].toUpperCase() + src.flat.slice(1)}.`,
    `Which side is nearer: ${src.near_side}.`,
    `Not in the plane, so smeared here: ${src.smeared || 'the central bulge (a ball of stars, which turns into a streak across the middle), dust lanes above and below the disc, and anything behind or in front of it'}.`,
    ...((disc.landmarks || []).length ? [`${disc.landmarks.map(m => m.name).join(' and ')} ${disc.landmarks.length > 1 ? 'are' : 'is'} marked where the photograph places ${disc.landmarks.length > 1 ? 'them' : 'it'} on the plane; how far above or below the plane ${disc.landmarks.length > 1 ? 'they sit' : 'it sits'} is not known.`] : []),
    ...(disc.companions || []).map(c => `${c.name} is lifted out of the plane and shown at its catalogued distance with a bar for how well that is known: ${c.note}.`),
    `Foreground stars with a measured distance (${fmt((data.starless || {}).stars_lifted || 0)} of them, all in our own galaxy) are removed away from the Earth view by blending neighbouring pixels; no generative tool is used. Fainter foreground stars remain and turn with the disc, which they are not part of.`,
    'The rows are the photograph\'s own rows across the disc\'s short axis. They are evenly spaced from Earth and spread apart as the disc turns: the wider apart, the less the photograph knows there.',
].map(t => `<li>${t.replace(/</g, '&lt;')}</li>`).join('');

/* ---------- controls ---------- */

const set = (v) => { view.turn = Math.max(0, Math.min(1, v)); $('turn').value = Math.round(view.turn * 100); draw(); };
$('turn').addEventListener('input', (e) => { view.turn = Number(e.target.value) / 100; draw(); });
let drag = null;
canvas.addEventListener('pointerdown', (e) => {
    drag = { y: e.clientY, turn: view.turn };
    canvas.classList.add('dragging');
    try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* the pointer is already gone */ }
});
canvas.addEventListener('pointermove', (e) => { if (drag) set(drag.turn + (drag.y - e.clientY) / (canvas.clientHeight * 0.6)); });
const release = () => { drag = null; canvas.classList.remove('dragging'); };
canvas.addEventListener('pointerup', release);
canvas.addEventListener('pointercancel', release);
window.addEventListener('keydown', (e) => {
    const k = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[e.key];
    if (!k || (e.target instanceof Element && e.target.matches('input'))) return;
    e.preventDefault();
    set(view.turn + k * 0.05);
});
$('earth').addEventListener('click', () => {
    if (reduced) { set(0); return; }
    const from = view.turn, t0 = performance.now();
    const tick = (now) => {
        const k = Math.min(1, (now - t0) / 700), e = 1 - Math.pow(1 - k, 3);
        view.turn = from * (1 - e); $('turn').value = Math.round(view.turn * 100);
        render();
        if (k < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
});
$('rows').addEventListener('change', (e) => { view.rows = e.target.checked; draw(); });
$('guides').addEventListener('change', (e) => { view.guides = e.target.checked; draw(); });
window.addEventListener('resize', draw);
window.discStudy = { view, draw, render, set };                    // for testing
draw();
