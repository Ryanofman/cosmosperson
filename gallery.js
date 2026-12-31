/* ============================================================
   Cosmos Person — gallery page (index.html)
   Consumes gallery.json (schema v3, written by tools/build.py and the admin).
   Renders the hero, the filter/sort/search controls, the grid, and opens the
   viewer (viewer.js) over the grid with real /photo/<id>/ URLs.
   ============================================================ */

import { createViewer, loadManifest, integrationLabel, formatDate, srcsetOf, formatRA, formatDec } from '/viewer.js';

const CATEGORY_LABELS = {
    'nebulae': 'Nebulae',
    'galaxies': 'Galaxies',
    'star-clusters': 'Star Clusters',
    'solar-system': 'Solar System',
    'wide-field': 'Wide Field'
};

const FACETS = {
    category: { param: 'c', label: 'Type', value: e => e.category || 'nebulae', display: v => CATEGORY_LABELS[v] || v },
    palette: { param: 'palette', label: 'Palette', value: e => e.palette || '', display: v => v },
    constellation: { param: 'con', label: 'Constellation', value: e => e.constellation || '', display: v => v },
    year: { param: 'year', label: 'Year', value: e => e.year || '', display: v => v },
    type: { param: 'type', label: 'Object', value: e => e.type || '', display: v => v }
};

const SORTS = {
    curated: { label: 'Curated order', fn: null },
    newest: { label: 'Newest first', fn: (a, b) => (b.date || b.year || '').localeCompare(a.date || a.year || '') },
    integration: { label: 'Most integration', fn: (a, b) => (b.integration_seconds || 0) - (a.integration_seconds || 0) },
    title: { label: 'Title A–Z', fn: (a, b) => a.title.localeCompare(b.title) }
};

const GRID_SIZES = '(max-width: 720px) 100vw, (max-width: 1100px) 50vw, 40vw';

const $ = (id) => document.getElementById(id);

let settings = {};
let all = [];          // visible photos, curated order
let shown = [];        // after filters and sort
let viewer = null;
const filters = { category: 'all', palette: '', constellation: '', year: '', type: '', q: '', sort: 'curated' };

document.addEventListener('DOMContentLoaded', init);

async function init() {
    $('year').textContent = new Date().getFullYear();
    setupHeader();

    let manifest;
    try {
        manifest = await loadManifest();
    } catch (err) {
        console.error('Failed to load gallery manifest', err);
        $('grid').innerHTML = '<p class="grid-empty">The photos couldn’t load. Give it a refresh.</p>';
        finishLoading();
        return;
    }

    settings = manifest.settings || {};
    // Photos whose web versions have not been built yet (an upload published minutes
    // ago) are skipped until the build commits them.
    all = (manifest.images || []).filter(img => img.visible !== false && img.sources && img.sources.jpg && img.sources.jpg.length);

    applySiteSettings();
    renderHero();
    readURL();
    renderControls();
    applyFilters({ replaceUrl: false });
    finishLoading();
    openFromLegacyHash();

    if (location.hash === '#gallery') {
        setTimeout(() => {
            if (window.scrollY < 100) {
                const root = document.documentElement;
                root.style.scrollBehavior = 'auto';
                $('gallery').scrollIntoView();
                root.style.scrollBehavior = '';
            }
        }, 150);
    }
}

function finishLoading() {
    const el = $('page-loading');
    el.classList.add('done');
    setTimeout(() => el.remove(), 800);
}

/* ---------- Settings ---------- */

function applySiteSettings() {
    const grid = settings.grid || {};
    const theme = settings.theme || {};
    const site = settings.site || {};
    const root = document.documentElement;
    if (theme.accent) {
        root.style.setProperty('--accent', theme.accent);
        root.style.setProperty('--accent-dim', theme.accent + '59');
        root.style.setProperty('--accent-faint', theme.accent + '1f');
    }
    const g = $('grid');
    if (grid.row_height) g.style.setProperty('--row-h-base', grid.row_height + 'px');
    if (grid.gutter !== undefined) g.style.setProperty('--gutter', grid.gutter + 'px');
    g.className = 'grid ' + (['justified', 'masonry', 'uniform'].includes(grid.style) ? grid.style : 'justified')
        + ' captions-' + (['always', 'hover', 'none'].includes(grid.captions) ? grid.captions : 'hover');

    if (site.tagline) $('hero-kicker').textContent = site.tagline;
    if (site.lede) $('hero-sub').textContent = site.lede;
    if (site.statement) $('statement-text').textContent = site.statement;
}

/* ---------- Header ---------- */

function setupHeader() {
    const header = $('site-header');
    const onScroll = () => header.classList.toggle('scrolled', window.scrollY > 24);
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
}

/* ---------- Hero ---------- */

function heroConfig() {
    const base = typeof settings.hero === 'string' ? { id: settings.hero } : (settings.hero || {});
    const hero = Object.assign({}, base);
    // Try a different hero from the address bar without publishing anything, e.g.
    //   /?hero=lagoon&fit=frame&focal=0.5,0.35&height=70&text=bottom&scrim=0.6&version=starless
    const p = new URLSearchParams(location.search);
    if (p.get('hero')) hero.id = p.get('hero');
    if (p.get('fit')) hero.fit = p.get('fit');
    if (p.get('text')) hero.text = p.get('text');
    if (p.get('version')) hero.version = p.get('version');
    if (p.get('height')) hero.height = +p.get('height');
    if (p.get('scrim')) hero.scrim = +p.get('scrim');
    if (p.get('focal')) {
        const f = p.get('focal').split(',').map(Number);
        if (f.length === 2 && f.every(n => !isNaN(n))) hero.focal = f;
    }
    if (p.get('motion')) hero.motion = p.get('motion') !== '0';
    if (p.get('anchor') === '0') hero.anchor = null;
    // Experiments: /?edge=0 (hard side edges) … edge=20 (wide fade); bottom=none|short|long;
    // reveal=instant|quick|fade; frame=none|line|glow
    if (p.get('edge') !== null) hero.edge_fade = +p.get('edge');
    if (p.get('bottom')) hero.bottom_fade = p.get('bottom');
    if (p.get('reveal')) hero.reveal = p.get('reveal');
    if (p.get('frame')) hero.frame = p.get('frame');
    return hero;
}

