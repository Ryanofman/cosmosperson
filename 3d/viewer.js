/* Depth study, rung 2: the stars of one photograph at their measured distances.

   What is drawn, and where it comes from:
     - the photograph, unaltered, as a flat picture at the object's published distance;
     - every star the photograph recorded, matched to Gaia and placed along its own line of
       sight at its catalogued distance (tools/stars3d.py makes the table).
   Nothing is estimated here. The camera starts at Earth, where the view is the photograph
   itself, and may step a little sideways while still looking at the object. Scaling depth
   happens along each star's own line of sight, so it can never change the view from Earth.

   Plain WebGL2, no libraries. A tangent-plane plate solve is a pinhole camera at the
   observer, so pixel (x, y) maps to the ray (u, v, 1) with u, v = pixel offsets from the
   centre times the pixel scale in radians. */

const PC_LY = 3.26156;
const $ = (id) => document.getElementById(id);
const id = new URLSearchParams(location.search).get('id') || 'ghost-of-cassiopeia';
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
const fmt = (n) => Math.round(n).toLocaleString('en-US');
const ly = (pc) => pc * PC_LY;

function fail(msg) { $('lede').textContent = msg; $('panel').hidden = true; $('hint').hidden = true; }

let data, entry;
try {
    const [d, m] = await Promise.all([
        fetch(`/3d/data/${encodeURIComponent(id)}.json`).then(r => { if (!r.ok) throw new Error('no star table'); return r.json(); }),
        fetch('/gallery.json').then(r => r.json()),
    ]);
    data = d;
    entry = (m.images || []).find(e => e.id === id);
} catch (err) {
    fail('There is no depth study for this photo yet.');
    throw err;
}
if (data && data.disc && !new URLSearchParams(location.search).has('stars')) {       // a galaxy: its own view
    location.replace(`/3d/disc.html?id=${encodeURIComponent(id)}`);
    throw new Error('redirecting to the disc view');
}
if (!entry || !data.object) { fail('This photo has no published distance to place it at yet.'); throw new Error('no object distance'); }

const canvas = $('stage');
const gl = canvas.getContext('webgl2', { antialias: true, alpha: false });
if (!gl) { fail('This view needs WebGL 2, which this browser does not offer.'); throw new Error('no webgl2'); }

/* ---------- scene, in parsecs ---------- */

const W = data.image.width, H = data.image.height;
const S = data.image.pixscale * Math.PI / 648000;          // radians per photo pixel
const D = data.object.pc;                                   // the object's published distance
const halfW = W / 2 * S, halfH = H / 2 * S;                 // tangents of the half field
const maxStep = 0.45 * W * S * D;                           // farthest sideways step, parsecs
const maxAng = Math.asin(Math.min(0.5, maxStep / D));
const ray = (x, y) => {
    const u = (x - W / 2) * S, v = -(y - H / 2) * S, n = Math.hypot(u, v, 1);
    return [u / n, v / n, 1 / n];
};
const colour = (c) => {                                     // Gaia BP−RP colour to a display tint
    if (c == null) return [1, 1, 1];
    const t = Math.min(1, Math.max(0, (c + 0.2) / 2.4));
    return t < 0.3 ? [0.72 + 0.93 * t, 0.82 + 0.6 * t, 1] : [1, 1 - 0.37 * (t - 0.3), 1 - 0.71 * (t - 0.3)];
};

const placed = data.stars.filter(s => s[7] !== 0 && s[4] != null);
const measured = placed.filter(s => s[7] === 1);
const assisted = placed.filter(s => s[7] === 2);
const named = (data.named || []).map(n => ({ ...n, dir: ray(n.x, n.y) }));

const starBuf = new Float32Array((placed.length + named.length) * 9);
let o = 0;
const put = (dir, dist, mag, col, cls) => { starBuf.set([...dir, dist, mag, ...col, cls], o); o += 9; };
placed.forEach(s => put(ray(s[0], s[1]), s[4], s[2] ?? 17, colour(s[3]), s[7]));
named.forEach(n => put(n.dir, n.pc[0], n.g, colour(n.bp_rp), 1));

