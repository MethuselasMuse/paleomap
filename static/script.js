// PaleoMap Studio front end.
// Projection, graticule, scale bar and GeoJSON drawing follow the GEBCO Bathymetry
// Studio; the ocean raster and every reconstructed layer come from the Python
// backend (POST /api/render), so the browser only composites and labels.

const statusEl = document.getElementById('status');
const canvas = document.getElementById('mapCanvas');
const ctx = canvas.getContext('2d');
const $ = (id) => document.getElementById(id);

let lastRender = null;   // {age, extent, ...} of the map on the canvas

const SAMPLE_GEOJSON = {
  type: 'FeatureCollection',
  features: [
    { type: 'Feature', properties: { label: 'Cape Town' }, geometry: { type: 'Point', coordinates: [18.42, -33.92] } },
    { type: 'Feature', properties: { label: 'Buenos Aires' }, geometry: { type: 'Point', coordinates: [-58.38, -34.60] } },
    { type: 'Feature', properties: { label: 'Antananarivo' }, geometry: { type: 'Point', coordinates: [47.51, -18.88] } },
    { type: 'Feature', properties: { label: 'Mumbai' }, geometry: { type: 'Point', coordinates: [72.88, 19.08] } },
    { type: 'Feature', properties: { label: 'Perth' }, geometry: { type: 'Point', coordinates: [115.86, -31.95] } }
  ]
};

function setStatus(msg, isError = false) {
  statusEl.textContent = msg;
  statusEl.style.color = isError ? '#f87171' : '#60a5fa';
  (isError ? console.error : console.log)('[PaleoMap]', msg);
}

// --- STARTUP ---------------------------------------------------------------

$('geojsonText').value = JSON.stringify(SAMPLE_GEOJSON, null, 2);

function syncLandControls() {
  const relief = $('landStyle').value === 'relief';
  document.querySelectorAll('.flat-only').forEach(el => el.classList.toggle('hidden', relief));
  document.querySelectorAll('.relief-only').forEach(el => el.classList.toggle('hidden', !relief));
  $('reliefZ').disabled = !relief;
}
$('landStyle').addEventListener('change', () => { syncLandControls(); if (lastRender) render(); });
syncLandControls();

fetch('api/info').then(r => r.json()).then(info => {
  $('age').max = info.max_age; $('ageSlider').max = info.max_age;
  const ga = info.grid_ages;
  $('gridHint').textContent = ga.length
    ? `Seafloor age grids loaded for ${ga.length} ages (${ga[0]}–${ga[ga.length - 1]} Ma). Ages between grids use the nearest grid for the ocean floor only.`
    : 'No seafloor age grids found: the ocean will be drawn flat.';
  if (!info.has_faults) {
    $('showFaults').disabled = true;
    $('showFaults').parentElement.title = 'data/active_faults.geojson not found';
  }
  setStatus('Ready. Paste or upload GeoJSON markers, choose an age and a box, then Render.');
}).catch(err => setStatus(`Backend not reachable: ${err.message}. Start it with "python app.py".`, true));

// --- INPUT HANDLERS ---------------------------------------------------------

$('age').addEventListener('input', () => { $('ageSlider').value = $('age').value; });
$('ageSlider').addEventListener('input', () => { $('age').value = $('ageSlider').value; });
$('ageSlider').addEventListener('change', () => render());

$('geojsonFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    $('geojsonText').value = await file.text();
    setStatus(`Loaded ${file.name} into the marker editor.`);
  } catch (err) {
    setStatus(`Error reading GeoJSON file: ${err.message}`, true);
  }
});

$('renderBtn').addEventListener('click', () => render());
['antipode', 'legend', 'showPlateNames'].forEach(id => $(id).addEventListener('change', () => { if (lastRender) render(); }));

$('downloadBtn').addEventListener('click', () => {
  if (!lastRender) { setStatus('Nothing to download yet. Render first.', true); return; }
  canvas.toBlob((blob) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = lastRender.age > 0 ? `paleomap-${lastRender.age}Ma.png` : 'paleomap-present.png';
    a.click();
    URL.revokeObjectURL(url);
  }, 'image/png');
});

$('globeBtn').addEventListener('click', () => {
  $('west').value = -180; $('east').value = 180; $('south').value = -90; $('north').value = 90;
  $('projection').value = 'equirectangular';
});

$('fitBtn').addEventListener('click', async () => {
  const parsed = parseUserGeoJSON();
  if (parsed.error) { setStatus(parsed.error, true); return; }
  if (!parsed.geo) { setStatus('Paste some markers first.', true); return; }
  try {
    const res = await fetch('api/fitbox', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ geojson: parsed.geo, age: parseFloat($('age').value) || 0 })
    });
    const box = await res.json();
    if (box.error) throw new Error(box.error);
    for (const k of ['west', 'east', 'south', 'north']) $(k).value = box[k].toFixed(1);
    setStatus('Box fitted to the markers at this age.');
  } catch (err) { setStatus(`Fit failed: ${err.message}`, true); }
});