function renderHero() {
    const hero = heroConfig();
    const entry = all.find(i => i.id === hero.id) || all[0];
    if (!entry) return;

    const section = $('hero');
    const media = $('hero-media');
    const version = (entry.versions || []).find(v => v.id === hero.version && v.sources && v.sources.jpg && v.sources.jpg.length);
    const sources = version ? version.sources : entry.sources;
    const w = version ? version.width : entry.width;
    const h = version ? version.height : entry.height;

    const fit = ['frame', 'condensed'].includes(hero.fit) ? hero.fit : 'cover';
    const text = ['center', 'bottom', 'below'].includes(hero.text) ? hero.text : 'center';
    section.classList.remove('hero-cover', 'hero-frame', 'hero-condensed', 'text-center', 'text-bottom', 'text-below', 'no-motion', 'no-credit',
        'bottom-none', 'bottom-short', 'bottom-long', 'reveal-fade', 'reveal-quick', 'reveal-instant', 'frame-none', 'frame-line', 'frame-glow', 'edge-none');
    section.classList.add('hero-' + fit, 'text-' + text);
    // How the frame meets the black around it, and how it appears on load
    const edge = Math.max(0, Math.min(30, hero.edge_fade === undefined || hero.edge_fade === null || isNaN(+hero.edge_fade) ? 9 : +hero.edge_fade));
    section.style.setProperty('--hero-edge', edge + '%');
    section.classList.toggle('edge-none', edge === 0);   // a zero-width mask would hide the image; use none
    section.classList.add('bottom-' + (['none', 'short', 'long'].includes(hero.bottom_fade) ? hero.bottom_fade : 'short'));
    section.classList.add('reveal-' + (['fade', 'quick', 'instant'].includes(hero.reveal) ? hero.reveal : 'fade'));
    section.classList.add('frame-' + (['none', 'line', 'glow'].includes(hero.frame) ? hero.frame : 'none'));
    if (hero.motion === false) section.classList.add('no-motion');
    if (hero.credit === false) section.classList.add('no-credit');
    const clampVh = (v, fallback) => Math.min(100, Math.max(30, Number(v) || fallback));
    const vh = clampVh(hero.height, 88);
    section.style.setProperty('--hero-h', vh + 'vh');
    section.style.setProperty('--hero-hm', clampVh(hero.height_mobile, Math.min(vh, 78)) + 'vh');
    section.style.setProperty('--hero-ar', `${w} / ${h}`);
    const scrim = hero.scrim === undefined || hero.scrim === null ? 1 : Number(hero.scrim);
    section.style.setProperty('--hero-scrim', String(Math.max(0, Math.min(1.5, isNaN(scrim) ? 1 : scrim))));

    media.replaceChildren();
    const condensedFit = fit === 'condensed';
    media.style.backgroundColor = condensedFit ? '' : (entry.color || '');
    media.style.backgroundImage = condensedFit ? 'none' : `url("${entry.placeholder}")`;
    media.style.backgroundSize = 'cover';
    media.style.backgroundPosition = 'center';
    const focal = (hero.focal && hero.focal.length === 2) ? hero.focal : [0.5, 0.5];
    const focalMobile = (hero.focal_mobile && hero.focal_mobile.length === 2) ? hero.focal_mobile : focal;

    const jpg = sources.jpg;
    const avif = sources.avif || [];
    // In cover mode a tall image is scaled to the band's height, so the width the
    // browser must fetch is the band height times the aspect ratio, not the viewport width.
    const bandH = fit === 'cover' ? Math.round(innerHeight * vh / 100) : innerWidth / (w / h);
    const needPx = Math.ceil(Math.max(innerWidth, bandH * (w / h)));
    const sizes = `${needPx}px`;
    const picture = document.createElement('picture');
    if (avif.length) {
        const s = document.createElement('source');
        s.type = 'image/avif';
        s.srcset = srcsetOf(avif);
        s.sizes = sizes;
        picture.appendChild(s);
    }
    const img = new Image();
    img.alt = '';
    img.srcset = srcsetOf(jpg);
    img.sizes = sizes;
    if (condensedFit) {
        // The frame shows its blurry placeholder the instant the page paints, then the real image
        img.style.backgroundImage = `url("${entry.placeholder}")`;
        img.style.backgroundSize = 'cover';
        img.style.backgroundColor = entry.color || '';
    }
    img.src = '/' + encodeURI(jpg[jpg.length - 1].src);
    img.fetchPriority = 'high';
    img.decoding = 'async';
    img.style.setProperty('--focal', `${focal[0] * 100}% ${focal[1] * 100}%`);
    img.style.setProperty('--focal-m', `${focalMobile[0] * 100}% ${focalMobile[1] * 100}%`);
    img.addEventListener('load', () => img.classList.add('loaded'));
    picture.appendChild(img);
    media.appendChild(picture);

    // Anchored hero: a chosen point of the image (settings.hero.anchor.point, as
    // fractions of the image) always lands a small gap below the hero's buttons,
    // whatever the screen size or the length of the text. The image is scaled
    // just enough to still fill the band, so the rule holds instead of the crop.
    const anchor = hero.anchor && Array.isArray(hero.anchor.point) && hero.anchor.point.length === 2 ? hero.anchor : null;
    const condensed = fit === 'condensed';
    section.classList.toggle('hero-anchored', !!anchor);
    const content = section.querySelector('.hero-content');
    section.style.height = '';
    // Two placements are computed in JS rather than CSS:
    //  - anchored: the title block stays centred in the band; a chosen point of the image
    //    (settings.hero.anchor.point) lands a small gap below the buttons with the rest of
    //    the sign kept visible, and the band is exactly as tall as that needs;
    //  - condensed: the frame keeps its own shape, centred, only a little wider than the
    //    title, with the page's black around it, so a tall frame is not blown up on a
    //    wide screen. Both re-run when the text or the screen changes.
    if (anchor || condensed) {
        const clamp01 = (v) => Math.min(1, Math.max(0, Number(v) || 0));
        const a = anchor || {};
        const ax = anchor ? clamp01(a.point[0]) : 0.5, ay = anchor ? clamp01(a.point[1]) : 0.5;
        const tx = a.x === undefined || a.x === null ? 0.5 : clamp01(a.x);          // where the point sits across the band
        const gap = a.gap === undefined || a.gap === null ? 24 : Number(a.gap);
        const extent = anchor ? clamp01(a.extent) : 0;                               // image below the point that must stay visible
        const margin = a.margin === undefined || a.margin === null ? 24 : Number(a.margin);
        const sidePad = a.side_pad === undefined || a.side_pad === null ? 40 : Number(a.side_pad);  // condensed: beyond the title, each side
        const headerH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--header-h')) || 72;
        const title = section.querySelector('.hero-title');
        const configuredH = () => {
            section.style.height = '';
            return media.clientHeight;
        };
        const layout = () => {
            const W = media.clientWidth;
            let H = configuredH();
            if (!W || !H || !content) return;
            const kids = [...content.children];
            const first = kids[0], last = section.querySelector(a.below || '.hero-actions') || kids[kids.length - 1];
            const blockH = first && last ? last.getBoundingClientRect().bottom - first.getBoundingClientRect().top : 0;
            let s;
            if (condensed) {
                const titleW = title ? title.getBoundingClientRect().width : 0;
                s = titleW ? Math.min(W, titleW + 2 * sidePad) / w : W / w;      // reaches past the title
            } else {
                s = W / w;                                                      // cover the width
                if (ax > 0) s = Math.max(s, (W * tx) / (ax * w));               // the point can sit at tx without a gap
                if (ax < 1) s = Math.max(s, (W * (1 - tx)) / ((1 - ax) * w));
            }
            let T = 0;
            if (anchor) {
                // The title block stays centred below the header. The band keeps its
                // configured height and grows only if the sign would not fit under the
                // buttons: half the block above centre, half below, the gap, the sign, a margin.
                const configured = H;
                for (let i = 0; i < 3; i++) {
                    const ih = h * s;
                    H = Math.max(configured, Math.ceil(headerH + blockH + 2 * (gap + extent * ih + margin)));
                    T = headerH + (H - headerH) / 2 + blockH / 2 + gap;           // the point lands here
                    if (ay > 0) s = Math.max(s, T / (ay * h));                    // image top stays above the band
                    if (ay < 1) s = Math.max(s, (H - T) / ((1 - ay) * h));        // image bottom stays below it
                }
                section.style.height = H > configured ? `${H}px` : '';
                const bottom = last ? last.getBoundingClientRect().bottom - media.getBoundingClientRect().top : T - gap;
                T = bottom + gap;                                                // measured, so rounding cannot drift
            } else {
                s = Math.max(s, H / h);                                          // the frame fills the band's height
            }
            const iw = w * s, ih = h * s;
            const left = (condensed && iw <= W) ? (W - iw) / 2                   // centred under the title
                : Math.min(0, Math.max(W - iw, W * tx - ax * iw));
            const top = anchor ? Math.min(0, Math.max(H - ih, T - ay * ih))
                : Math.min(0, Math.max(H - ih, (H - ih) * focal[1]));
            img.style.width = `${iw}px`;
            img.style.height = `${ih}px`;
            img.style.left = `${left}px`;
            img.style.top = `${top}px`;
            img.sizes = `${Math.ceil(iw)}px`;
        };
        layout();
        window.addEventListener('resize', layout);
        if (window.ResizeObserver) {
            const ro = new ResizeObserver(layout);
            [...content.children].forEach(el => ro.observe(el));   // the text blocks change size, the box does not
        }
        if (document.fonts && document.fonts.ready) document.fonts.ready.then(layout);
        img.addEventListener('load', layout, { once: true });
    }

    const credit = $('hero-credit');
    credit.textContent = [entry.title, entry.catalog].filter(Boolean).join(' · ') + (version ? ` · ${version.label}` : '');
    credit.href = `/photo/${encodeURIComponent(entry.id)}/`;
    // With the text below the image the credit belongs on the image, not under the text
    if (text === 'below') { media.appendChild(credit); media.removeAttribute('aria-hidden'); }
    else if (credit.parentElement !== section) section.appendChild(credit);
}