const barBuf = new Float32Array(measured.length * 8);
measured.forEach((s, i) => { const d = ray(s[0], s[1]); barBuf.set([...d, s[5], ...d, s[6]], i * 8); });

const quadBuf = new Float32Array([
    -halfW * D, halfH * D, D, 0, 1, halfW * D, halfH * D, D, 1, 1,
    -halfW * D, -halfH * D, D, 0, 0, halfW * D, -halfH * D, D, 1, 0,
]);

/* ---------- shaders ---------- */

const DEPTH = 'vec3 place(vec3 dir, float dist) { return dir * (uD * pow(max(dist, 0.5) / uD, uGamma)); }';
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

const pPhoto = program(
    'in vec3 aPos; in vec2 aUv; uniform mat4 uVP; out vec2 vUv; void main() { vUv = aUv; gl_Position = uVP * vec4(aPos, 1.0); }',
    'in vec2 vUv; uniform sampler2D uTex; uniform float uOpacity; out vec4 c; void main() { c = vec4(texture(uTex, vUv).rgb * uOpacity, 1.0); }');
const pStars = program(`
    in vec3 aDir; in float aDist; in float aMag; in vec3 aCol; in float aCls;
    uniform mat4 uVP; uniform float uD, uGamma, uPx, uFade, uShowM, uShowA;
    out vec3 vCol; out float vAlpha; out float vCls;
    ${DEPTH}
    void main() {
        gl_Position = uVP * vec4(place(aDir, aDist), 1.0);
        float size = clamp(6.0 * pow(10.0, -0.2 * (aMag - 10.0)), 1.6, 18.0);
        gl_PointSize = size * uPx;
        vAlpha = uFade * (aCls < 1.5 ? uShowM : uShowA) * clamp(0.4 + 0.2 * size, 0.4, 1.0);
        vCol = aCol; vCls = aCls;
    }`, `
    in vec3 vCol; in float vAlpha; in float vCls; out vec4 c;
    void main() {
        vec2 p = gl_PointCoord * 2.0 - 1.0; float r2 = dot(p, p);
        if (r2 > 1.0) discard;
        // measured: a soft solid point; model-assisted: a hollow ring
        float a = vCls < 1.5 ? exp(-r2 * 3.2) : smoothstep(0.3, 0.6, r2) * (1.0 - smoothstep(0.8, 1.0, r2)) * 0.7;
        c = vec4(vCol * a * vAlpha, a * vAlpha);
    }`);
const pBars = program(`
    in vec3 aDir; in float aDist; uniform mat4 uVP; uniform float uD, uGamma;
    ${DEPTH}
    void main() { gl_Position = uVP * vec4(place(aDir, aDist), 1.0); }`,
    'uniform float uAlpha; out vec4 c; void main() { c = vec4(vec3(0.49, 0.82, 0.78) * uAlpha, uAlpha); }');

const vao = (prog, buf, attrs, stride) => {
    const v = gl.createVertexArray();
    gl.bindVertexArray(v);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, buf, gl.STATIC_DRAW);
    let off = 0;
    for (const [name, size] of attrs) {
        const loc = gl.getAttribLocation(prog, name);
        if (loc >= 0) { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride * 4, off * 4); }
        off += size;
    }
    return v;
};
const vPhoto = vao(pPhoto, quadBuf, [['aPos', 3], ['aUv', 2]], 5);
const vStars = vao(pStars, starBuf, [['aDir', 3], ['aDist', 1], ['aMag', 1], ['aCol', 3], ['aCls', 1]], 9);
const vBars = vao(pBars, barBuf, [['aDir', 3], ['aDist', 1]], 4);

/* Cloud layers (rung 3). The photograph is split by soft masks into sheets: one per cloud
   with a published depth, and one for everything else. Each sheet is the photograph's own
   pixels times its mask, drawn additively, so stacked at one depth they add back up to the
   photograph. A sheet at distance z spans the same lines of sight as the photograph. */