// --- PROJECTION MATH (same as GEBCO Studio) -------------------------------

function mercatorY(latDeg) {
  const rad = Math.max(-85, Math.min(85, latDeg)) * Math.PI / 180;
  return Math.log(Math.tan(Math.PI / 4 + rad / 2));
}

function computeDimensions(extent, outW, proj) {
  const lonSpan = extent.east - extent.west;
  if (proj === 'mercator') {
    const yMin = mercatorY(extent.south);
    const yMax = mercatorY(extent.north);
    const aspect = (yMax - yMin) / (lonSpan * Math.PI / 180);
    return { outW, outH: Math.round(outW * aspect), yMin, yMax };
  }
  const meanLatRad = ((extent.south + extent.north) / 2) * Math.PI / 180;
  const latSpan = extent.north - extent.south;
  const aspect = latSpan / (lonSpan * Math.max(0.2, Math.cos(meanLatRad)));
  return { outW, outH: Math.round(outW * aspect) };
}

// NOTE: equirectangular here stretches x by cos(mean latitude); the backend's
// pixel grid only needs the extent and pixel counts, so the two always agree.

function parseUserGeoJSON() {
  const raw = $('geojsonText').value.trim();
  if (!raw) return { geo: null };
  try { return { geo: JSON.parse(raw) }; } catch (err) {
    try { return { geo: JSON.parse(`{${raw}}`) }; } catch (_) {
      return { error: `GeoJSON Parse Error: ${err.message}` };
    }
  }
}

function readExtent() {
  const extent = {
    west: parseFloat($('west').value), east: parseFloat($('east').value),
    south: parseFloat($('south').value), north: parseFloat($('north').value)
  };
  if (Object.values(extent).some(Number.isNaN)) return { error: 'One or more extent coordinates are not valid numbers.' };
  if (extent.west >= extent.east) return { error: `West (${extent.west}°) must be less than East (${extent.east}°).` };
  if (extent.south >= extent.north) return { error: `South (${extent.south}°) must be less than North (${extent.north}°).` };
  if (extent.south < -90 || extent.north > 90) return { error: 'Latitude must be between -90° and 90°.' };
  if (extent.east - extent.west > 360) return { error: 'The box cannot span more than 360° of longitude.' };
  return { extent };
}

function loadImage(b64) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not decode the ocean image from the backend.'));
    img.src = `data:image/png;base64,${b64}`;
  });
}

// --- MAIN RENDER ------------------------------------------------------------