/* ---------- URL state ---------- */

function readURL() {
    const p = new URLSearchParams(location.search);
    filters.category = p.get('c') || 'all';
    filters.palette = p.get('palette') || '';
    filters.constellation = p.get('con') || '';
    filters.year = p.get('year') || '';
    filters.type = p.get('type') || '';
    filters.q = p.get('q') || '';
    filters.sort = SORTS[p.get('sort')] ? p.get('sort') : ((settings.index && settings.index.default_sort) || 'curated');
}

function writeURL() {
    const p = new URLSearchParams();
    if (filters.category !== 'all') p.set('c', filters.category);
    if (filters.palette) p.set('palette', filters.palette);
    if (filters.constellation) p.set('con', filters.constellation);
    if (filters.year) p.set('year', filters.year);
    if (filters.type) p.set('type', filters.type);
    if (filters.q) p.set('q', filters.q);
    const def = (settings.index && settings.index.default_sort) || 'curated';
    if (filters.sort !== def) p.set('sort', filters.sort);
    const qs = p.toString();
    history.replaceState(history.state, '', location.pathname + (qs ? '?' + qs : '') + (location.hash === '#gallery' ? '#gallery' : ''));
}

/* ---------- Controls ---------- */

function renderControls() {
    const index = settings.index || {};
    const facets = Array.isArray(index.facets) ? index.facets : ['category', 'palette', 'constellation', 'year'];

    // Category chips
    const counts = {};
    all.forEach(e => { const c = e.category || 'nebulae'; counts[c] = (counts[c] || 0) + 1; });
    const host = $('filters');
    host.innerHTML = '';
    const mk = (key, label, count) => {
        const b = document.createElement('button');
        b.className = 'filter-btn';
        b.dataset.filter = key;
        b.setAttribute('role', 'tab');
        b.textContent = label;
        if (count !== undefined && index.show_counts !== false) {
            const s = document.createElement('small');
            s.textContent = count;
            b.appendChild(s);
        }
        b.addEventListener('click', () => { filters.category = key; applyFilters(); });
        host.appendChild(b);
    };
    mk('all', 'All', all.length);
    Object.keys(CATEGORY_LABELS).filter(c => counts[c]).forEach(c => mk(c, CATEGORY_LABELS[c], counts[c]));
    if (!facets.includes('category') || Object.keys(counts).length < 2) host.style.display = 'none';

    // Toolbar: search, facet selects, sort
    const bar = $('toolbar');
    bar.innerHTML = '';

    if (index.show_search !== false) {
        const wrap = document.createElement('label');
        wrap.className = 'control search';
        const input = document.createElement('input');
        input.type = 'search';
        input.placeholder = 'Search names and catalogues';
        input.setAttribute('aria-label', 'Search photos');
        input.value = filters.q;
        let t = null;
        input.addEventListener('input', () => {
            clearTimeout(t);
            t = setTimeout(() => { filters.q = input.value.trim(); applyFilters(); }, 160);
        });
        wrap.appendChild(input);
        bar.appendChild(wrap);
    }

    facets.filter(f => f !== 'category' && FACETS[f]).forEach(f => {
        const def = FACETS[f];
        const values = [...new Set(all.map(def.value).filter(Boolean))].sort();
        if (values.length < 2) return;
        const wrap = document.createElement('label');
        wrap.className = 'control';
        const sel = document.createElement('select');
        sel.setAttribute('aria-label', def.label);
        sel.dataset.facet = f;
        const any = document.createElement('option');
        any.value = '';
        any.textContent = def.label;
        sel.appendChild(any);
        values.forEach(v => {
            const o = document.createElement('option');
            o.value = v;
            o.textContent = def.display(v);
            sel.appendChild(o);
        });
        sel.value = values.includes(filters[f]) ? filters[f] : '';
        sel.classList.toggle('set', !!sel.value);
        sel.addEventListener('change', () => { filters[f] = sel.value; applyFilters(); });
        wrap.appendChild(sel);
        bar.appendChild(wrap);
    });

    const spacer = document.createElement('span');
    spacer.className = 'spacer';
    bar.appendChild(spacer);

    const clear = document.createElement('button');
    clear.className = 'text-link clear-filters';
    clear.id = 'clear-filters';
    clear.type = 'button';
    clear.textContent = 'Clear';
    clear.addEventListener('click', () => {
        Object.assign(filters, { category: 'all', palette: '', constellation: '', year: '', type: '', q: '' });
        renderControls();
        applyFilters();
    });
    bar.appendChild(clear);

    const sortWrap = document.createElement('label');
    sortWrap.className = 'control';
    const sort = document.createElement('select');
    sort.setAttribute('aria-label', 'Sort');
    Object.entries(SORTS).forEach(([k, v]) => {
        const o = document.createElement('option');
        o.value = k;
        o.textContent = v.label;
        sort.appendChild(o);
    });
    sort.value = filters.sort;
    sort.addEventListener('change', () => { filters.sort = sort.value; applyFilters(); });
    sortWrap.appendChild(sort);
    bar.appendChild(sortWrap);
}

function syncControls() {
    document.querySelectorAll('.filter-btn').forEach(b => {
        const active = b.dataset.filter === filters.category;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', active);
    });
    document.querySelectorAll('.toolbar select[data-facet]').forEach(sel => {
        sel.classList.toggle('set', !!sel.value);
    });
    const dirty = filters.category !== 'all' || filters.palette || filters.constellation || filters.year || filters.type || filters.q;
    $('clear-filters').classList.toggle('show', !!dirty);
}

/* ---------- Filtering ---------- */

function matchesQuery(e, q) {
    if (!q) return true;
    const hay = [e.title, e.subtitle, e.catalog, e.type, e.constellation, e.palette, e.skyTarget, (e.tags || []).join(' ')]
        .join(' ').toLowerCase();
    return q.toLowerCase().split(/\s+/).every(w => hay.includes(w));
}

function applyFilters(opts = {}) {
    let list = all.filter(e =>
        (filters.category === 'all' || (e.category || 'nebulae') === filters.category) &&
        (!filters.palette || (e.palette || '') === filters.palette) &&
        (!filters.constellation || (e.constellation || '') === filters.constellation) &&
        (!filters.year || (e.year || '') === filters.year) &&
        (!filters.type || (e.type || '') === filters.type) &&
        matchesQuery(e, filters.q)
    );
    const sorter = SORTS[filters.sort] && SORTS[filters.sort].fn;
    if (sorter) list = list.slice().sort(sorter);
    shown = arrange(list);

    syncControls();
    if (opts.replaceUrl !== false) writeURL();
    $('collection-count').textContent = shown.length + (shown.length === 1 ? ' photo' : ' photos');
    renderGrid();

    if (viewer) viewer.lightbox.destroy();
    viewer = createViewer(shown, { pushUrls: true });
}

/* ---------- Grid ---------- */

function captionFields() {
    const g = settings.grid || {};
    return Array.isArray(g.caption_fields) && g.caption_fields.length ? g.caption_fields : ['title', 'catalog', 'integration'];
}