const layers = data.layers && data.layers.clouds && data.layers.clouds.length ? data.layers : null;
const clouds = layers ? layers.clouds.map(c => ({ ...c, dir: ray(c.centroid[0], c.centroid[1]) })) : [];
const pLayer = program(
    'in vec2 aUv; uniform mat4 uVP; uniform vec2 uHalf; uniform float uZ; out vec2 vUv; void main() { vUv = aUv; gl_Position = uVP * vec4((aUv * 2.0 - 1.0) * uHalf * uZ, uZ, 1.0); }',
    `in vec2 vUv; uniform sampler2D uTex, uMask, uStar, uFill; uniform vec3 uPick;
     uniform float uRest, uWhole, uOpacity, uLift, uEvidence; out vec4 c;
     void main() {
        vec3 m = texture(uMask, vUv).rgb;
        float w = uWhole > 0.5 ? 1.0 : (uRest > 0.5 ? 1.0 - min(1.0, m.r + m.g + m.b) : dot(m, uPick));
        // away from Earth the measured stars fade off the picture as their points fade in
        vec3 col = mix(texture(uTex, vUv).rgb, texture(uStar, vUv).rgb, uLift);
        col += vec3(0.49, 0.82, 0.78) * texture(uFill, vUv).r * uEvidence * 0.7;      // the replaced pixels, on request
        c = vec4(col * w * uOpacity, 1.0);
     }`);
const vLayer = vao(pLayer, new Float32Array([0, 1, 1, 1, 0, 0, 1, 0]), [['aUv', 2]], 2);
/* The starless picture: the photograph with its measured stars lifted off (tools/stars3d.py),
   and the mask of the pixels that were replaced. Used only away from the Earth view. */
const loadTexture = (src, mip, done) => {
    const t = gl.createTexture(), img = new Image();
    img.onload = () => {
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img);
        if (mip) gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mip ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        done();
        draw();
    };
    img.src = '/' + src;
    return t;
};
let starReady = false, fillReady = false;
const starTex = data.starless ? loadTexture(data.starless.src, true, () => { starReady = true; }) : null;
const fillTex = data.starless ? loadTexture(data.starless.mask, false, () => { fillReady = true; }) : null;

const maskTex = gl.createTexture();
let maskReady = false;
if (layers) {
    const img = new Image();
    img.onload = () => {
        gl.bindTexture(gl.TEXTURE_2D, maskTex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        maskReady = true;
        draw();
    };
    img.src = '/' + layers.mask;
}

/* ---------- the photograph ---------- */

const tex = gl.createTexture();
let photoReady = false;
{
    const cap = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), 3200);
    const jpgs = ((entry.sources && entry.sources.jpg) || []).filter(s => Math.max(s.w, s.h) <= cap);
    const img = new Image();
    img.onload = () => {
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        photoReady = true;
        draw();
    };
    img.src = '/' + (jpgs.length ? jpgs[jpgs.length - 1].src : entry.original);
}

/* ---------- camera ---------- */