async function render() {
  const ex = readExtent();
  if (ex.error) { setStatus(`Error: ${ex.error}`, true); return; }
  const extent = ex.extent;
  const age = Math.max(0, parseFloat($('age').value) || 0);
  const outW = parseInt($('outWidth').value, 10);
  const proj = $('projection').value;
  const style = $('style').value;
  const parsed = parseUserGeoJSON();
  if (parsed.error) { setStatus(parsed.error, true); return; }

  const dims = computeDimensions(extent, outW, proj);
  const layers = {
    continents: $('showContinents').checked,
    coastlines: $('showCoastlines').checked,
    plates: $('showPlates').checked,
    faults: $('showFaults').checked && !$('showFaults').disabled,
    plateNames: $('showPlateNames').checked
  };
  const body = {
    age, extent, outW: dims.outW, outH: dims.outH, proj, style, layers,
    shade: {
      zFactor: parseFloat($('zFactor').value), azimuth: parseFloat($('azimuth').value),
      altitude: parseFloat($('altitude').value), multidir: $('multidir').checked
    },
    plateNameMinArea: parseFloat($('plateNameMinArea').value) || 0,
    landStyle: $('landStyle').value,
    reliefZ: parseFloat($('reliefZ').value) || 0,
    geojson: parsed.geo,
    tracks: $('tracks').checked,
    trackStep: parseFloat($('trackStep').value) || 5
  };

  $('renderBtn').disabled = true;
  setStatus(layers.faults ? 'Rendering (the first fault render assigns plates to ~16k faults; allow up to a minute)...' : 'Rendering...');
  const t0 = performance.now();
  try {
    const res = await fetch('api/render', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error);

    canvas.width = dims.outW;
    canvas.height = dims.outH;

    const projectFull = (lon, lat) => {
      let adjLon = lon;
      if (extent.east > 180 && adjLon < extent.east - 360) adjLon += 360;
      else if (extent.west < -180 && adjLon > extent.west + 360) adjLon -= 360;
      const x = ((adjLon - extent.west) / (extent.east - extent.west)) * dims.outW;
      const y = proj === 'mercator'
        ? ((dims.yMax - mercatorY(lat)) / (dims.yMax - dims.yMin)) * dims.outH
        : ((extent.north - lat) / (extent.north - extent.south)) * dims.outH;
      return [x, y, adjLon];
    };
    const project = (lon, lat) => projectFull(lon, lat).slice(0, 2);

    // 1. ocean: base colour for gaps (rifts, missing grid), then the backend raster
    ctx.fillStyle = gapColor(style);
    ctx.fillRect(0, 0, dims.outW, dims.outH);
    const oceanImg = await loadImage(data.ocean_png);
    ctx.drawImage(oceanImg, 0, 0, dims.outW, dims.outH);

    // 2. continental crust / shelves, then land
    const lw = Math.max(1, dims.outW * 0.00045);
    const reliefLand = !!data.land_png;
    if (reliefLand) ctx.drawImage(await loadImage(data.land_png), 0, 0, dims.outW, dims.outH);
    if (data.continents) fillPolygons(ctx, data.continents, projectFull, $('shelfColor').value, null, 0);
    if (data.coastlines) fillPolygons(ctx, data.coastlines, projectFull, $('landColor').value, null, 0);

    // 3. faults and plate boundaries
    if (data.faults) {
      drawGeoJSONData(ctx, data.faults, projectFull, {
        color: 'rgba(185, 28, 28, 0.8)', lineWidth: Math.max(1, dims.outW * 0.0004), pointRadius: 0, showLabels: false
      });
    }
    if (data.plates) drawPlateBoundaries(ctx, data.plates, projectFull, dims);

    // 4. graticule
    const furniture = $('legend').checked;
    if (furniture) drawGraticule(ctx, extent, dims, project);

    // 4b. plate names (placed before marker labels so markers steer around them);
    // furniture boxes are reserved first so no label lands under them
    placedLabels = [];
    const bottomReserve = furniture ? Math.round(Math.max(22, Math.round(dims.outW * 0.0115)) * 2.1) : 0;
    const attribOpt = { faults: !!data.faults, style, relief: !!data.land_png };
    if (furniture) placedLabels.push(drawScaleBar(ctx, extent, dims, bottomReserve, true));
    if ($('attribution').checked) placedLabels.push(drawAttribution(ctx, dims, attribOpt, bottomReserve, true));
    if (data.points) {
      const rr = (parseFloat($('pointRadius').value) || 6) * Math.max(1, dims.outW / 1200) + 1;
      for (const f of data.points.features) {
        if (!f.geometry || f.geometry.type !== 'Point') continue;
        const [px, py] = projectFull(...f.geometry.coordinates);
        placedLabels.push({ x1: px - rr, y1: py - rr, x2: px + rr, y2: py + rr });
      }
    }
    if (data.plate_names) drawPlateNames(ctx, data.plate_names, projectFull, dims);

    // 5. markers (and motion paths)
    const legendOpt = { style, reliefLand, age: data.age, plates: !!data.plates, faults: !!data.faults, antipodes: $('antipode').checked && !!data.points };
    if (furniture) placedLabels.push(drawAgeLabel(ctx, dims, data.age, true));
    if (furniture) { const lb = drawLegend(ctx, dims, { ...legendOpt, measureOnly: true }); if (lb) placedLabels.push(lb); }
    let drawn = { count: 0, antipodes: 0 };
    if (data.points) drawn = drawMarkers(ctx, data.points, projectFull, dims);

    // 6. furniture
    if (furniture) {
      drawScaleBar(ctx, extent, dims, bottomReserve);
      drawAgeLabel(ctx, dims, data.age);
      drawLegend(ctx, dims, legendOpt);
    }
    if ($('attribution').checked) drawAttribution(ctx, dims, attribOpt, bottomReserve);

    lastRender = { age: data.age, extent };
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    const notes = (data.messages || []).join(' | ');
    setStatus(`Rendered ${dims.outW}×${dims.outH} px at ${data.age > 0 ? data.age + ' Ma' : 'present day'} in ${secs}s` +
      (data.points ? ` | ${drawn.count} marker(s)` + (drawn.antipodes ? ` + ${drawn.antipodes} antipode(s)` : '') + ' drawn' : '') + (notes ? ` | ${notes}` : ''), false);
  } catch (err) {
    setStatus(`Render error: ${err.message}`, true);
  } finally {
    $('renderBtn').disabled = false;
  }
}

const gapColor = (style) => style === 'age' ? '#d7dade' : '#2f6fae';

// --- LAYER DRAWING ----------------------------------------------------------

function ringPath(ctx, coords, projectFull) {
  let prev = null;
  coords.forEach(([lon, lat], idx) => {
    const [x, y, adjLon] = projectFull(lon, lat);
    const jump = prev !== null && Math.abs(adjLon - prev) > 180;
    if (idx === 0 || jump) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    prev = adjLon;
  });
}

function fillPolygons(ctx, fc, projectFull, fill, stroke, lineWidth) {
  ctx.save();
  ctx.fillStyle = fill;
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lineWidth; ctx.lineJoin = 'round'; }
  for (const f of fc.features) {
    const g = f.geometry;
    if (!g) continue;
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
    for (const poly of polys) {
      ctx.beginPath();
      poly.forEach(ring => { ringPath(ctx, ring, projectFull); ctx.closePath(); });
      ctx.fill('evenodd');
      if (stroke) ctx.stroke();
    }
  }
  ctx.restore();
}