function captionValue(entry, field) {
    switch (field) {
        case 'title': return entry.title;
        case 'catalog': return entry.catalog;
        case 'integration': return integrationLabel(entry);
        case 'palette': return entry.palette;
        case 'constellation': return entry.constellation;
        case 'type': return entry.type;
        case 'date': return formatDate(entry.date) || entry.year;
        case 'distance': return entry.distance;
        default: return '';
    }
}

/* ---------- Showcase photos ---------- */

function showcaseConfig() {
    return Object.assign({ first: true, height: 0.86, include_hero: false }, (settings.grid && settings.grid.showcase) || {});
}

// A showcase photo is a true wide-field frame (the build decides from the plate solve: see
// grid.showcase.min_sky_area) or one marked by hand (layout.prominence, Featured). In the
// grid it gets a pillar several rows tall, or a wide block, instead of a sliver in a row.
function isShowcase(e) {
    const layout = e.layout || {};
    const mode = layout.prominence || 'auto';
    if (mode === 'normal') return false;
    if (mode === 'showcase' || mode === 'centerpiece' || e.featured || layout.span >= 2) return true;
    if (!e.showcase) return false;
    return !!showcaseConfig().include_hero || e.id !== heroConfig().id;
}

// The centrepiece (layout.prominence "centerpiece") opens the grid: large in the middle of
// the first block, with the photos that follow it stacked on both sides.
function isCentre(e) {
    return ((e.layout || {}).prominence || '') === 'centerpiece';
}

// Curated order leads with the showcase photos, each followed by its share of the others,
// so every pillar has photos to stand beside at any screen width.
function arrange(list) {
    const big = list.filter(isShowcase).sort((x, y) => isCentre(y) - isCentre(x));   // the centrepiece leads
    if (!big.length || filters.sort !== 'curated' || showcaseConfig().first === false) return list;
    const rest = list.filter(e => !isShowcase(e));
    // Each showcase photo leads a share of the others, sized by what its block can use: a
    // centrepiece is flanked by a few, a pillar sets rows beside it, and a round photo needs
    // a wider choice for the band that crosses it. The last one takes whatever remains.
    // Tall showcase photos in a row share one block, so several large photos do not use up all
    // the ordinary ones between them: two stand as a pillar on each side of a few rows, three
    // stand side by side as one row (which needs no ordinary photos at all).
    const units = [];
    for (let k = 0; k < big.length;) {
        let run = 0;
        while (k + run < big.length && isTallPillar(big[k + run])) run++;
        const take = run === 3 || run >= 5 ? 3 : run >= 2 ? 2 : 1;
        units.push(big.slice(k, k + take));
        k += take;
    }
    const need = (u) => isCentre(u[0]) ? 5 : u[0].shape === 'round' ? 8 : u.length === 3 ? 4 : u.length === 2 ? 5 : 6;
    const total = units.reduce((t, u) => t + need(u), 0);
    // With fewer ordinary photos than the blocks would like, the blocks after the first share
    // what there is in proportion, so the last one is not left with nothing to stand beside.
    const short = rest.length < total;
    const lead = need(units[0]);
    const out = [];
    let at = 0;
    units.forEach((u, i) => {
        const left = rest.length - at;
        const fair = short && i > 0
            ? Math.round((rest.length - lead) * need(u) / (total - lead))
            : Math.max(need(u), Math.round(rest.length * need(u) / total));
        const n = i === units.length - 1 ? left : Math.min(left, fair);
        out.push(...u, ...rest.slice(at, at + n));
        at += n;
    });
    return out;
}

// a tall showcase photo that stands as a pillar (not the centrepiece, not a disc)
function isTallPillar(e) {
    return isShowcase(e) && !isCentre(e) && e.shape !== 'round' && e.width / e.height < 0.85;
}

function fovLabel(entry) {
    const fov = entry.solve && entry.solve.status === 'solved' && entry.solve.fov;
    if (!fov || fov.length !== 2) return '';
    const [w, h] = fov.map(Number);
    return Math.max(w, h) >= 1 ? `${w.toFixed(1)}° × ${h.toFixed(1)}° field` : `${Math.round(w * 60)}′ × ${Math.round(h * 60)}′ field`;
}

/* ---------- Grid ---------- */

let cardEls = new Map();      // photo id -> card element for the photos now shown
let layoutKey = '';
let gridWatcher = null;

function makeCard(entry, idx, fields) {
    const card = document.createElement('a');
    card.className = 'card';
    card.href = `/photo/${encodeURIComponent(entry.id)}/`;
    card.setAttribute('aria-label', entry.title);
    card.style.setProperty('--ar', (entry.width / entry.height).toFixed(4));
    card.style.setProperty('--ph-color', entry.color || '#0e1013');
    card.style.setProperty('--ph-image', `url("${entry.placeholder}")`);
    const focal = entry.layout && entry.layout.focal;
    if (focal && focal.length === 2) card.style.setProperty('--focal', `${focal[0] * 100}% ${focal[1] * 100}%`);
    const big = isShowcase(entry);
    if (big) card.classList.add('showcase');
    const round = entry.shape === 'round';
    if (round) card.classList.add('round');

    const picture = document.createElement('picture');
    const avif = entry.sources.avif || [];
    const jpg = entry.sources.jpg;
    if (avif.length) {
        const s = document.createElement('source');
        s.type = 'image/avif';
        s.srcset = srcsetOf(avif);
        s.sizes = GRID_SIZES;
        picture.appendChild(s);
    }
    const img = document.createElement('img');
    img.alt = entry.alt || `${entry.title}${entry.catalog ? ' — ' + entry.catalog : ''}`;
    img.loading = idx < 4 ? 'eager' : 'lazy';
    if (idx < 2) img.fetchPriority = 'high';
    img.decoding = 'async';
    img.width = entry.width;
    img.height = entry.height;
    img.srcset = srcsetOf(jpg);
    img.sizes = GRID_SIZES;
    img.src = '/' + encodeURI(jpg[0].src);
    if (img.complete && img.naturalWidth) img.classList.add('loaded');
    else img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
    picture.appendChild(img);
    card.appendChild(picture);

    const cap = document.createElement('figcaption');
    cap.className = 'card-caption';
    const title = document.createElement('span');
    title.className = 'c-title';
    title.textContent = captionValue(entry, fields[0]) || entry.title;
    const sub = document.createElement('span');
    sub.className = 'c-sub';
    const subParts = fields.slice(1).map(f => captionValue(entry, f)).filter(Boolean);
    if (big && fovLabel(entry)) subParts.push(fovLabel(entry));
    sub.textContent = subParts.join(' · ');
    cap.append(title, sub);
    if (big && round && entry.description) {
        const desc = document.createElement('span');
        desc.className = 'c-desc';
        desc.textContent = entry.description;
        cap.appendChild(desc);
    }
    card.appendChild(cap);

    card.addEventListener('click', (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; // let new-tab clicks through
        e.preventDefault();
        viewer.open(idx);
    });
    return card;
}

function renderGrid() {
    const grid = $('grid');
    grid.innerHTML = '';
    grid.classList.remove('rows');
    cardEls = new Map();
    layoutKey = '';

    if (!shown.length) {
        grid.innerHTML = '<p class="grid-empty">Nothing matches. Try clearing a filter.</p>';
        return;
    }

    const io = new IntersectionObserver(entries => {
        entries.forEach(en => {
            if (en.isIntersecting) { en.target.classList.add('in-view'); io.unobserve(en.target); }
        });
    }, { rootMargin: '200px 0px', threshold: 0 });

    const fields = captionFields();
    shown.forEach((entry, idx) => cardEls.set(entry.id, makeCard(entry, idx, fields)));
    layoutGrid();
    cardEls.forEach(card => io.observe(card));

    if (!gridWatcher) {
        // Animation frames stop in a background tab, so a timer backs them up; layoutGrid
        // does nothing when the width has not changed.
        let raf = 0, timer = 0;
        const again = () => {
            cancelAnimationFrame(raf);
            clearTimeout(timer);
            raf = requestAnimationFrame(layoutGrid);
            timer = setTimeout(layoutGrid, 150);
        };
        gridWatcher = window.ResizeObserver ? new ResizeObserver(again) : null;
        if (gridWatcher) gridWatcher.observe(grid);
        window.addEventListener('resize', again);
    }
}