const view = { yaw: 0, pitch: 0, gamma: 1, showM: true, showA: false, bars: false, layers: !!layers, nebX: 1, lift: !!data.starless, evidence: false };
const cloudZ = (c) => D + c.los_pc * view.nebX;          // a cloud's distance from Earth, parsecs
const mul = (a, b) => {
    const r = new Float32Array(16);
    for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) {
        r[j * 4 + i] = a[i] * b[j * 4] + a[4 + i] * b[j * 4 + 1] + a[8 + i] * b[j * 4 + 2] + a[12 + i] * b[j * 4 + 3];
    }
    return r;
};
function camera() {
    const cw = canvas.clientWidth, ch = canvas.clientHeight, aspect = cw / ch;
    // the whole photograph fits the window with a little air round it
    const tanY = 1.08 * (aspect >= W / H ? halfH : halfW / aspect);
    const near = 0.05, far = 2e5;
    const proj = new Float32Array([1 / (tanY * aspect), 0, 0, 0, 0, 1 / tanY, 0, 0,
        0, 0, (far + near) / (far - near), 1, 0, 0, -2 * far * near / (far - near), 0]);      // +z forward
    const cy = Math.cos(view.yaw), sy = Math.sin(view.yaw), cp = Math.cos(view.pitch), sp = Math.sin(view.pitch);
    const eye = [-D * sy * cp, -D * sp, D - D * cy * cp];        // on a sphere round the object; Earth at 0,0,0
    const f = [sy * cp, sp, cy * cp];                             // looking at the object
    const r = [cy, 0, -sy];
    const u = [f[1] * r[2] - f[2] * r[1], f[2] * r[0] - f[0] * r[2], f[0] * r[1] - f[1] * r[0]];
    const dot = (a) => -(a[0] * eye[0] + a[1] * eye[1] + a[2] * eye[2]);
    const look = new Float32Array([r[0], u[0], f[0], 0, r[1], u[1], f[1], 0, r[2], u[2], f[2], 0, dot(r), dot(u), dot(f), 1]);
    return { vp: mul(proj, look), step: Math.hypot(eye[0], eye[1], eye[2]), eye, cw, ch, perPx: cw * S / (2 * tanY * aspect) };
}

/* ---------- drawing ---------- */

let queued = false;
function draw() { if (!queued) { queued = true; requestAnimationFrame(render); } }

