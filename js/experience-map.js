/* =========================================================
   experience-map.js
   Fixed background map that flies to each .stop as you scroll.
   Save as js/experience-map.js

   Per-stop control lives in experience.html:
     data-lng / data-lat : where the pin sits
     data-extent         : "west,south,east,north" box to show (preferred),
                           or the word  layers  to frame all of the stop's impact layers
     data-zoom           : fallback if there is no data-extent (centers on the pin)
   The intro <li data-overview> can take a data-extent too.

   Impact layers (highlighted features on the map):
     Put <button class="impact" data-src="data/file.geojson" style="--c:#38bdf8"> inside a stop card.
       data-src    : GeoJSON file in WGS84 (lon/lat)
       --c         : the color. The map layer AND the card text use it, so they always match.
       data-marker : optional. Adds a dot at the center of each polygon when zoomed out
                     (handy for small reservoirs that would be invisible otherwise).
       data-fill   : optional. Polygon fill strength from 0 to 1 (default 0.28).
     Hover or focus an item to highlight its layer. Click it to zoom to it; click again to zoom back.

   Tip: open experience.html?tune to get a helper that shows the
   extent for whatever you're looking at, ready to copy.
   ========================================================= */
(function () {
  'use strict';

  /* ---------- Settings you may want to tweak ---------- */
  const DEFAULT_OVERVIEW_EXTENT = [-120, 31, -70, 45]; // used if the intro has no data-extent
  // Camera flight time. Short hops take FLY_MS_MIN; the longest hops take FLY_MS_MAX.
  // Flight time by distance. The first tier whose maxKm is above the hop's length is used.
  // Easing curves: higher power = slower start and stop, faster middle
  const easeSine  = t => -(Math.cos(Math.PI * t) - 1) / 2;
  const easeCubic = t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  const easeQuart = t => t < 0.5 ? 8 * t * t * t * t : 1 - Math.pow(-2 * t + 2, 4) / 2;

  // Flight time and easing by distance. The first tier whose maxKm is above the hop's length is used.
  const FLY_TIERS = [
    { maxKm: 300,      ms: 1800, ease: easeSine  },  // short
    { maxKm: 3000,     ms: 3500, ease: easeCubic },  // medium
    { maxKm: Infinity, ms: 5200, ease: easeQuart }   // long
  ];
  const IMAGERY_BRIGHTNESS = 0.85; // 1 = full brightness; lower to darken the satellite
  const LABELS_OPACITY = 0.5;      // state lines + place names; lower to make them subtler
  const MAX_ZOOM = 16;             // never zoom closer than this, even for a tiny extent
  // During a flight the camera may dip this many zoom levels below the lower of the
  const IMPACT_FADE_MS = 600;      // how fast impact layers fade in and out
  const IMPACT_PREVIEW = 0.45;     // how visible a layer is when you hover its phrase (before clicking)

  const body = document.body;
  const container = document.getElementById('journey-map');
  const stops = Array.from(document.querySelectorAll('.stop'));
  const placed = stops.filter(s => s.hasAttribute('data-lng'));
  const TUNE = new URLSearchParams(location.search).has('tune');

  // If the library or WebGL is unavailable, hide the map so the page photo shows.
  function fallback(reason) {
    console.warn('Experience map disabled:', reason);
    body.classList.add('journey-no-map');
    body.classList.remove('journey-js');
  }

  if (!container || !placed.length) return;
  if (typeof maplibregl === 'undefined') return fallback('MapLibre failed to load');

  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const isMobile = () => window.matchMedia('(max-width: 768px)').matches;

  // Leave room for the card: left side on desktop, bottom on phones.
  const cardPadding = () => isMobile()
    ? { top: 80, bottom: Math.round(window.innerHeight * 0.5), left: 20, right: 20 }
    : { top: 80, bottom: 40, left: Math.min(620, Math.round(window.innerWidth * 0.5)), right: 40 };

  /* ---------- Impact layer bookkeeping ---------- */
  let activeStop = null;
  let hoverImpact = null;   // impact being hovered or focused
  let pinnedImpact = null;  // impact the viewer clicked to zoom to

  const impacts = Array.from(document.querySelectorAll('.impact[data-src], .impact[data-tiles]')).map((el, i) => ({
    el,
    key: 'impact-' + i,
    stop: el.closest('.stop'),
    blurb: document.getElementById(el.getAttribute('aria-controls') || ''),
    src: el.dataset.src,
    color: (getComputedStyle(el).getPropertyValue('--c') || '#5eead4').trim(),
    marker: el.hasAttribute('data-marker'),
    bounds: null,   // [west, south, east, north] once loaded
    maxZoom: 11,
    layers: null,   // [{ id, props: [[paintProp, baseOpacity], ...] }] once loaded
    level: null     // last opacity multiplier applied (0 to 1)
  }));

  const toLL = b => [[b[0], b[1]], [b[2], b[3]]];
  const unionBounds = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
  const padBounds = (b, f) => {
    const dx = (b[2] - b[0]) * f, dy = (b[3] - b[1]) * f;
    return [b[0] - dx, b[1] - dy, b[2] + dx, b[3] + dy];
  };

  // Bounding box of everything a stop highlights (null until its files load)
  function layersExtent(stop) {
    let b = null;
    impacts.forEach(imp => {
      if (imp.stop === stop && imp.bounds) b = b ? unionBounds(b, imp.bounds) : imp.bounds.slice();
    });
    return b ? padBounds(b, 0.08) : null;
  }

  // Reads data-extent="west,south,east,north" (or "layers") -> [[w,s],[e,n]] or null
  function getExtent(el) {
    const raw = el && el.dataset.extent;
    if (!raw) return null;
    if (raw.trim() === 'layers') {
      const b = layersExtent(el);
      return b ? toLL(b) : null;
    }
    const n = raw.split(',').map(v => parseFloat(v));
    if (n.length !== 4 || n.some(isNaN)) {
      console.warn('Bad data-extent (need west,south,east,north):', raw, el);
      return null;
    }
    return [[n[0], n[1]], [n[2], n[3]]];
  }

  const overviewStop = stops.find(s => s.hasAttribute('data-overview'));
  const overviewExtent = getExtent(overviewStop) ||
    [[DEFAULT_OVERVIEW_EXTENT[0], DEFAULT_OVERVIEW_EXTENT[1]],
     [DEFAULT_OVERVIEW_EXTENT[2], DEFAULT_OVERVIEW_EXTENT[3]]];

  let map;
  try {
    map = new maplibregl.Map({
      container,
      // Esri satellite imagery + Esri boundaries/places labels on top. No API key needed.
      style: {
        version: 8,
        sources: {
          imagery: {
            type: 'raster',
            tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
            tileSize: 256,
            maxzoom: 18,
            attribution: 'Imagery &copy; Esri, Maxar, Earthstar Geographics, and the GIS User Community'
          },
          labels: {
            type: 'raster',
            tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}'],
            tileSize: 256,
            maxzoom: 13,
            attribution: 'Labels &copy; Esri'
          }
        },
        layers: [
          { id: 'imagery', type: 'raster', source: 'imagery',
            paint: { 'raster-brightness-max': IMAGERY_BRIGHTNESS } },
          { id: 'labels', type: 'raster', source: 'labels',
            paint: { 'raster-opacity': LABELS_OPACITY } }
        ]
      },
      bounds: overviewExtent,
      fitBoundsOptions: { padding: cardPadding() },
      // The map sits behind the scrolling page, so its own gestures are off normally.
      // Otherwise it would steal wheel and touch scrolling. Pins still work.
      // In ?tune mode you can drag it, and zoom with Ctrl + scroll (or pinch).
      interactive: TUNE,
      cooperativeGestures: TUNE,
      attributionControl: false
    });
    map.addControl(new maplibregl.AttributionControl({ compact: true }), 'top-right');
    // Start the credit collapsed (just the "i" button); tapping it expands it
    const attrib = container.querySelector('.maplibregl-ctrl-attrib');
    if (attrib) {
      attrib.classList.remove('maplibregl-compact-show');
      attrib.removeAttribute('open');
    }
    if (TUNE) {
      map.dragRotate.disable();
      map.touchZoomRotate.disableRotation();
    }
  } catch (err) {
    return fallback(err);
  }

  body.classList.add('journey-js');

  /* ---------- Pins ---------- */
  const pins = new Map(); // stop element -> pin element

  placed.forEach(stop => {
    const lng = parseFloat(stop.dataset.lng);
    const lat = parseFloat(stop.dataset.lat);
    const orgEl = stop.querySelector('.stop-org');
    const title = stop.querySelector('h2');
    const label = orgEl ? orgEl.textContent.trim() : '';

    const pin = document.createElement('button');
    pin.type = 'button';
    pin.className = 'pin';
    pin.setAttribute('aria-label', 'Go to ' + (title ? title.textContent.trim() + ', ' : '') + label);
    pin.innerHTML = '<span class="pin-dot"></span><span class="pin-label"></span>';
    pin.querySelector('.pin-label').textContent = label;

    pin.addEventListener('click', () => {
      stop.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center' });
    });

    new maplibregl.Marker({ element: pin, anchor: 'center' })
      .setLngLat([lng, lat])
      .addTo(map);

    pins.set(stop, pin);
  });

  /* ---------- Camera ---------- */
  // Flight time scales with how far the camera has to travel.
  function flightTier(target) {
    const c = map.getCenter();
    const t = Array.isArray(target) ? { lng: target[0], lat: target[1] } : target;
    const toRad = d => d * Math.PI / 180;
    const dLat = toRad(t.lat - c.lat);
    const dLng = toRad(t.lng - c.lng);
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(c.lat)) * Math.cos(toRad(t.lat)) * Math.sin(dLng / 2) ** 2;
    const km = 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
    return FLY_TIERS.find(t => km < t.maxKm);
  }

  function flyToCam(cam, offset, animate) {
    const tier = flightTier(cam.center);
    map.easeTo({
      center: cam.center,
      zoom: cam.zoom,
      offset,
      animate,
      duration: tier.ms,
      easing: tier.ease,
      essential: true
    });
  }

  function goTo(stop, instant) {
    const isOverview = stop.hasAttribute('data-overview');
    const extent = isOverview ? overviewExtent : getExtent(stop);
    const pad = cardPadding();

    // Work out the target camera ourselves so we can control the flight path.
    // (The card padding is applied by shifting the center, never stored on the map,
    // so extent-based and zoom-based stops behave the same.)
    let cam = null;
    let offset = [0, 0];
    if (extent) {
      cam = map.cameraForBounds(extent, { padding: pad, maxZoom: MAX_ZOOM });
    }
    if (!cam && stop.hasAttribute('data-lng')) {
      cam = {
        center: [parseFloat(stop.dataset.lng), parseFloat(stop.dataset.lat)],
        zoom: parseFloat(stop.dataset.zoom) || 8
      };
      offset = [(pad.left - pad.right) / 2, (pad.top - pad.bottom) / 2];
    }
    if (!cam) return;

    flyToCam(cam, offset, !(instant || reduceMotion));
  }

  /* ---------- Impact layers ---------- */
  function eachCoord(geom, fn) {
    if (!geom) return;
    if (geom.type === 'GeometryCollection') { geom.geometries.forEach(g => eachCoord(g, fn)); return; }
    (function walk(c) {
      if (typeof c[0] === 'number') fn(c);
      else c.forEach(walk);
    })(geom.coordinates);
  }

  // Works out what a GeoJSON file contains: its bounds, which geometry kinds, and polygon centers
  function inspectGeoJSON(data) {
    const feats = data.type === 'FeatureCollection' ? data.features
      : data.type === 'Feature' ? [data]
      : [{ type: 'Feature', properties: {}, geometry: data }];
    const kinds = { point: false, line: false, poly: false };
    const centers = [];
    let b = [Infinity, Infinity, -Infinity, -Infinity];

    const mark = g => {
      if (!g) return;
      if (g.type === 'GeometryCollection') g.geometries.forEach(mark);
      else if (/Point/.test(g.type)) kinds.point = true;
      else if (/LineString/.test(g.type)) kinds.line = true;
      else if (/Polygon/.test(g.type)) kinds.poly = true;
    };

    feats.forEach(f => {
      const g = f.geometry;
      if (!g) return;
      mark(g);
      let fb = [Infinity, Infinity, -Infinity, -Infinity];
      eachCoord(g, c => {
        fb = [Math.min(fb[0], c[0]), Math.min(fb[1], c[1]), Math.max(fb[2], c[0]), Math.max(fb[3], c[1])];
      });
      if (!isFinite(fb[0])) return;
      b = unionBounds(b, fb);
      if (/Polygon/.test(g.type)) {
        centers.push({ type: 'Feature', properties: {},
          geometry: { type: 'Point', coordinates: [(fb[0] + fb[2]) / 2, (fb[1] + fb[3]) / 2] } });
      }
    });

    return { bounds: isFinite(b[0]) ? b : null, kinds, centers };
  }

  function addImpactLayers(imp, data, info) {
    const src = imp.key;
    const color = imp.color;
    const fade = reduceMotion ? 0 : IMPACT_FADE_MS;
    const layers = [];
    // Optional per-feature colors (data-color-by + data-colors)
    let pointColor = color;
    const colorBy = imp.el.dataset.colorBy;
    if (colorBy && imp.el.dataset.colors) {
      try {
        const palette = {};
        Object.entries(JSON.parse(imp.el.dataset.colors))
          .forEach(([k, v]) => { palette[k.trim().toLowerCase()] = v; });
        pointColor = ['match', ['downcase', ['to-string', ['get', colorBy]]],
          ...Object.entries(palette).flat(), color];
        const seen = new Set((data.features || []).map(f => String((f.properties || {})[colorBy]).toLowerCase()));
        const missing = [...seen].filter(v => !(v in palette));
        if (missing.length) console.warn('No color set for ' + colorBy + ' values:', missing);
      } catch (e) { console.warn('Bad data-colors JSON', e); }
    }
    map.addSource(src, { type: 'geojson', data });

    // Adds a layer that starts invisible; opacity is driven by refreshImpacts()
    function add(suffix, def, props, source) {
      const paint = Object.assign({}, def.paint);
      props.forEach(([p]) => { paint[p] = 0; paint[p + '-transition'] = { duration: fade }; });
      const id = src + '-' + suffix;
      map.addLayer(Object.assign({ id, source: source || src }, def, { paint }));
      layers.push({ id, props });
    }

    const isPoint = ['==', ['geometry-type'], 'Point']; // circle layers would also draw every vertex of lines and polygons
    const lineWidth = (a, b, c) => ['interpolate', ['linear'], ['zoom'], 4, a, 8, b, 12, c];

    if (info.kinds.poly) {
      const fillBase = parseFloat(imp.el.dataset.fill);
      add('fill', { type: 'fill', paint: { 'fill-color': color } },
        [['fill-opacity', isNaN(fillBase) ? 0.28 : fillBase]]);
    }
    if (info.kinds.poly || info.kinds.line) {
      const round = { 'line-join': 'round', 'line-cap': 'round' };
      add('glow', { type: 'line', layout: round,
        paint: { 'line-color': color, 'line-width': lineWidth(5, 9, 14), 'line-blur': 4 } },
        [['line-opacity', 0.4]]);
      add('line', { type: 'line', layout: round,
        paint: { 'line-color': color, 'line-width': lineWidth(1.5, 2.5, 4) } },
        [['line-opacity', 1]]);
    }
    if (info.kinds.point) {
      add('point-glow', { type: 'circle', filter: isPoint,
        paint: { 'circle-color': pointColor, 'circle-radius': 13, 'circle-blur': 0.8 } },
        [['circle-opacity', 0.4]]);
      add('point', { type: 'circle', filter: isPoint,
        paint: { 'circle-color': pointColor, 'circle-radius': 5, 'circle-stroke-width': 1.5, 'circle-stroke-color': '#ffffff' } },
        [['circle-opacity', 1], ['circle-stroke-opacity', 1]]);
    }
    // Dots at polygon centers, only while zoomed out (small reservoirs vanish otherwise)
    if (imp.marker && info.centers.length) {
      const csrc = src + '-centers';
      map.addSource(csrc, { type: 'geojson', data: { type: 'FeatureCollection', features: info.centers } });
      add('center-glow', { type: 'circle', maxzoom: 8,
        paint: { 'circle-color': color, 'circle-radius': 13, 'circle-blur': 0.8 } },
        [['circle-opacity', 0.4]], csrc);
      add('center', { type: 'circle', maxzoom: 8,
        paint: { 'circle-color': color, 'circle-radius': 5, 'circle-stroke-width': 1.5, 'circle-stroke-color': '#ffffff' } },
        [['circle-opacity', 1], ['circle-stroke-opacity', 1]], csrc);
    }

    imp.layers = layers;
    imp.bounds = info.bounds;
    imp.maxZoom = (info.kinds.poly || info.kinds.line) ? 11 : 9;
  }

  // Only the clicked phrase's layer is fully shown. Hovering gives a faint preview.
  function refreshImpacts() {
    impacts.forEach(imp => {
      let level = 0;
      if (imp.stop === activeStop) {
        if (imp === pinnedImpact) level = 1;
        else if (imp === hoverImpact) level = IMPACT_PREVIEW;
      }

      if (imp.layers && imp.level !== level) {
        imp.layers.forEach(({ id, props }) => {
          props.forEach(([prop, base]) => map.setPaintProperty(id, prop, base * level));
        });
        imp.level = level;
      }

      const on = imp === pinnedImpact;
      imp.el.classList.toggle('is-pinned', on);
      imp.el.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (imp.blurb) imp.blurb.hidden = !on;

      // Hide the job pins while a layer is selected
      container.classList.toggle('hide-pins', !!pinnedImpact);
    });
  }

  function togglePin(imp) {
    if (imp.stop !== activeStop) {
      imp.stop.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center' });
      return;
    }
    pinnedImpact = (pinnedImpact === imp) ? null : imp;
    if (!pinnedImpact) hoverImpact = null;
    refreshImpacts();
    // On phones, scroll the card so the opened blurb is in view
    const card = imp.el.closest('.stop-card');
    if (pinnedImpact && imp.blurb && card && isMobile()) {
      const top = imp.blurb.getBoundingClientRect().top - card.getBoundingClientRect().top + card.scrollTop - 12;
      card.scrollTo({ top, behavior: reduceMotion ? 'auto' : 'smooth' });
    }
    if (pinnedImpact && imp.bounds) {
      const cam = map.cameraForBounds(toLL(padBounds(imp.bounds, 0.1)), { padding: cardPadding(), maxZoom: imp.maxZoom });
      if (cam) flyToCam(cam, [0, 0], !reduceMotion);
    } else {
      goTo(activeStop);
    }
  }

  impacts.forEach(imp => {
    const over = () => { if (imp.stop === activeStop) { hoverImpact = imp; refreshImpacts(); } };
    const out = () => { if (hoverImpact === imp) { hoverImpact = null; refreshImpacts(); } };
    imp.el.addEventListener('mouseenter', over);
    imp.el.addEventListener('mouseleave', out);
    imp.el.addEventListener('focus', over);
    imp.el.addEventListener('blur', out);
    imp.el.addEventListener('click', () => togglePin(imp));
    imp.el.addEventListener('keydown', e => {            // <-- new
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); togglePin(imp); }
    });
  });

  // Raster layer from a folder of XYZ tiles (data-tiles, data-bounds, data-maxzoom)
  function addRasterImpact(imp) {
    const d = imp.el.dataset;
    const b = (d.bounds || '').split(',').map(parseFloat);
    const hasBounds = b.length === 4 && !b.some(isNaN);
    const maxzoom = parseInt(d.maxzoom, 10) || 12;
    const fade = reduceMotion ? 0 : IMPACT_FADE_MS;

    const source = { type: 'raster', tiles: [d.tiles], tileSize: 256, minzoom: parseInt(d.minzoom, 10) || 0, maxzoom };
    if (hasBounds) source.bounds = b;
    map.addSource(imp.key, source);

    const id = imp.key + '-raster';
    map.addLayer({
      id, type: 'raster', source: imp.key,
      paint: {
        'raster-opacity': 0,
        'raster-opacity-transition': { duration: fade },
        'raster-resampling': 'nearest'
      }
    }, 'labels'); // under the place-name labels so they stay readable

    imp.layers = [{ id, props: [['raster-opacity', 1]] }];
    imp.bounds = hasBounds ? b : null;
    imp.maxZoom = Math.min(MAX_ZOOM, maxzoom + 1);
  }

    function loadImpacts() {
      impacts.forEach(imp => {
        if (imp.el.dataset.tiles) {            // raster: no file to fetch
          addRasterImpact(imp);
          refreshImpacts();
          if (activeStop && imp.stop === activeStop && activeStop.dataset.extent === 'layers' && !pinnedImpact) goTo(activeStop);
          return;
        }
        fetch(imp.src)
          .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
          .then(data => {
            addImpactLayers(imp, data, inspectGeoJSON(data));
            refreshImpacts();
            if (activeStop && imp.stop === activeStop && activeStop.dataset.extent === 'layers' && !pinnedImpact) {
              goTo(activeStop);
            }
          })
          .catch(err => console.warn('Impact layer not loaded:', imp.src, err));
      });
    }

  /* ---------- Active stop tracking ---------- */
  function activate(stop, instant) {
    if (stop === activeStop) return;
    activeStop = stop;
    hoverImpact = null;
    pinnedImpact = null;

    const isOverview = stop.hasAttribute('data-overview');
    stops.forEach(s => s.classList.toggle('is-active', s === stop));
    pins.forEach((pin, s) => {
      pin.classList.toggle('is-active', s === stop);
      pin.classList.toggle('is-lit', isOverview); // every pin glows on the intro view
    });

    refreshImpacts();
    goTo(stop, instant);
    if (TUNE) updateTune();
  }

  function start() {
    // The stop crossing the middle band of the viewport becomes active.
    const observer = new IntersectionObserver(entries => {
      entries.forEach(entry => {
        if (entry.isIntersecting) activate(entry.target);
      });
    }, { rootMargin: isMobile() ? '-55% 0px -15% 0px' : '-45% 0px -45% 0px', threshold: 0 });

    stops.forEach(s => observer.observe(s));
    activate(stops[0], true); // first view appears instantly, no zoom-in on load
    loadImpacts();
  }

  if (map.loaded()) start();
  else map.once('load', start);

  window.addEventListener('resize', () => {
    map.resize();
    if (activeStop) {
      const keep = activeStop;
      activeStop = null;
      activate(keep, true);
    }
    if (TUNE) updateTune();
  });

  /* ---------- ?tune helper ---------- */
  let updateTune = function () {};

  if (TUNE) {
    // Dashed box = the part of the map not covered by the card. That's what data-extent frames.
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;z-index:3;pointer-events:none;border:2px dashed rgba(94,234,212,.9);border-radius:6px';
    document.body.appendChild(box);

    const panel = document.createElement('div');
    panel.style.cssText = 'position:fixed;z-index:100;right:12px;top:calc(var(--nav-h, 3.25rem) + 3rem);' +
      'width:min(340px,calc(100% - 24px));padding:12px 14px;background:rgba(10,12,18,.94);color:#f1f5f9;' +
      'border:1px solid rgba(255,255,255,.25);border-radius:10px;font:13px/1.45 system-ui,sans-serif';
    panel.innerHTML =
      '<strong>Extent helper</strong>' +
      '<div data-t="stop" style="color:#cbd5e1;margin:2px 0 6px"></div>' +
      '<code data-t="code" style="display:block;margin-bottom:8px;word-break:break-all"></code>' +
      '<button type="button" data-t="copy" style="padding:4px 12px;border-radius:999px;border:0;background:#5eead4;color:#06201c;font-weight:700;cursor:pointer">Copy</button>' +
      '<div style="margin-top:8px;color:#94a3b8">Drag the map, Ctrl + scroll to zoom. Frame what you want inside the dashed box, then paste into that stop.</div>';
    document.body.appendChild(panel);

    const codeEl = panel.querySelector('[data-t="code"]');
    const stopEl = panel.querySelector('[data-t="stop"]');
    const copyBtn = panel.querySelector('[data-t="copy"]');

    updateTune = function () {
      const p = cardPadding();
      const w = container.clientWidth;
      const h = container.clientHeight;
      box.style.left = p.left + 'px';
      box.style.top = p.top + 'px';
      box.style.right = p.right + 'px';
      box.style.bottom = p.bottom + 'px';

      const sw = map.unproject([p.left, h - p.bottom]);
      const ne = map.unproject([w - p.right, p.top]);
      const ext = [sw.lng, sw.lat, ne.lng, ne.lat].map(n => n.toFixed(2)).join(',');
      codeEl.textContent = 'data-extent="' + ext + '"';
      stopEl.textContent = 'For: ' + (activeStop
        ? (activeStop.hasAttribute('data-overview') ? 'intro (data-overview)' : '#' + (activeStop.id || '(stop)'))
        : '');
    };

    copyBtn.addEventListener('click', () => {
      const text = codeEl.textContent;
      const done = () => { copyBtn.textContent = 'Copied'; setTimeout(() => (copyBtn.textContent = 'Copy'), 1200); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, () => window.prompt('Copy:', text));
      else window.prompt('Copy:', text);
    });

    map.on('move', updateTune);
    map.once('load', updateTune);
  }
})();