const PLATE_STYLE = {
  subduction: { color: '#e11d48', dash: null, label: 'Subduction zone' },
  ridge: { color: '#fbbf24', dash: null, label: 'Spreading ridge' },
  transform: { color: '#e5e7eb', dash: null, label: 'Transform' },
  other: { color: '#f59e0b', dash: [8, 6], label: 'Other plate boundary' }
};

function drawPlateBoundaries(ctx, fc, projectFull, dims) {
  const lw = Math.max(1.6, dims.outW * 0.0008);
  for (const kind of ['other', 'transform', 'ridge', 'subduction']) {
    const st = PLATE_STYLE[kind];
    const sub = { type: 'FeatureCollection', features: fc.features.filter(f => f.properties.kind === kind) };
    drawGeoJSONData(ctx, sub, projectFull, { color: st.color, lineWidth: lw, pointRadius: 0, showLabels: false, dash: st.dash });
  }
}

function drawMarkers(ctx, fc, projectFull, dims) {
  const userRadius = parseFloat($('pointRadius').value) || 6;
  const userWidth = parseFloat($('lineWidth').value) || 2.5;
  const scaleFactor = Math.max(1, dims.outW / 1200);
  const color = $('overlayColor').value;

  // motion paths first, under the markers
  const tracks = fc.features.filter(f => f.properties && f.properties._track && f.geometry).map(f => ({
    type: 'Feature', properties: { color: (f.properties.color || color) },
    geometry: { type: 'LineString', coordinates: f.properties._track }
  }));
  if (tracks.length) {
    drawGeoJSONData(ctx, { type: 'FeatureCollection', features: tracks }, projectFull, {
      color, lineWidth: Math.max(1, userWidth * scaleFactor * 0.6), pointRadius: 0, showLabels: false, dash: [6, 5]
    });
    // small tick at each sampled step
    ctx.save();
    for (const t of tracks) {
      ctx.fillStyle = t.properties.color;
      for (const [lon, lat] of t.geometry.coordinates) {
        const [x, y] = projectFull(lon, lat);
        ctx.beginPath(); ctx.arc(x, y, Math.max(1.5, userRadius * scaleFactor * 0.25), 0, Math.PI * 2); ctx.fill();
      }
    }
    ctx.restore();
  }
  const live = { type: 'FeatureCollection', features: fc.features.filter(f => f.geometry) };
  let apCount = 0;
  if ($('antipode').checked) {
    const aps = antipodeFeatures(live);
    apCount = aps.features.length;
    drawGeoJSONData(ctx, aps, projectFull, {
      color, lineWidth: userWidth * scaleFactor, pointRadius: userRadius * scaleFactor, showLabels: true, hollow: true
    });
  }
  const r = drawGeoJSONData(ctx, live, projectFull, {
    color, lineWidth: userWidth * scaleFactor, pointRadius: userRadius * scaleFactor, showLabels: true
  });
  return { count: r.count, antipodes: apCount };
}

// Antipode of each point marker, taken from its position at the chosen age
// (the opposite end of a line through the Earth's centre): lat -> -lat, lon -> lon + 180.
function antipodeOf([lon, lat]) {
  let alon = lon + 180;
  if (alon > 180) alon -= 360;
  return [alon, -lat];
}

function antipodeFeatures(fc) {
  const out = [];
  for (const f of fc.features) {
    const g = f.geometry;
    if (!g || (g.type !== 'Point' && g.type !== 'MultiPoint')) continue;
    const p = f.properties || {};
    const name = p.label || p.name || p.title;
    const props = { color: p.color, label: name ? `ap- ${name}` : 'ap-' };
    if (g.type === 'Point') {
      out.push({ type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: antipodeOf(g.coordinates) } });
    } else {
      g.coordinates.forEach((c) => out.push({ type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: antipodeOf(c) } }));
    }
  }
  return { type: 'FeatureCollection', features: out };
}

// --- GRATICULE (GEBCO Studio) ----------------------------------------------

