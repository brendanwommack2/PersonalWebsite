/* =========================================================
   experience-map.js
   Fixed background map that flies to each .stop as you scroll.
   Save as js/experience-map.js

   Per-stop control lives in experience.html:
     data-lng / data-lat : where the pin sits
     data-extent         : "west,south,east,north" box to show (preferred)
     data-zoom           : fallback if there is no data-extent (centers on the pin)
   The intro <li data-overview> can take a data-extent too.

   Tip: open experience.html?tune to get a helper that shows the
   extent for whatever you're looking at, ready to copy.
   ========================================================= */
(function () {
  'use strict';

  /* ---------- Settings you may want to tweak ---------- */
  const DEFAULT_OVERVIEW_EXTENT = [-120, 31, -70, 45]; // used if the intro has no data-extent
  // Camera flight time. Short hops take FLY_MS_MIN; the longest hops take FLY_MS_MAX.
  // Bigger numbers = slower pans.
  const FLY_MS_MIN = 4000;
  const FLY_MS_MAX = 8000;
  const FLY_MAX_DISTANCE_KM = 5000; // a hop this long (or longer) uses FLY_MS_MAX
  const IMAGERY_BRIGHTNESS = 0.85; // 1 = full brightness; lower to darken the satellite
  const LABELS_OPACITY = 0.5;      // state lines + place names; lower to make them subtler
  const MAX_ZOOM = 16;             // never zoom closer than this, even for a tiny extent
  // During a flight the camera may dip this many zoom levels below the lower of the
  // start and end zoom. 0 = never zooms out more than needed; higher = bigger arc.
  const ZOOM_OUT_LIMIT = 1;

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

  // Reads data-extent="west,south,east,north" -> [[w,s],[e,n]] or null
  function getExtent(el) {
    const raw = el && el.dataset.extent;
    if (!raw) return null;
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
  function flightMs(target) {
    const c = map.getCenter();
    const t = Array.isArray(target) ? { lng: target[0], lat: target[1] } : target;
    const toRad = d => d * Math.PI / 180;
    const dLat = toRad(t.lat - c.lat);
    const dLng = toRad(t.lng - c.lng);
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(c.lat)) * Math.cos(toRad(t.lat)) * Math.sin(dLng / 2) ** 2;
    const km = 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
    const f = Math.min(1, km / FLY_MAX_DISTANCE_KM);
    return Math.round(FLY_MS_MIN + (FLY_MS_MAX - FLY_MS_MIN) * f);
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

    const animate = !(instant || reduceMotion);
    const opts = {
      center: cam.center,
      zoom: cam.zoom,
      offset,
      animate,
      duration: flightMs(cam.center),
      essential: true
    };
    // Without this, a long flight (say Virginia back to the intro) arcs out to a
    // near world-level view before coming back in.
    if (animate) opts.minZoom = Math.min(map.getZoom(), cam.zoom) - ZOOM_OUT_LIMIT;

    map.flyTo(opts);
  }

  /* ---------- Active stop tracking ---------- */
  let activeStop = null;

  function activate(stop, instant) {
    if (stop === activeStop) return;
    activeStop = stop;

    const isOverview = stop.hasAttribute('data-overview');
    stops.forEach(s => s.classList.toggle('is-active', s === stop));
    pins.forEach((pin, s) => {
      pin.classList.toggle('is-active', s === stop);
      pin.classList.toggle('is-lit', isOverview); // every pin glows on the intro view
    });

    goTo(stop, instant);
    if (TUNE) updateTune();
  }

  function start() {
    // The stop crossing the middle band of the viewport becomes active.
    const observer = new IntersectionObserver(entries => {
      entries.forEach(entry => {
        if (entry.isIntersecting) activate(entry.target);
      });
    }, { rootMargin: '-45% 0px -45% 0px', threshold: 0 });

    stops.forEach(s => observer.observe(s));
    activate(stops[0], true); // first view appears instantly, no zoom-in on load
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