/* WatchTower globe↔map — a D3 projection that morphs an orthographic globe into
   a flat equirectangular map and back. Ported from the React/D3 component to
   self-contained vanilla JS for the static site. Styled to the dark theme
   (brand yellow landmasses, slate ocean) instead of the generic grey.

   Deps (CDN): d3 + topojson-client. World borders from world-atlas@2.
   Progressive: if d3/topojson or the data fail to load, the section just shows
   nothing extra — the rest of the page is unaffected.

   Reused idea for the app: the core interpolateProjection + render is framework-
   free, so the dashboard can drop machine markers onto the same projection. */
(function () {
  'use strict';

  function boot() {
    var mount = document.getElementById('wt-globe');
    if (!mount || typeof d3 === 'undefined' || typeof topojson === 'undefined') return;

    var W = 760, H = 460;
    var BRAND_YELLOW = '#fcd34d';
    var LAND = 'rgba(252, 211, 77, 0.14)';   // subtle filled landmass
    var STROKE = 'rgba(252, 211, 77, 0.55)'; // land borders
    var GRID = 'rgba(159, 176, 204, 0.18)';  // graticule
    var SPHERE = 'rgba(159, 176, 204, 0.35)'; // globe outline

    var svg = d3.select(mount).append('svg')
      .attr('viewBox', '0 0 ' + W + ' ' + H)
      .attr('preserveAspectRatio', 'xMidYMid meet')
      .attr('width', '100%').attr('height', '100%')
      .style('cursor', 'grab')
      .style('touch-action', 'none');

    // Blend orthographic (globe) ↔ equirectangular (flat map).
    function interpolateProjection(raw0, raw1) {
      var mutate = d3.geoProjectionMutator(function (t) {
        return function (x, y) {
          var a = raw0(x, y), b = raw1(x, y);
          return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
        };
      });
      var t = 0;
      var proj = mutate(t);
      proj.alpha = function (_) { return arguments.length ? mutate((t = +_)) : t; };
      return proj;
    }

    var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    var state = {
      progress: 0,          // 0 = globe, 1 = flat map
      rot: [0, -8],         // [lambda, phi]
      dragging: false,
      last: [0, 0],
      world: null,
      animating: false,
      autoSpin: !reduceMotion,
    };

    var scale = d3.scaleLinear().domain([0, 1]).range([205, 118]);

    function render() {
      if (!state.world) return;
      var alpha = Math.pow(state.progress, 0.5);
      var projection = interpolateProjection(d3.geoOrthographicRaw, d3.geoEquirectangularRaw)
        .scale(scale(alpha))
        .translate([W / 2, H / 2])
        .rotate([state.rot[0], state.rot[1]])
        .precision(0.1);
      projection.alpha(alpha);
      var path = d3.geoPath(projection);

      svg.selectAll('*').remove();

      // ocean disc (only meaningful as a globe; fades as it flattens)
      svg.append('path').datum({ type: 'Sphere' }).attr('d', path)
        .attr('fill', 'rgba(17, 26, 46, 0.65)').attr('stroke', 'none')
        .attr('opacity', 1 - state.progress * 0.65);

      // graticule
      try {
        var grat = d3.geoGraticule()();
        svg.append('path').datum(grat).attr('d', path)
          .attr('fill', 'none').attr('stroke', GRID).attr('stroke-width', 1).attr('opacity', 0.9);
      } catch (e) { /* ignore */ }

      // land
      svg.selectAll('.c').data(state.world).enter().append('path')
        .attr('d', function (d) {
          var s = path(d);
          return (s && s.indexOf('NaN') === -1 && s.indexOf('Infinity') === -1) ? s : '';
        })
        .attr('fill', LAND).attr('stroke', STROKE).attr('stroke-width', 0.8);

      // sphere outline on top
      svg.append('path').datum({ type: 'Sphere' }).attr('d', path)
        .attr('fill', 'none').attr('stroke', SPHERE).attr('stroke-width', 1);
    }

    // ── drag to rotate ──
    function clientXY(ev) {
      var r = svg.node().getBoundingClientRect();
      var src = ev.touches ? ev.touches[0] : ev;
      return [(src.clientX - r.left) / r.width * W, (src.clientY - r.top) / r.height * H];
    }
    function down(ev) { state.dragging = true; state.autoSpin = false; state.last = clientXY(ev); svg.style('cursor', 'grabbing'); }
    function move(ev) {
      if (!state.dragging) return;
      ev.preventDefault();
      var cur = clientXY(ev);
      var dx = cur[0] - state.last[0], dy = cur[1] - state.last[1];
      var sens = state.progress < 0.5 ? 0.5 : 0.25;
      state.rot = [state.rot[0] + dx * sens, Math.max(-90, Math.min(90, state.rot[1] - dy * sens))];
      state.last = cur; render();
    }
    function up() { state.dragging = false; svg.style('cursor', 'grab'); }

    svg.on('mousedown', down).on('touchstart', down);
    window.addEventListener('mousemove', move, { passive: false });
    window.addEventListener('touchmove', move, { passive: false });
    window.addEventListener('mouseup', up);
    window.addEventListener('touchend', up);

    // ── morph animation (button) ──
    function morph() {
      if (state.animating) return;
      state.animating = true; state.autoSpin = false;
      var from = state.progress, to = from < 0.5 ? 1 : 0, start = performance.now(), dur = 1800;
      function step(now) {
        var t = Math.min((now - start) / dur, 1);
        var e = t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t;
        state.progress = from + (to - from) * e;
        render();
        if (t < 1) requestAnimationFrame(step); else { state.animating = false; }
      }
      requestAnimationFrame(step);
    }
    var btn = document.getElementById('wt-globe-toggle');
    if (btn) {
      btn.addEventListener('click', function () {
        morph();
        btn.textContent = state.progress < 0.5 ? 'Flatten to map' : 'Back to globe';
      });
    }

    // ── gentle auto-spin when idle (globe mode, motion-ok) ──
    function spin() {
      if (state.autoSpin && !state.dragging && state.progress < 0.5) {
        state.rot = [state.rot[0] + 0.18, state.rot[1]];
        render();
      }
      requestAnimationFrame(spin);
    }

    // load world borders, then render + spin
    d3.json('https://cdn.jsdelivr.net/npm/world-atlas@2/countries-110m.json')
      .then(function (world) {
        state.world = topojson.feature(world, world.objects.countries).features;
        render();
        if (!reduceMotion) requestAnimationFrame(spin);
      })
      .catch(function () { /* progressive: leave the slot empty */ });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