function drawGraticule(ctx, extent, dims, project) {
  const lonSpan = extent.east - extent.west;
  const latSpan = extent.north - extent.south;
  const niceStep = (span) => {
    const raw = span / 3;
    const candidates = [0.5, 1, 2, 5, 10, 15, 20, 30, 45, 60];
    return candidates.reduce((prev, curr) => Math.abs(curr - raw) < Math.abs(prev - raw) ? curr : prev);
  };
  const lonStep = niceStep(lonSpan);
  const latStep = niceStep(latSpan);
  const fontSize = Math.max(22, Math.round(dims.outW * 0.0115));
  const pad = Math.round(fontSize * 0.4);

  ctx.save();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.32)';
  ctx.lineWidth = Math.max(1.2, dims.outW * 0.0006);
  ctx.font = `700 ${fontSize}px sans-serif`;

  const drawEdgePill = (text, x, y, align, baseline) => {
    const m = ctx.measureText(text);
    const boxW = m.width + pad * 2;
    const boxH = fontSize + pad * 1.5;
    const bx = align === 'center' ? x - boxW / 2 : align === 'right' ? x - boxW : x;
    const by = baseline === 'top' ? y : baseline === 'bottom' ? y - boxH : y - boxH / 2;
    ctx.fillStyle = 'rgba(8, 19, 45, 0.78)';
    ctx.fillRect(bx, by, boxW, boxH);
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = align;
    ctx.textBaseline = baseline;
    const tx = align === 'center' ? x : align === 'right' ? x - pad : x + pad;
    const ty = baseline === 'top' ? y + pad * 0.75 : baseline === 'bottom' ? y - pad * 0.75 : y;
    ctx.fillText(text, tx, ty);
  };

  const startLon = Math.ceil((extent.west + lonStep * 0.15) / lonStep) * lonStep;
  for (let lon = startLon; lon <= extent.east - lonStep * 0.15; lon += lonStep) {
    const [x] = project(lon, extent.south);
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, dims.outH); ctx.stroke();
    const normLon = ((lon + 180) % 360 + 360) % 360 - 180;
    const label = normLon === 0 ? '0°' : Math.abs(normLon) === 180 ? '180°' :
      normLon > 0 ? `${normLon}°E` : `${Math.abs(normLon)}°W`;
    drawEdgePill(label, x, 8, 'center', 'top');
    drawEdgePill(label, x, dims.outH - 8, 'center', 'bottom');
  }
  const startLat = Math.ceil((extent.south + latStep * 0.15) / latStep) * latStep;
  for (let lat = startLat; lat <= extent.north - latStep * 0.15; lat += latStep) {
    const [, y] = project(extent.west, lat);
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(dims.outW, y); ctx.stroke();
    const label = lat === 0 ? '0°' : lat > 0 ? `${lat}°N` : `${Math.abs(lat)}°S`;
    drawEdgePill(label, 8, y, 'left', 'middle');
    drawEdgePill(label, dims.outW - 8, y, 'right', 'middle');
  }
  ctx.restore();
}

// --- SCALE BAR (GEBCO Studio, miles + km) ------------------------------------

function drawScaleBar(ctx, extent, dims, bottomReserve = 0, measureOnly = false) {
  const meanLatRad = ((extent.south + extent.north) / 2) * Math.PI / 180;
  const lonSpan = extent.east - extent.west;
  const totalKm = lonSpan * 111.32 * Math.max(0.05, Math.cos(meanLatRad));
  const targetKm = totalKm * 0.18;
  const niceSteps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 1500, 2000, 2500, 3000];
  const barKm = niceSteps.reduce((p, c) => Math.abs(c - targetKm) < Math.abs(p - targetKm) ? c : p);
  const barPx = (barKm / totalKm) * dims.outW;
  const fontSize = Math.max(18, Math.round(dims.outW * 0.009));
  const barH = Math.max(8, Math.round(dims.outW * 0.004));
  const pad = Math.round(fontSize * 0.65);
  const label = `${barKm.toLocaleString()} km (${Math.round(barKm * 0.621371).toLocaleString()} mi) at ${Math.round(Math.abs(meanLatRad * 180 / Math.PI))}°`;

  ctx.save();
  ctx.font = `700 ${fontSize}px sans-serif`;
  const textW = ctx.measureText(label).width;
  const boxW = Math.max(barPx, textW) + pad * 2;
  const boxH = fontSize + barH + pad * 2.2;
  const margin = Math.max(14, Math.round(dims.outW * 0.008));
  const bx = margin;
  const by = dims.outH - boxH - margin - bottomReserve;
  if (measureOnly) { ctx.restore(); return { x1: bx, y1: by, x2: bx + boxW, y2: by + boxH }; }
  ctx.fillStyle = 'rgba(8, 19, 45, 0.78)';
  ctx.fillRect(bx, by, boxW, boxH);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(bx, by, boxW, boxH);
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(label, bx + pad, by + pad * 0.75);
  const barX = bx + pad;
  const barY = by + pad * 0.75 + fontSize + pad * 0.5;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(barX, barY, barPx / 2, barH);
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(barX + barPx / 2, barY, barPx / 2, barH);
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = Math.max(1.5, dims.outW * 0.0007);
  ctx.strokeRect(barX, barY, barPx, barH);
  ctx.restore();
}

// --- AGE LABEL, LEGEND, ATTRIBUTION ------------------------------------------

function pill(ctx, x, y, w, h) {
  ctx.fillStyle = 'rgba(8, 19, 45, 0.80)';
  ctx.fillRect(x, y, w, h);
}