/* Rows are built here rather than left to flex-wrap, so that a showcase photo can stand as
   a pillar beside several rows of the others. Inside a row the cards still size themselves
   (flex-grow by aspect ratio), so nothing is cropped and rounding never leaves a gap. */

/* Transit planner. A band of photos crosses the page through the disc's equator, one or two
   rows deep on each side. Nothing is cropped: every photo stays a whole rectangle, and the
   band parts for the disc, each side stopping at xin = R + gap from its centre, so the disc
   just clears the band where the two meet and its full silhouette shows above and below.

   For a side of k rows the band height is linear in the side's width w:
       H(w) = a·w + c,   a = Σ 1/Sᵢ,   c = (k−1)·g − Σ (nᵢ−1)·g/Sᵢ
   (Sᵢ = sum of the row's aspect ratios). Both sides share one height Hb and together fill
   W − 2·xin, which fixes Hb in closed form, and with it the disc's centre cx. Every way of
   setting the next few photos into rows is tried; the winner keeps the disc near the middle,
   the rows near an even height and the band near its target share of the disc. */
function transitFor(e, cand, W, g, D) {
    const ar = (x) => x.width / x.height;
    const heroId = heroConfig().id;                    // the hero is already shown large at the top
    // (a panorama needs width: it is never squeezed into the band)
    const pool = cand.filter(x => x.id !== heroId && x.shape !== 'round' && ar(x) < 1.9).slice(0, 8);
    if (pool.length < 2) return null;
    const R = D / 2, gap = 2 * g, xin = R + gap;

    const lin = (rows) => {
        let a = 0, c = (rows.length - 1) * g;
        rows.forEach(r => { a += 1 / r.S; c -= (r.items.length - 1) * g / r.S; });
        return { a, c };
    };
    const row = (items) => ({ items, S: items.reduce((t, x) => t + ar(x), 0) });

    const solve = (left, right) => {
        const L = lin(left), Rr = lin(right);
        const Hb = (W - 2 * xin + L.c / L.a + Rr.c / Rr.a) / (1 / L.a + 1 / Rr.a);
        const wL = (Hb - L.c) / L.a;
        return { Hb, wL, wR: W - 2 * xin - wL, cx: wL + xin };
    };

    const evaluate = (left, right, rowsPerSide) => {
        const target = rowsPerSide === 2 ? 0.6 : 0.5;
        const sol = solve(left, right);
        if (!(sol.Hb > 0) || sol.wL < 150 || sol.wR < 150) return null;
        const share = sol.Hb / D;
        if (share < target - 0.16 || share > target + 0.12) return null;
        if (sol.cx < 0.36 * W || sol.cx > 0.64 * W) return null;
        const heights = [];
        const place = (rows, w) => rows.map(r => {
            const h = (w - (r.items.length - 1) * g) / r.S;
            heights.push(h);
            return { items: r.items, h };
        });
        const L = place(left, sol.wL), Rt = place(right, sol.wR);
        const mean = (sol.Hb - (rowsPerSide - 1) * g) / rowsPerSide;
        if (mean < 150) return null;                    // the band's photos must not shrink to thumbnails
        if (heights.some(h => h < Math.max(140, 0.62 * mean) || h > 1.5 * mean)) return null;
        if ([...L, ...Rt].some(r => r.items.some(x => ar(x) * r.h < 130))) return null;   // no slivers
        const spread = Math.max(...heights) / Math.min(...heights);
        const photos = [...L, ...Rt].reduce((t, r) => t + r.items.length, 0);
        const score = 5 * Math.abs(sol.cx / W - 0.5) + 2 * Math.abs(share - target)
            + 0.6 * (spread - 1) - 0.07 * photos - (rowsPerSide === 2 ? 0.12 : 0);
        return { type: 'transit', item: e, D, R, gap, cx: sol.cx, xin, Hb: sol.Hb,
                 left: L, right: Rt, used: [...L, ...Rt].flatMap(r => r.items), score };
    };

    let best = null;
    const consider = (b) => { if (b && (!best || b.score < best.score)) best = b; };

    // one row per side: any two disjoint groups of up to three photos
    const m = Math.min(pool.length, 7);
    const groups = [];
    for (let mask = 1; mask < (1 << m); mask++) {
        const idx = [];
        for (let k = 0; k < m; k++) if (mask & (1 << k)) idx.push(k);
        if (idx.length <= 3) groups.push({ mask, items: idx.map(k => pool[k]) });
    }
    groups.forEach(A => groups.forEach(B => {
        if (!(A.mask & B.mask)) consider(evaluate([row(A.items)], [row(B.items)], 1));
    }));

    // two rows per side: the next photos, in a few orders, cut into four consecutive rows
    if (pool.length >= 4) {
        const orders = [
            pool,
            pool.slice().sort((a, b) => ar(b) - ar(a)),
            pool.slice().sort((a, b) => ar(a) - ar(b)),
        ];
        const sizes = [];
        const rec = (left, acc) => {
            if (acc.length === 4) { sizes.push(acc); return; }
            for (let s = 1; s <= 3; s++) rec(left, [...acc, s]);
        };
        rec(0, []);
        orders.forEach(order => sizes.forEach(sz => {
            const total = sz.reduce((t, x) => t + x, 0);
            if (total > order.length) return;
            let at = 0;
            const rows = sz.map(n => { const r = row(order.slice(at, at + n)); at += n; return r; });
            consider(evaluate([rows[0], rows[1]], [rows[2], rows[3]], 2));
            consider(evaluate([rows[0], rows[2]], [rows[1], rows[3]], 2));
        }));
    }
    return best;
}

/* Centrepiece planner. The photo stands in the middle of the block, as tall as the block,
   with one to three rows of the following photos on each side; every photo is whole. With
   the centre a·H wide (a = its aspect ratio) and each side's height linear in its width
   (H = A·w + c, as in the transit planner), the three widths must fill the grid:
       wL + a·H + wR + 2g = W
   which gives H in closed form. Every way of setting the next few photos into side rows is
   tried; the winner keeps the centre near its target share of the width, the two sides near
   the same width (so the photo really is in the middle) and the rows even. */