function render() {
    queued = false;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const cam = camera();
    // From Earth the view is the photograph alone; the measured points take over as you step away
    const t = Math.min(1, cam.step / (0.1 * maxStep));

    // At Earth the photograph itself is drawn, whole. Away from Earth it is drawn as its sheets.
    const away = photoReady && t > 0;
    const layered = away && maskReady && view.layers;
    canvas.dataset.layered = layered ? '1' : '0';
    if (photoReady && !away) {
        gl.disable(gl.BLEND);
        gl.useProgram(pPhoto);
        gl.uniformMatrix4fv(U(pPhoto, 'uVP'), false, cam.vp);
        gl.uniform1f(U(pPhoto, 'uOpacity'), 1 - 0.55 * t);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.bindVertexArray(vPhoto);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    if (away) {
        gl.useProgram(pLayer);
        gl.uniformMatrix4fv(U(pLayer, 'uVP'), false, cam.vp);
        gl.uniform2f(U(pLayer, 'uHalf'), halfW, halfH);
        const lifting = view.lift && view.showM && starReady;      // only lift stars that are drawn as points
        [[1, maskReady ? maskTex : tex], [2, lifting ? starTex : tex], [3, fillReady ? fillTex : tex], [0, tex]].forEach(([unit, texture]) => {
            gl.activeTexture(gl.TEXTURE0 + unit);
            gl.bindTexture(gl.TEXTURE_2D, texture);
        });
        gl.uniform1i(U(pLayer, 'uTex'), 0);
        gl.uniform1i(U(pLayer, 'uMask'), 1);
        gl.uniform1i(U(pLayer, 'uStar'), 2);
        gl.uniform1i(U(pLayer, 'uFill'), 3);
        gl.uniform1f(U(pLayer, 'uLift'), lifting ? t : 0);
        gl.uniform1f(U(pLayer, 'uEvidence'), view.evidence && lifting && fillReady ? t : 0);
        gl.bindVertexArray(vLayer);
        const sheet = (z, pick, rest, whole, opacity) => {
            gl.uniform1f(U(pLayer, 'uZ'), z);
            gl.uniform3fv(U(pLayer, 'uPick'), pick);
            gl.uniform1f(U(pLayer, 'uRest'), rest);
            gl.uniform1f(U(pLayer, 'uWhole'), whole);
            gl.uniform1f(U(pLayer, 'uOpacity'), opacity);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        };
        if (layered) {
            sheet(D, [0, 0, 0], 1, 0, 1 - 0.55 * t);               // everything without a published depth
            clouds.forEach((c, i) => sheet(cloudZ(c), [i === 0 ? 1 : 0, i === 1 ? 1 : 0, i === 2 ? 1 : 0], 0, 0, 1));
        } else {
            sheet(D, [0, 0, 0], 0, 1, 1 - 0.55 * t);               // the whole picture as one flat sheet
        }
    }
    if (view.bars && view.showM && t > 0) {
        gl.useProgram(pBars);
        gl.uniformMatrix4fv(U(pBars, 'uVP'), false, cam.vp);
        gl.uniform1f(U(pBars, 'uD'), D);
        gl.uniform1f(U(pBars, 'uGamma'), view.gamma);
        gl.uniform1f(U(pBars, 'uAlpha'), 0.3 * t);
        gl.bindVertexArray(vBars);
        gl.drawArrays(gl.LINES, 0, measured.length * 2);
    }
    if (t > 0) {
        gl.useProgram(pStars);
        gl.uniformMatrix4fv(U(pStars, 'uVP'), false, cam.vp);
        gl.uniform1f(U(pStars, 'uD'), D);
        gl.uniform1f(U(pStars, 'uGamma'), view.gamma);
        gl.uniform1f(U(pStars, 'uPx'), dpr * Math.max(0.8, canvas.clientHeight / 900));
        gl.uniform1f(U(pStars, 'uFade'), t);
        gl.uniform1f(U(pStars, 'uShowM'), view.showM ? 1 : 0);
        gl.uniform1f(U(pStars, 'uShowA'), view.showA ? 1 : 0);
        gl.bindVertexArray(vStars);
        gl.drawArrays(gl.POINTS, 0, placed.length + named.length);
    }

    // labels for the named stars follow their points
    named.forEach((n, i) => {
        const r = D * Math.pow(n.pc[0] / D, view.gamma), p = [n.dir[0] * r, n.dir[1] * r, n.dir[2] * r];
        const m = cam.vp, cw = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
        const x = (m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12]) / cw, y = (m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]) / cw;
        const el = labelEls[i];
        el.style.display = cw > 0 && Math.abs(x) < 1.05 && Math.abs(y) < 1.05 ? '' : 'none';
        el.style.left = ((x + 1) / 2 * cam.cw).toFixed(1) + 'px';
        el.style.top = ((1 - y) / 2 * cam.ch).toFixed(1) + 'px';
    });

    // cloud labels sit just under each cloud, on its sheet
    clouds.forEach((c, i) => {
        const z = cloudZ(c), p = [c.dir[0] * z / c.dir[2], c.dir[1] * z / c.dir[2], z];
        const m = cam.vp, cw = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
        const x = (m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12]) / cw, y = (m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]) / cw;
        const el = cloudEls[i], radius = Math.sqrt(c.share_of_frame * W * H / Math.PI) * cam.perPx;
        el.style.display = layered && cw > 0 ? '' : 'none';
        el.style.left = ((x + 1) / 2 * cam.cw).toFixed(1) + 'px';
        el.style.top = ((1 - y) / 2 * cam.ch + radius * 1.5 + 6).toFixed(1) + 'px';
    });

    const stepLy = ly(cam.step);
    $('moved').textContent = stepLy < 0.05
        ? 'Viewed from Earth: this is the photograph.'
        : `You have stepped ${stepLy.toFixed(1)} light-years to the side. The flat picture is the photograph; the points are its stars where Gaia measured them.`;
    canvas.dataset.step = stepLy.toFixed(3);
}

/* ---------- page text ---------- */

document.title = `${data.title}: depth study — Cosmos Person`;
$('title').textContent = data.title;
$('back').href = `/photo/${encodeURIComponent(id)}/`;
$('lede').textContent = layers
    ? `Every point is a star in this photograph, at the distance Gaia measured for it. ${clouds.map(c => c.name).join(' and ')} sit at their published depths; the rest of the nebula stays a flat picture.`
    : 'Every point is a star in this photograph, at the distance Gaia measured for it. The nebula itself stays a flat picture: its shape in depth is not modelled here.';