function drawAgeLabel(ctx, dims, age, measureOnly = false) {
  const text = age > 0 ? `${age} Ma` : 'Present day';
  const fontSize = Math.max(30, Math.round(dims.outW * 0.02));
  const margin = Math.max(14, Math.round(dims.outW * 0.008)) + Math.round(fontSize * 1.6);
  ctx.save();
  ctx.font = `800 ${fontSize}px sans-serif`;
  const w = ctx.measureText(text).width + fontSize;
  if (measureOnly) { ctx.restore(); return { x1: margin, y1: margin, x2: margin + w, y2: margin + fontSize * 1.5 }; }
  pill(ctx, margin, margin, w, fontSize * 1.5);
  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, margin + fontSize / 2, margin + fontSize * 0.78);
  ctx.restore();
}

function drawLegend(ctx, dims, opt) {
  const fontSize = Math.max(16, Math.round(dims.outW * 0.0075));
  const pad = Math.round(fontSize * 0.6);
  const rows = [];
  if (opt.reliefLand) {
    rows.push({ gradient: ['#3e763a', '#8a9054', '#c4ac78', '#567a4a', '#76806c'], label: 'Land: tropics → subtropics → temperate (illustrative)' });
    rows.push({ gradient: ['#968464', '#806e60', '#cdc8c4'], label: "Highlands (today's relief, GEBCO)" });
    if (opt.age <= 34) rows.push({ swatch: '#eef2f6', label: 'Ice sheet (illustrative)' });
    rows.push({ gradient: ['#b8e2ee', '#80c0de', '#3a78b6'], label: "Continental shelf (today's depth)" });
  } else {
    if ($('showCoastlines').checked) rows.push({ swatch: $('landColor').value, label: 'Land (present-day outline)' });
    if ($('showContinents').checked) rows.push({ swatch: $('shelfColor').value, label: 'Continental crust / shelf' });
  }
  rows.push({ swatch: gapColor(opt.style), label: 'No ocean-floor age (rifts, margins)' });
  if (opt.plates) for (const k of ['ridge', 'subduction', 'transform', 'other']) rows.push({ line: PLATE_STYLE[k].color, dash: PLATE_STYLE[k].dash, label: PLATE_STYLE[k].label });
  if (opt.faults) rows.push({ line: 'rgba(185, 28, 28, 0.9)', label: "Today's active faults (moved with plates)" });
  if (opt.antipodes) rows.push({ ring: $('overlayColor').value, label: 'ap- : antipode of a marker at this age' });
  const barRows = opt.style === 'age' ? 3.2 : 0;
  ctx.save();
  ctx.font = `600 ${fontSize}px sans-serif`;
  const textW = Math.max(fontSize * 14, ...rows.map(r => ctx.measureText(r.label).width + fontSize * 2.2));
  const w = textW + pad * 2;
  const h = (rows.length + barRows) * fontSize * 1.45 + pad * 2;
  const margin = Math.max(14, Math.round(dims.outW * 0.008)) + Math.round(fontSize * 2.2);
  const x = dims.outW - w - margin;
  const y = margin;
  if (!rows.length && !barRows) { ctx.restore(); return null; }
  if (opt.measureOnly) { ctx.restore(); return { x1: x, y1: y, x2: x + w, y2: y + h }; }
  pill(ctx, x, y, w, h);
  let cy = y + pad + fontSize * 0.7;
  ctx.textBaseline = 'middle';
  if (opt.style === 'age') {
    const bw = textW - fontSize, bh = fontSize * 0.8, bx = x + pad;
    const stops = [[0, '#fde725'], [20, '#a0da39'], [40, '#4ac16d'], [60, '#1fa187'], [90, '#277f8e'], [120, '#365c8d'], [150, '#46327e'], [200, '#440154']];
    const grad = ctx.createLinearGradient(bx, 0, bx + bw, 0);
    stops.forEach(([a, c]) => grad.addColorStop(a / 200, c));
    ctx.fillStyle = grad;
    ctx.fillRect(bx, cy - bh / 2, bw, bh);
    ctx.fillStyle = '#fff';
    ctx.font = `600 ${Math.round(fontSize * 0.85)}px sans-serif`;
    ctx.textAlign = 'left'; ctx.fillText('0', bx, cy + bh * 1.3);
    ctx.textAlign = 'right'; ctx.fillText('200+', bx + bw, cy + bh * 1.3);
    ctx.textAlign = 'center'; ctx.fillText('Ocean-floor age at this time (Myr)', bx + bw / 2, cy + bh * 2.6);
    ctx.textAlign = 'left';
    ctx.font = `600 ${fontSize}px sans-serif`;
    cy += barRows * fontSize * 1.45;
  }
  for (const r of rows) {
    const sx = x + pad;
    if (r.ring) {
      ctx.beginPath();
      ctx.arc(sx + fontSize * 0.7, cy, fontSize * 0.38, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.9)'; ctx.fill();
      ctx.strokeStyle = r.ring; ctx.lineWidth = Math.max(2, fontSize * 0.16); ctx.stroke();
    } else if (r.gradient) {
      const gw = fontSize * 1.4, gh = fontSize * 0.8;
      const gr = ctx.createLinearGradient(sx, 0, sx + gw, 0);
      r.gradient.forEach((c, i) => gr.addColorStop(i / (r.gradient.length - 1), c));
      ctx.fillStyle = gr;
      ctx.fillRect(sx, cy - fontSize * 0.4, gw, gh);
    } else if (r.swatch) {
      ctx.fillStyle = r.swatch;
      ctx.fillRect(sx, cy - fontSize * 0.4, fontSize * 1.4, fontSize * 0.8);
    } else {
      ctx.strokeStyle = r.line; ctx.lineWidth = Math.max(2, fontSize * 0.18);
      ctx.setLineDash(r.dash || []);
      ctx.beginPath(); ctx.moveTo(sx, cy); ctx.lineTo(sx + fontSize * 1.4, cy); ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.fillStyle = '#ffffff';
    ctx.fillText(r.label, sx + fontSize * 2, cy);
    cy += fontSize * 1.45;
  }
  ctx.restore();
}

function drawAttribution(ctx, dims, layers, bottomReserve = 0, measureOnly = false) {
  const parts = ['Plate model & seafloor ages: Müller et al. (2019), CC BY 4.0'];
  if (layers.style !== 'age') parts.push('Depth from age: Stein & Stein (1992)');
  if (layers.relief) parts.push('Relief: GEBCO Compilation Group (2025) GEBCO_2025 Grid');
  if (layers.faults) parts.push('Faults: Styron & Pagani (2020) / GEM, CC BY-SA 4.0');
  const text = parts.join(' | ');
  const fontSize = Math.max(16, Math.round(dims.outW * 0.0072));
  ctx.save();
  ctx.font = `600 ${fontSize}px sans-serif`;
  const metrics = ctx.measureText(text);
  const pad = Math.round(fontSize * 0.45);
  const x = dims.outW - metrics.width - pad * 2;
  const y = dims.outH - fontSize - pad * 2 - bottomReserve;
  if (measureOnly) { ctx.restore(); return { x1: x, y1: y, x2: x + metrics.width + pad * 2, y2: y + fontSize + pad * 2 }; }
  ctx.fillStyle = 'rgba(8, 19, 58, 0.78)';
  ctx.fillRect(x, y, metrics.width + pad * 2, fontSize + pad * 2);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(text, x + pad, y + fontSize + pad - 3);
  ctx.restore();
}

// --- PLATE NAMES ------------------------------------------------------------
// Centred at each plate's interior centroid; bigger plates get bigger type and go first.
// A name that would overlap a larger plate's name is left off.
function drawPlateNames(ctx, fc, projectFull, dims) {
  const base = Math.max(18, Math.round(dims.outW * 0.0105));
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const f of fc.features) {
    const [lon, lat] = f.geometry.coordinates;
    const [x, y] = projectFull(lon, lat);
    if (x < 0 || x > dims.outW || y < 0 || y > dims.outH) continue;
    const area = f.properties.area_mkm2 || 1;
    const size = Math.round(base * Math.min(1.8, Math.max(0.8, Math.sqrt(area / 20))));
    const text = f.properties.name.toUpperCase();
    ctx.font = `italic 700 ${size}px Georgia, serif`;
    const w = ctx.measureText(text).width + size * 0.15 * text.length;
    // keep the name inside the frame, then try nudging it up or down off other labels and marker dots
    const cx = Math.min(dims.outW - w / 2 - 6, Math.max(w / 2 + 6, x));
    const hit = (b) => placedLabels.some(p => !(b.x2 < p.x1 || b.x1 > p.x2 || b.y2 < p.y1 || b.y1 > p.y2));
    let b = null, cy = y;
    for (const dy of [0, 1.5, -1.5, 3, -3]) {
      const yy = Math.min(dims.outH - size, Math.max(size, y + dy * size));
      const cand = { x1: cx - w / 2, y1: yy - size * 0.7, x2: cx + w / 2, y2: yy + size * 0.7 };
      if (!hit(cand)) { b = cand; cy = yy; break; }
    }
    if (!b) continue;
    placedLabels.push(b);
    const x0 = cx, y0 = cy;
    if ('letterSpacing' in ctx) ctx.letterSpacing = `${Math.round(size * 0.15)}px`;
    ctx.lineWidth = Math.max(3, size * 0.2);
    ctx.strokeStyle = 'rgba(6, 16, 48, 0.85)';
    ctx.strokeText(text, x0, y0);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
    ctx.fillText(text, x0, y0);
  }
  ctx.restore();
}