function centreFor(e, cand, W, g, Hmax) {
    const ar = (x) => x.width / x.height;
    const a = ar(e);
    const heroId = heroConfig().id;
    // (a panorama needs width: it is never squeezed into a side column)
    const pool = cand.filter(x => x.id !== heroId && x.shape !== 'round' && !isShowcase(x) && ar(x) < 1.9).slice(0, 8);
    if (pool.length < 2) return null;
    const TARGET = 0.58;
    const row = (items) => ({ items, S: items.reduce((t, x) => t + ar(x), 0) });
    const lin = (rows) => {
        let A = 0, c = (rows.length - 1) * g;
        rows.forEach(r => { A += 1 / r.S; c -= (r.items.length - 1) * g / r.S; });
        return { A, c };
    };
    const evaluate = (left, right) => {
        const L = lin(left), R = lin(right);
        const H = (W - 2 * g + L.c / L.A + R.c / R.A) / (1 / L.A + 1 / R.A + a);
        if (!(H > 0) || H > Hmax) return null;
        const wL = (H - L.c) / L.A, wR = (H - R.c) / R.A, p = a * H;
        const share = p / W;
        if (wL < 150 || wR < 150 || share < 0.42 || share > 0.68) return null;
        const heights = [];
        const place = (rows, w) => rows.map(r => {
            const h = (w - (r.items.length - 1) * g) / r.S;
            heights.push(h);
            return { items: r.items, h };
        });
        const Lr = place(left, wL), Rr = place(right, wR);
        if (heights.some(h => h < 140)) return null;                                   // no thumbnails
        if ([...Lr, ...Rr].some(r => r.items.some(x => ar(x) * r.h < 130))) return null;   // no slivers
        const spread = Math.max(...heights) / Math.min(...heights);
        const used = [...Lr, ...Rr].flatMap(r => r.items);
        const score = 3 * Math.abs(share - TARGET) + 4 * Math.abs(wL - wR) / W + 0.5 * (spread - 1) - 0.02 * used.length;
        return { type: 'centre', item: e, p, H, wL, wR, left: Lr, right: Rr, used, score };
    };

    let best = null;
    const consider = (b) => { if (b && (!best || b.score < best.score)) best = b; };
    const orders = [pool, pool.slice().sort((x, y) => ar(y) - ar(x)), pool.slice().sort((x, y) => ar(x) - ar(y))];
    for (let kL = 1; kL <= 3; kL++) for (let kR = 1; kR <= 3; kR++) {
        const k = kL + kR;
        for (let mask = 0; mask < (1 << k); mask++) {          // each row holds one photo or two
            const sizes = Array.from({ length: k }, (_, i) => (mask >> i & 1) + 1);
            const total = sizes.reduce((t, x) => t + x, 0);
            orders.forEach(order => {
                if (total > order.length) return;
                let at = 0;
                const rows = sizes.map(n => { const r = row(order.slice(at, at + n)); at += n; return r; });
                consider(evaluate(rows.slice(0, kL), rows.slice(kL)));
                if (Math.abs(kL - kR) <= 1) {                  // or dealt out left, right, left ...
                    const l = rows.filter((_, i) => i % 2 === (kL >= kR ? 0 : 1)), r = rows.filter(x => !l.includes(x));
                    if (l.length === kL) consider(evaluate(l, r));
                }
            });
        }
    }
    return best;
}

/* Twin pillars. Two tall showcase photos stand at the two ends of a block, both as tall as
   the block, with one to four rows of the following photos between them. With the pillars
   a1·H and a2·H wide and the rows' height linear in their width (H = A·w + c), the widths
   must fill the grid:  a1·H + w + a2·H + 2g = W,  which gives H in closed form. The
   arrangement is chosen to bring the pillars near their intended height with even rows. */
function pairFor(e1, e2, cand, W, g, Hmax) {
    const ar = (x) => x.width / x.height;
    const a1 = ar(e1), a2 = ar(e2);
    const heroId = heroConfig().id;
    // a second photo of the same object does not go between the pillars: side by side at this
    // size the two read as a repeat
    const names = (x) => String(x.catalog || '').toLowerCase().split('·').map(t => t.trim()).filter(Boolean);
    const taken = new Set([...names(e1), ...names(e2)]);
    const pool = cand.filter(x => x.id !== heroId && x.shape !== 'round' && !isShowcase(x) && ar(x) < 1.9
        && !names(x).some(t => taken.has(t))).slice(0, 8);
    if (!pool.length) return null;
    const row = (items) => ({ items, S: items.reduce((t, x) => t + ar(x), 0) });
    let best = null;
    const evaluate = (rows) => {
        let A = 0, c = (rows.length - 1) * g;
        rows.forEach(r => { A += 1 / r.S; c -= (r.items.length - 1) * g / r.S; });
        const H = (A * (W - 2 * g) + c) / (1 + A * (a1 + a2));
        const w = W - 2 * g - (a1 + a2) * H;
        if (!(H > 0) || H > Hmax * 1.04 || H < Hmax * 0.6 || w < 240) return;
        const hs = rows.map(r => (w - (r.items.length - 1) * g) / r.S);
        if (hs.some(x => x < 150) || rows.some((r, i) => r.items.some(x => ar(x) * hs[i] < 130))) return;
        const spread = Math.max(...hs) / Math.min(...hs);
        const used = rows.flatMap(r => r.items);
        const score = Math.abs(H - Hmax) / Hmax + 0.35 * (spread - 1) - 0.03 * used.length;
        if (!best || score < best.score) best = { type: 'pair', left: e1, right: e2, p1: a1 * H, p2: a2 * H, H, rows: rows.map(r => r.items), used, score };
    };
    const orders = [pool, pool.slice().sort((x, y) => ar(y) - ar(x)), pool.slice().sort((x, y) => ar(x) - ar(y))];
    for (let k = 1; k <= 4; k++) for (let mask = 0; mask < (1 << k); mask++) {
        const sizes = Array.from({ length: k }, (_, i) => (mask >> i & 1) + 1);
        const total = sizes.reduce((t, x) => t + x, 0);
        orders.forEach(order => {
            if (total > order.length) return;
            let at = 0;
            evaluate(sizes.map(n => { const r = row(order.slice(at, at + n)); at += n; return r; }));
        });
    }
    return best;
}