$('n-measured').textContent = `(${fmt(measured.length)})`;
$('n-assisted').textContent = `(${fmt(assisted.length)})`;

const labelEls = named.map(n => {
    const el = document.createElement('div');
    el.className = 'd-label';
    el.innerHTML = `${n.name}<small>${fmt(ly(n.pc[0]))} light-years · ${n.source.split(' (')[0]}</small>`;
    $('labels').appendChild(el);
    return el;
});

const side = (c) => `about ${fmt(ly(Math.abs(c.los_pc)))} light-years ${c.los_pc > 0 ? 'behind' : 'in front of'} ${layers.reference}`;
const cloudEls = clouds.map(c => {
    const el = document.createElement('div');
    el.className = 'd-label cloud';
    el.innerHTML = `${c.name}<small>${side(c)}</small>`;
    $('labels').appendChild(el);
    return el;
});

if (layers) {   // the published layout seen from the side, to scale: Earth far off to the left
    ['layers-row', 'nebx-row', 'side-fig'].forEach(i => { $(i).hidden = false; });
    const los = clouds.flatMap(c => c.los_range), lo = Math.min(...los, 0) - 1.2, hi = Math.max(...los, 0) + 1.2;
    const x0 = 10, x1 = 290, k = (x1 - x0) / (hi - lo), base = 78;
    const X = (v) => x0 + (v - lo) * k, Y = (v) => base - v * k;
    let svg = `<line x1="${x0}" y1="${base}" x2="${x1}" y2="${base}" stroke="rgba(255,255,255,0.25)"/>`
        + `<text x="${x0}" y="${base + 12}">← to Earth, ${fmt(ly(D))} light-years</text><text x="${x1}" y="${base + 12}" text-anchor="end">farther →</text>`
        + `<circle cx="${X(0).toFixed(1)}" cy="${base}" r="3.2" fill="#fff"/><text x="${X(0).toFixed(1)}" y="${base + 22}" text-anchor="middle" style="fill:#eef1f3">${layers.reference}</text>`;
    clouds.forEach(c => {
        const y = Y(c.projected_pc || 1), xa = X(c.los_range[0]), xb = X(c.los_range[1]), xm = X(c.los_pc);
        svg += `<line x1="${X(0).toFixed(1)}" y1="${base}" x2="${xm.toFixed(1)}" y2="${y.toFixed(1)}" stroke="rgba(124,209,200,0.45)" stroke-dasharray="2 2"/>`
            + `<line x1="${xa.toFixed(1)}" y1="${y.toFixed(1)}" x2="${xb.toFixed(1)}" y2="${y.toFixed(1)}" stroke="#7cd1c8" stroke-width="5" stroke-linecap="round"/>`
            + `<text x="${xm.toFixed(1)}" y="${(y - 8).toFixed(1)}" text-anchor="middle" style="fill:#eef1f3">${c.name}</text>`;
    });
    $('side').innerHTML = svg;
    $('side-note').textContent = clouds.map(c => `${c.name} is ${side(c)} (${c.true_pc.map(v => ly(v).toFixed(1)).join(' to ')} light-years from the star in all)`).join('; ')
        + '. Side by side in the photograph, they are about ' + fmt(ly(Math.max(...clouds.map(c => c.los_pc)) - Math.min(...clouds.map(c => c.los_pc)))) + ' light-years apart in depth.';
    clouds.filter(c => data.shapes && data.shapes[c.id]).forEach(c => {
        const a = document.createElement('a');
        a.className = 'd-link';
        a.href = `/3d/shapes.html?id=${encodeURIComponent(id)}&cloud=${encodeURIComponent(c.id)}`;
        a.textContent = `See ${data.shapes[c.id].n} possible shapes of ${c.name} →`;
        $('side-fig').appendChild(a);
    });
}