// --- LABEL PLACEMENT ----------------------------------------------------------
// Greedy: try right of the dot, then left, then above/below on either side; keep the
// label inside the canvas and off labels already placed in this render.
let placedLabels = [];

function placeLabel(ctx, text, anchor, r, fontSize) {
  const w = ctx.measureText(text).width;
  const h = fontSize;
  const [ax, ay] = anchor;              // default: right of dot, baseline at ay
  const cx = ax - r - 8;                // dot centre x
  const cy = ay - fontSize * 0.35;      // dot centre y
  const gap = r + 8;
  const cands = [
    [cx + gap, cy + h * 0.35], [cx - gap - w, cy + h * 0.35],
    [cx + gap, cy - h * 0.6], [cx + gap, cy + h * 1.25],
    [cx - gap - w, cy - h * 0.6], [cx - gap - w, cy + h * 1.25]
  ];
  const W = ctx.canvas.width, H = ctx.canvas.height;
  const box = ([x, y]) => ({ x1: x - 4, y1: y - h, x2: x + w + 4, y2: y + h * 0.3 });
  const inside = (b) => b.x1 >= 0 && b.x2 <= W && b.y1 >= 0 && b.y2 <= H;
  const free = (b) => !placedLabels.some(p => !(b.x2 < p.x1 || b.x1 > p.x2 || b.y2 < p.y1 || b.y1 > p.y2));
  let pick = cands.find(c => inside(box(c)) && free(box(c))) || cands.find(c => inside(box(c))) || cands[0];
  placedLabels.push(box(pick));
  return pick;
}