function computeBlocks(list, W, g, h) {
    const items = list.slice();
    const ar = (e) => e.width / e.height;
    const frac = Number(showcaseConfig().height) || 0.86;
    const H0max = Math.min(1100, Math.max(520, frac * window.innerHeight));
    const blocks = [];
    let n = items.length;

    // Take items from list[start…] until the justified row height reaches the target,
    // stopping before or after the last one, whichever lands closer to the target.
    const fillRow = (list, start, width, target) => {
        let sum = 0, j = start, full = false;
        while (j < list.length) {
            const next = sum + ar(list[j]);
            const hNext = (width - (j - start) * g) / next;
            if (hNext <= target) {
                const hPrev = j > start ? (width - (j - start - 1) * g) / sum : Infinity;
                full = true;
                if (hPrev - target < target - hNext) break;
                sum = next; j++;
                break;
            }
            sum = next; j++;
        }
        const count = j - start;
        return { count, sum, full, height: count ? (width - (count - 1) * g) / sum : 0 };
    };

    const pushRows = (list, last) => {
        const rows = [];
        let at = 0;
        while (at < list.length) {
            const r = fillRow(list, at, W, h);
            const stretchTooFar = !r.full && r.height > h * 1.25;     // a short last row keeps the row height
            rows.push({ type: 'row', items: list.slice(at, at + r.count), capped: stretchTooFar, height: h });
            at += r.count;
        }
        // A short row in the middle of the page (before a pillar or a round photo) reads as a
        // gap: share the last two rows' photos out so both run the full width.
        const tail = rows[rows.length - 1];
        // A panorama left on its own at the very end closes the page at full width instead of
        // sitting half a row wide.
        if (last && tail && tail.capped) {
            const s = tail.items.reduce((t, e) => t + ar(e), 0);
            if (s >= 1.9 && (W - (tail.items.length - 1) * g) / s <= H0max) tail.capped = false;
        }
        if (!last && tail && tail.capped && rows.length >= 2) {
            const both = [...rows[rows.length - 2].items, ...tail.items];
            const rowH = (part) => (W - (part.length - 1) * g) / part.reduce((t, e) => t + ar(e), 0);
            let best = null;
            for (let k = 1; k < both.length; k++) {
                const h1 = rowH(both.slice(0, k)), h2 = rowH(both.slice(k));
                const worst = Math.max(Math.abs(h1 - h) / h, Math.abs(h2 - h) / h);
                if (h1 > 0.7 * h && h1 < 1.35 * h && h2 > 0.7 * h && h2 < 1.35 * h && (!best || worst < best.worst)) {
                    best = { k, worst };
                }
            }
            if (best) {
                rows.splice(rows.length - 2, 2,
                    { type: 'row', items: both.slice(0, best.k), capped: false, height: h },
                    { type: 'row', items: both.slice(best.k), capped: false, height: h });
            }
        }
        // Still short: those photos move past the showcase photo that follows and join the
        // rows after it (or beside it, for a pillar), so no row is left half empty.
        let carry = [];
        const end = rows[rows.length - 1];
        if (!last && end && end.capped) {
            carry = end.items;
            rows.pop();
        }
        blocks.push(...rows);
        return carry;
    };

    let i = 0, side = 'left';
    while (i < n) {
        const e = items[i];
        let j = i + 1;
        if (!isShowcase(e)) {
            while (j < n && !isShowcase(items[j])) j++;
            const carry = pushRows(items.slice(i, j), j >= n);
            if (carry.length) {
                // move them to just after the showcase photo at j (after the last of them, where
                // tall ones stand together: between them they would break the group apart)
                let group = 1;
                if (isTallPillar(items[j])) while (j + group < n && isTallPillar(items[j + group])) group++;
                items.splice(j - carry.length, carry.length);
                items.splice(j - carry.length + group, 0, ...carry);
                i = j - carry.length;
            } else {
                i = j;
            }
            continue;
        }
        while (j < n && !isShowcase(items[j])) j++;
        const cand = items.slice(i + 1, j);        // the ordinary photos that follow, up to the next showcase
        const a = ar(e);

        if (isCentre(e) && e.shape !== 'round') {
            const c = W >= 960 ? centreFor(e, cand, W, g, H0max) : null;
            if (c) {
                blocks.push(c);
                const taken = new Set(c.used.map(x => x.id));
                items.splice(i + 1, cand.length, ...cand.filter(x => !taken.has(x.id)));
                n = items.length;
            } else {
                // too narrow, or too few photos to flank it: the full width to itself
                blocks.push({ type: 'row', items: [e], capped: false, height: h });
            }
            i += 1;
            continue;
        }

        if (e.shape === 'round') {
            const d = Math.min(W * (W < 900 ? 0.92 : 0.58), window.innerHeight * 0.8, 1000);
            // On a wide screen the disc crosses a band of the photos that follow (a "transit");
            // where that cannot be made to fit, it stands alone with its caption below.
            // a slightly smaller disc on mid-size screens leaves the band room for real photos
            const dt = W >= 1300 ? d : Math.min(W * 0.52, window.innerHeight * 0.8, 1000);
            const t = W >= 960 ? transitFor(e, cand, W, g, dt) : null;
            if (t) {
                blocks.push(t);
                const taken = new Set(t.used.map(x => x.id));
                items.splice(i + 1, cand.length, ...cand.filter(x => !taken.has(x.id)));
                n = items.length;
            } else {
                blocks.push({ type: 'moment', item: e, d });
            }
            i += 1;
            continue;
        }

        if (isTallPillar(e) && !cand.length && i + 2 < n && isTallPillar(items[i + 1]) && isTallPillar(items[i + 2])) {
            // Three tall showcase photos together stand side by side: one row, every photo whole
            // and all the same height. Where the screen is too short for the row to run the full
            // width, it keeps the intended height and sits in the middle.
            const trio = items.slice(i, i + 3);
            const H = (W - 2 * g) / trio.reduce((t, x) => t + ar(x), 0);
            const fits = H <= H0max * 1.04;
            blocks.push({ type: 'row', items: trio, capped: !fits, height: fits ? H : H0max, center: true });
            i += 3;
            continue;
        }

        if (isTallPillar(e) && !cand.length && i + 1 < n && isTallPillar(items[i + 1])) {
            // the next photo is a tall showcase too: one block, a pillar at each end
            let j2 = i + 2;
            while (j2 < n && !isShowcase(items[j2])) j2++;
            const cand2 = items.slice(i + 2, j2);
            const pair = W >= 960 ? pairFor(e, items[i + 1], cand2, W, g, H0max) : null;
            if (pair) {
                blocks.push(pair);
                const taken = new Set(pair.used.map(x => x.id));
                items.splice(i + 2, cand2.length, ...cand2.filter(x => !taken.has(x.id)));
                n = items.length;
                i += 2;
                continue;
            }
            if (cand2.length >= 2) {
                // no room for both in one block: each pillar takes half of the photos that
                // follow, so neither stands alone with empty space beside it
                const second = items.splice(i + 1, 1)[0];
                items.splice(i + 1 + Math.ceil(cand2.length / 2), 0, second);
                continue;
            }
        }

        if (a >= 1.9) {                            // a panorama takes a row of its own
            blocks.push({ type: 'row', items: [e], capped: false, height: h });
            i += 1;
            continue;
        }

        const p0 = Math.min(a * H0max, 0.56 * W);
        const H0 = p0 / a;
        const sideW = W - p0 - g;
        const k0 = Math.max(1, Math.round((H0 + g) / (h + g)));

        // A pillar beside k rows of the photos that follow. The rows are packed for the
        // estimated width, then the pillar's exact width p follows in closed form: its height
        // p/a must equal the rows beside it, each (W − p − g − gaps) / Σaspect tall, which is
        // linear in p.
        const pillarWith = (k) => {
            const target = (H0 - (k - 1) * g) / k;
            const rows = [];
            let used = 0;
            for (let r = 0; r < k && used < cand.length; r++) {
                const f = fillRow(cand, used, sideW, target);
                rows.push({ items: cand.slice(used, used + f.count), sum: f.sum, full: f.full, height: f.height, capped: false });
                used += f.count;
            }
            if (!rows.length) return null;
            const last = rows[rows.length - 1];
            if (!last.full && last.height > target * 1.3) {
                if (rows.length > 2) { used -= last.items.length; rows.pop(); }   // hand the stragglers back to the flow
                else last.capped = true;
            }
            if (rows.length < 2) return null;
            let A = (rows.length - 1) * g, B = 0;
            rows.forEach(r => {
                if (r.capped) { A += target; return; }
                A += (W - g - (r.items.length - 1) * g) / r.sum;
                B += 1 / r.sum;
            });
            const p = a * A / (1 + a * B);
            if (!(p > 0) || W - p - g < 200) return null;
            // how evenly the rows beside it come out: a lopsided stack reads badly
            const hs = rows.map(r => r.capped ? target : (W - p - g - (r.items.length - 1) * g) / r.sum);
            const spread = Math.max(...hs) / Math.min(...hs);
            const mean = hs.reduce((x, y) => x + y, 0) / hs.length;
            return { type: 'pillar', pillar: e, side, rows, p, used, rowH: target, H: p / a, spread, mean };
        };

        let block = null;
        if (sideW >= 240 && cand.length) {
            // one row more or fewer than the estimate: the choice that keeps the pillar near its
            // intended height and the rows beside it near the grid's own row height, and even
            const score = (b) => Math.abs(b.H - H0) / H0
                + 0.6 * Math.abs(b.mean - h) / h
                + Math.max(0, b.spread - 1.6) * 0.25;
            [k0 - 1, k0, k0 + 1].filter(k => k >= 2).forEach(k => {
                const b = pillarWith(k);
                if (b && b.H <= H0 * 1.2 && (!block || score(b) < score(block))) block = b;
            });
        }
        if (block) {
            blocks.push(block);
            side = side === 'left' ? 'right' : 'left';
            i += 1 + block.used;
            continue;
        }
        // No room or no company for a pillar: one tall row shared with whatever follows
        const f = fillRow([e, ...cand], 0, W, H0);
        blocks.push({ type: 'row', items: [e, ...cand.slice(0, f.count - 1)], capped: !f.full, height: H0, center: true });
        i += f.count;
    }
    return blocks;
}