{   // where the stars are: a histogram on a logarithmic distance axis, in light-years
    const lo = 1.5, hi = 4.5, bins = 30, x0 = 8, x1 = 292, y0 = 92, top = 14;
    const count = (list) => { const c = new Array(bins).fill(0); list.forEach(s => { const b = Math.floor((Math.log10(ly(s[4])) - lo) / (hi - lo) * bins); if (b >= 0 && b < bins) c[b]++; }); return c; };
    const cm = count(measured), ca = count(assisted), peak = Math.max(...cm.map((v, i) => v + ca[i]), 1);
    const X = (v) => x0 + (Math.log10(v) - lo) / (hi - lo) * (x1 - x0), bw = (x1 - x0) / bins;
    let svg = '';
    cm.forEach((v, i) => {
        const hm = v / peak * (y0 - top), ha = ca[i] / peak * (y0 - top), x = x0 + i * bw;
        if (hm > 0) svg += `<rect x="${x.toFixed(1)}" y="${(y0 - hm).toFixed(1)}" width="${(bw - 1).toFixed(1)}" height="${hm.toFixed(1)}" fill="#7cd1c8"/>`;
        if (ha > 0) svg += `<rect x="${x.toFixed(1)}" y="${(y0 - hm - ha).toFixed(1)}" width="${(bw - 1).toFixed(1)}" height="${ha.toFixed(1)}" fill="rgba(255,255,255,0.22)"/>`;
    });
    svg += `<line x1="${x0}" y1="${y0}" x2="${x1}" y2="${y0}" stroke="rgba(255,255,255,0.25)"/>`;
    [100, 1000, 10000].forEach(v => { svg += `<text x="${X(v).toFixed(1)}" y="${y0 + 11}" text-anchor="middle">${fmt(v)}</text>`; });
    svg += `<text x="${x1}" y="${y0 + 22}" text-anchor="end">light-years from Earth (each step is ten times farther)</text>`;
    const xd = X(ly(D));
    svg += `<line x1="${xd.toFixed(1)}" y1="${top - 6}" x2="${xd.toFixed(1)}" y2="${y0}" stroke="#fff" stroke-dasharray="2 2"/><text x="${(xd + 4).toFixed(1)}" y="${top - 1}" fill="#fff" style="fill:#eef1f3">the nebula</text>`;
    $('hist').innerHTML = svg;

    const front = measured.filter(s => s[6] < D).length, behind = measured.filter(s => s[5] > D).length, unclear = measured.length - front - behind;
    const sorted = measured.map(s => s[4]).sort((a, b) => a - b), median = sorted[sorted.length >> 1];
    $('count').textContent = `${fmt(front)} of the ${fmt(measured.length)} measured stars are in front of the nebula and ${fmt(behind)} are behind it`
        + (unclear ? `; ${fmt(unclear)} are too close to call` : '') + `. Half of them lie beyond ${fmt(ly(median))} light-years.`;
}

$('method').innerHTML = [
    'The picture is my photograph, unaltered. From Earth the view is the photograph itself.',
    `Each point is a star the photograph recorded, matched to the ${data.catalogue.stars.split(' (')[0]} catalogue and placed at its catalogued distance (${data.catalogue.distances.split(':')[0]}).`,
    `Solid points (${fmt(measured.length)}) have a parallax measured to 5 times its error or better. Hollow points (${fmt(assisted.length)}, off by default) have weaker measurements, so their distances lean on a model of the Galaxy.`,
    `${fmt(data.counts.unplaced)} recorded stars have no usable distance and are left out. ${fmt(data.counts.not_recorded_in_photo)} catalogue stars in the field were too faint for the photograph and are not shown.`,
    `The nebula is drawn flat at ${fmt(ly(D))} light-years: ${data.object.source}.`,
    ...(layers ? [
        `The clouds' order and distances follow published work (${layers.source}): ${clouds.map(c => `${c.name} ${side(c)}`).join(', ')}.`,
        `Which pixels count as each cloud is my rule, not a measurement: ${clouds[0].rule}.`,
        'Each cloud is drawn as one flat sheet. Its own thickness and tilt are not known, and the gap that opens behind it is left empty: nothing is invented to fill it.',
    ] : []),
    ...(data.starless ? [
        `Away from Earth, the ${fmt(data.starless.stars_lifted)} measured stars are lifted off the picture so each appears once, at its own distance. Their pixels (${(data.starless.pixels_replaced * 100).toFixed(0)}% of the picture) are replaced by a smooth blend of the pixels around them; no AI or other generative tool is used, and a switch shows exactly which pixels. Stars without a measured distance stay on the picture.`,
    ] : ['Stars in the picture are part of the photograph and stay on it; the points show where those stars really are.']),
    'Stars and sheets only ever move along their own lines of sight, so no setting can change the view from Earth.',
    'Nothing in this view is estimated by AI.',
].map(t => `<li>${t.replace(/</g, '&lt;')}</li>`).join('');