// --- GENERIC GEOJSON RENDERER (GEBCO Studio) --------------------------------

function drawGeoJSONData(ctx, geo, projectFull, style) {
  const { color, lineWidth, pointRadius, showLabels, dash, hollow } = style;
  const fontSize = Math.max(30, Math.round(pointRadius * 3.5));
  ctx.save();
  ctx.lineWidth = lineWidth;
  ctx.setLineDash(dash || []);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.font = `700 ${fontSize}px sans-serif`;
  const features = geo.type === 'FeatureCollection' ? geo.features :
    geo.type === 'Feature' ? [geo] : [{ type: 'Feature', geometry: geo, properties: {} }];
  let drawnCount = 0;

  for (const f of features) {
    if (!f || !f.geometry) continue;
    const { type, coordinates } = f.geometry;
    if (!coordinates) continue;
    const featColor = (f.properties && f.properties.color) || color;
    ctx.strokeStyle = featColor;
    ctx.fillStyle = featColor;
    let labelAnchor = null;
    drawnCount++;

    if (type === 'Point' && hollow) {
      // antipode: white disc with a thick ring in the marker's colour
      const [x, y] = projectFull(coordinates[0], coordinates[1]);
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.arc(x, y, pointRadius, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
      ctx.fill();
      ctx.strokeStyle = featColor;
      ctx.lineWidth = Math.max(2, pointRadius * 0.45);
      ctx.stroke();
      ctx.fillStyle = featColor;
      ctx.lineWidth = lineWidth;
      labelAnchor = [x + pointRadius + 8, y + fontSize * 0.35];
    } else if (type === 'Point') {
      const [x, y] = projectFull(coordinates[0], coordinates[1]);
      ctx.beginPath();
      ctx.arc(x, y, pointRadius, 0, Math.PI * 2);
      ctx.fill();
      ctx.setLineDash([]);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = Math.max(2, pointRadius * 0.3);
      ctx.stroke();
      ctx.strokeStyle = featColor;
      ctx.lineWidth = lineWidth;
      ctx.setLineDash(dash || []);
      labelAnchor = [x + pointRadius + 8, y + fontSize * 0.35];
    } else if (type === 'MultiPoint') {
      coordinates.forEach(([lon, lat]) => {
        const [x, y] = projectFull(lon, lat);
        ctx.beginPath(); ctx.arc(x, y, pointRadius, 0, Math.PI * 2); ctx.fill();
      });
    } else if (type === 'LineString') {
      ctx.beginPath(); ringPath(ctx, coordinates, projectFull); ctx.stroke();
      const mid = coordinates[Math.floor(coordinates.length / 2)];
      labelAnchor = projectFull(mid[0], mid[1]);
    } else if (type === 'MultiLineString') {
      coordinates.forEach(line => { ctx.beginPath(); ringPath(ctx, line, projectFull); ctx.stroke(); });
    } else if (type === 'Polygon' || type === 'MultiPolygon') {
      const polys = type === 'Polygon' ? [coordinates] : coordinates;
      polys.forEach(poly => {
        ctx.beginPath();
        poly.forEach(ring => ringPath(ctx, ring, projectFull));
        ctx.closePath();
        ctx.save(); ctx.globalAlpha = 0.22; ctx.fill(); ctx.restore();
        ctx.stroke();
      });
    }

    const label = showLabels && f.properties && (f.properties.label || f.properties.name || f.properties.title);
    if (label && labelAnchor) {
      ctx.save();
      ctx.setLineDash([]);
      const [lx, ly] = (type === 'Point') ? placeLabel(ctx, label, labelAnchor, pointRadius, fontSize) : labelAnchor;
      ctx.lineWidth = Math.max(4, fontSize * 0.24);
      ctx.strokeStyle = 'rgba(10, 15, 28, 0.92)';
      ctx.strokeText(label, lx, ly);
      ctx.fillStyle = '#fde047';
      ctx.fillText(label, lx, ly);
      ctx.restore();
    }
  }
  ctx.restore();
  return { count: drawnCount };
}