function layoutGrid() {
    const grid = $('grid');
    if (!cardEls.size) return;
    const W = grid.clientWidth;
    if (!W) return;
    // --row-h and --gutter may be calc() expressions; a hidden box resolves them to pixels
    const ruler = document.createElement('div');
    ruler.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;height:var(--row-h);width:var(--gutter)';
    grid.appendChild(ruler);
    const box = ruler.getBoundingClientRect();
    ruler.remove();
    const g = box.width || 14;
    const h = box.height || 300;
    const flat = !grid.classList.contains('justified') || window.matchMedia('(max-width: 720px)').matches;
    const key = flat ? 'flat' : [Math.round(W), g, h, Math.round(window.innerHeight / 30)].join(':');
    if (key === layoutKey) return;
    layoutKey = key;

    const cardOf = (e) => {
        const c = cardEls.get(e.id);
        c.classList.remove('pillar');
        c.style.removeProperty('left');
        c.style.removeProperty('width');
        c.style.removeProperty('flex');
        return c;
    };
    const div = (cls) => { const d = document.createElement('div'); d.className = cls; return d; };
    const frag = document.createDocumentFragment();

    if (flat) {
        shown.forEach(e => frag.appendChild(cardOf(e)));
    } else {
        const makeRow = (items, capped, height, center) => {
            const row = div('g-row');
            if (capped) {
                row.classList.add('capped');
                if (center) row.classList.add('center');
                row.style.setProperty('--h', height.toFixed(2) + 'px');
            }
            items.forEach(e => row.appendChild(cardOf(e)));
            return row;
        };
        computeBlocks(shown, W, g, h).forEach(b => {
            if (b.type === 'row') { frag.appendChild(makeRow(b.items, b.capped, b.height, b.center)); return; }
            if (b.type === 'transit') { frag.appendChild(renderTransit(b, W, g, cardOf, div)); return; }
            if (b.type === 'pair') {
                // pillar | rows | pillar; the rows take whatever width is left
                const block = div('g-block g-pair');
                const pillarOf = (e, w) => { const c = cardOf(e); c.classList.add('pillar'); c.style.flex = `0 0 ${w.toFixed(2)}px`; return c; };
                const mid = div('g-side');
                b.rows.forEach(items => mid.appendChild(makeRow(items, false, 0, false)));
                block.append(pillarOf(b.left, b.p1), mid, pillarOf(b.right, b.p2));
                frag.appendChild(block);
                return;
            }
            if (b.type === 'centre') {
                // left rows | the photo | right rows; the right side takes whatever width is left,
                // so rounding never opens a gap
                const block = div('g-block g-centre');
                block.style.setProperty('--p', b.p.toFixed(2) + 'px');
                const sideOf = (rows, w) => {
                    const el = div('g-side');
                    if (w) el.style.flex = `0 0 ${w.toFixed(2)}px`;
                    rows.forEach(r => el.appendChild(makeRow(r.items, false, 0, false)));
                    return el;
                };
                const centre = cardOf(b.item);
                centre.classList.add('pillar');
                block.append(sideOf(b.left, b.wL), centre, sideOf(b.right, 0));
                frag.appendChild(block);
                return;
            }
            if (b.type === 'moment') {
                const m = div('g-moment');
                const c = cardOf(b.item);
                c.style.setProperty('--d', b.d.toFixed(1) + 'px');
                m.appendChild(c);
                frag.appendChild(m);
                return;
            }
            const block = div('g-block ' + b.side);
            block.style.setProperty('--p', b.p.toFixed(2) + 'px');
            const pillar = cardOf(b.pillar);
            pillar.classList.add('pillar');
            block.appendChild(pillar);
            const sideEl = div('g-side');
            b.rows.forEach(r => sideEl.appendChild(makeRow(r.items, r.capped, b.rowH, false)));
            block.appendChild(sideEl);
            frag.appendChild(block);
        });
    }
    grid.classList.toggle('rows', !flat);
    grid.replaceChildren(frag);

    // Tell each image how wide it is shown, so the browser fetches a version sharp enough for it
    cardEls.forEach(card => {
        const w = Math.ceil(card.getBoundingClientRect().width);
        if (!w || w <= (card._sizedFor || 0) * 1.1) return;
        card._sizedFor = w;
        const img = card.querySelector('img'), src = card.querySelector('source');
        if (src) src.sizes = w + 'px';
        if (img) img.sizes = w + 'px';
    });
}

/* Transit rendering. Everything is absolutely placed inside a block as tall as the disc:
   the band's two sides (one or two rows each), the disc, a faint orbit in the gap, and the
   plate: title above the band on the left, the sky position below it on the right. */
function renderTransit(b, W, g, cardOf, div) {
    const t = div('g-transit');
    const top = (b.D - b.Hb) / 2;
    t.style.height = b.D.toFixed(1) + 'px';

    const side = (rows, left, width) => {
        const col = div('g-band');
        col.style.cssText = `left:${left.toFixed(1)}px;top:${top.toFixed(1)}px;width:${width.toFixed(1)}px;height:${b.Hb.toFixed(1)}px`;
        rows.forEach(r => {
            const el = div('g-row g-belt');
            el.style.height = r.h.toFixed(2) + 'px';
            r.items.forEach(x => el.appendChild(cardOf(x)));
            col.appendChild(el);
        });
        return col;
    };

    const orbit = div('g-orbit');
    const ro = b.R + b.gap / 2;                         // midway between the disc and the band
    orbit.style.cssText = `left:${(b.cx - ro).toFixed(1)}px;top:${(b.D / 2 - ro).toFixed(1)}px;width:${(2 * ro).toFixed(1)}px;height:${(2 * ro).toFixed(1)}px`;

    const disc = cardOf(b.item);
    disc.style.left = (b.cx - b.R).toFixed(1) + 'px';
    disc.style.width = b.D.toFixed(1) + 'px';

    // the plate keeps clear of the disc, whose half-width where the band meets it is √(R² − (Hb/2)²)
    const e = b.item;
    const clear = Math.sqrt(b.R * b.R - b.Hb * b.Hb / 4) + 28;
    const plateH = top - 20;
    const upperW = b.cx - clear, lowerW = W - b.cx - clear;
    const open = (ev) => {
        if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button !== 0) return;
        ev.preventDefault();
        viewer.open(shown.findIndex(x => x.id === e.id));
    };
    const upper = document.createElement('a');
    upper.className = 'transit-plate upper' + (plateH < 104 ? ' compact' : '');
    upper.href = `/photo/${encodeURIComponent(e.id)}/`;
    upper.style.cssText = `left:0;top:0;height:${plateH.toFixed(1)}px;width:${Math.max(180, upperW).toFixed(1)}px`;
    const span = (cls, text) => { const x = document.createElement('span'); x.className = cls; x.textContent = text; return x; };
    upper.append(
        span('label tp-kicker', [e.type, e.constellation].filter(Boolean).join(' · ')),
        span('tp-title', e.title),
        span('tp-sub', [e.catalog, fovLabel(e)].filter(Boolean).join(' · '))
    );
    upper.addEventListener('click', open);

    const s = e.solve && e.solve.status === 'solved' ? e.solve : null;
    const coords = s ? `RA ${formatRA(s.ra)} · Dec ${formatDec(s.dec)}` : '';
    const parts = [];
    if (e.description) parts.push(span('tp-desc', e.description));
    if (coords) parts.push(span('label tp-coords', coords));

    t.append(side(b.left, 0, b.cx - b.xin), side(b.right, b.cx + b.xin, W - b.cx - b.xin), orbit, disc, upper);
    if (parts.length && lowerW >= 220) {
        const lower = div('transit-plate lower');
        lower.style.cssText = `right:0;top:${(top + b.Hb + 20).toFixed(1)}px;height:${plateH.toFixed(1)}px;width:${lowerW.toFixed(1)}px`;
        lower.append(...parts);
        t.appendChild(lower);
    } else if (coords) {
        upper.appendChild(span('label tp-coords', coords));       // no room on the right: it joins the title
    }
    return t;
}

/* Legacy deep links: index.html#photo=<id> (older shares and explore.html) */
function openFromLegacyHash() {
    const m = location.hash.match(/^#photo=(.+)$/);
    if (!m) return;
    const id = decodeURIComponent(m[1]);
    history.replaceState(null, '', location.pathname + location.search);
    if (!shown.some(e => e.id === id)) {
        Object.assign(filters, { category: 'all', palette: '', constellation: '', year: '', type: '', q: '' });
        renderControls();
        applyFilters();
    }
    viewer.openId(id);
}