/* ---------- controls ---------- */

const clamp = (v) => Math.max(-maxAng, Math.min(maxAng, v));
let drag = null;
canvas.addEventListener('pointerdown', (e) => {
    drag = { x: e.clientX, y: e.clientY, yaw: view.yaw, pitch: view.pitch };
    canvas.classList.add('dragging');
    try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* the pointer is already gone */ }
});
canvas.addEventListener('pointermove', (e) => {
    if (!drag) return;
    view.yaw = clamp(drag.yaw + (e.clientX - drag.x) / canvas.clientWidth * 2.4 * maxAng);
    view.pitch = clamp(drag.pitch - (e.clientY - drag.y) / canvas.clientWidth * 2.4 * maxAng);
    draw();
});
const release = () => { drag = null; canvas.classList.remove('dragging'); };
canvas.addEventListener('pointerup', release);
canvas.addEventListener('pointercancel', release);
window.addEventListener('keydown', (e) => {
    const k = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[e.key];
    if (!k || (e.target instanceof Element && e.target.matches('input'))) return;
    e.preventDefault();
    view.yaw = clamp(view.yaw + k[0] * maxAng / 8);
    view.pitch = clamp(view.pitch + k[1] * maxAng / 8);
    draw();
});
$('earth').addEventListener('click', () => {
    if (reduced) { view.yaw = view.pitch = 0; draw(); return; }
    const from = { yaw: view.yaw, pitch: view.pitch }, t0 = performance.now();
    const tick = (now) => {
        const k = Math.min(1, (now - t0) / 450), e = 1 - Math.pow(1 - k, 3);
        view.yaw = from.yaw * (1 - e); view.pitch = from.pitch * (1 - e);
        render();
        if (k < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
});
$('show-measured').addEventListener('change', (e) => { view.showM = e.target.checked; draw(); });
$('show-assisted').addEventListener('change', (e) => { view.showA = e.target.checked; draw(); });
$('show-bars').addEventListener('change', (e) => { view.bars = e.target.checked; draw(); });
if (data.starless) { $('lift-row').hidden = false; $('evidence-row').hidden = false; }
$('lift').addEventListener('change', (e) => { view.lift = e.target.checked; draw(); });
$('evidence').addEventListener('change', (e) => { view.evidence = e.target.checked; draw(); });
$('show-layers').addEventListener('change', (e) => { view.layers = e.target.checked; draw(); });
$('nebx').addEventListener('input', (e) => {
    view.nebX = Number(e.target.value);
    $('nebx-label').textContent = view.nebX === 1 ? 'true scale' : `stretched ×${view.nebX} (my choice, so it can be seen)`;
    draw();
});
$('depth').addEventListener('input', (e) => {
    view.gamma = Number(e.target.value) / 100;
    $('depth-label').textContent = view.gamma >= 0.995 ? 'true scale'
        : view.gamma <= 0.005 ? 'flat: no depth'
        : `compressed: 10× farther is drawn ${Math.pow(10, view.gamma).toFixed(1)}× farther`;
    draw();
});
window.addEventListener('resize', draw);
window.depthStudy = { view, draw, render, maxAng, counts: { measured: measured.length, assisted: assisted.length } };   // for testing
draw();
