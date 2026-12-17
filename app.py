"""
app.py -- local backend for PaleoMap Studio.

    python app.py            # then open http://127.0.0.1:8000

Serves static/ and one JSON endpoint, POST /api/render, that returns everything
the front end needs to draw one map at one age.
"""
import base64
import os
import sys
import time
import traceback

from flask import Flask, jsonify, request, send_from_directory

from paleomap_core import PaleoModel, clip_fc_to_extent

HERE = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.environ.get("PALEOMAP_DATA", os.path.join(HERE, "data"))

app = Flask(__name__, static_folder=os.path.join(HERE, "static"), static_url_path="")
print(f"Loading plate model from {DATA_DIR} ...", flush=True)
MODEL = PaleoModel(DATA_DIR)
print(f"  age grids available: {sorted(MODEL.age_grid_files)}", flush=True)
print(f"  faults file: {MODEL.faults_path or 'none (fault toggle disabled)'}", flush=True)


@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


@app.get("/api/info")
def info():
    return jsonify({
        "max_age": MODEL.max_age,
        "grid_ages": sorted(MODEL.age_grid_files),
        "has_faults": bool(MODEL.faults_path),
        "has_continents": MODEL.continents is not None,
        "has_relief": MODEL.relief is not None,
    })


@app.post("/api/fitbox")
def fitbox():
    try:
        body = request.get_json(force=True)
        fc = MODEL.reconstruct_geojson(body["geojson"], float(body.get("age", 0)))
        box = MODEL.bbox_of(fc, pad_deg=float(body.get("pad", 8)))
        if box is None:
            return jsonify({"error": "No points to fit (none existed at that age?)"}), 400
        return jsonify(box)
    except Exception as exc:  # noqa: BLE001
        traceback.print_exc()
        return jsonify({"error": str(exc)}), 400


@app.post("/api/render")
def render():
    t0 = time.time()
    try:
        b = request.get_json(force=True)
        age = round(float(b.get("age", 0)), 3)
        if age < 0 or age > MODEL.max_age:
            return jsonify({"error": f"Age must be between 0 and {MODEL.max_age:g} Ma for this model."}), 400
        extent = {k: float(b["extent"][k]) for k in ("west", "east", "south", "north")}
        out_w, out_h = int(b["outW"]), int(b["outH"])
        if out_w * out_h > 40_000_000:
            return jsonify({"error": "Image too large (max ~40 megapixels)."}), 400
        layers = b.get("layers", {})
        resp = {"age": age, "messages": []}

        png, grid_age = MODEL.render_ocean_png(
            age, extent, out_w, out_h, b.get("proj", "equirectangular"),
            b.get("style", "paleodepth"), b.get("shade", {}))
        resp["ocean_png"] = base64.b64encode(png).decode("ascii")
        resp["grid_age"] = grid_age
        if grid_age is None:
            resp["messages"].append("No seafloor age grids found: ocean drawn as a flat colour.")
        elif abs(grid_age - age) > 1e-6:
            resp["messages"].append(
                f"Ocean floor from the {grid_age:g} Ma grid ({abs(grid_age - age):g} Myr from {age:g} Ma); "
                "continents and markers are exact. Add more age grids for an exact match.")

        land_style = b.get("landStyle", "relief")
        if land_style == "relief" and MODEL.relief is not None:
            png = MODEL.render_land_png(age, extent, out_w, out_h, b.get("proj", "equirectangular"),
                                        float(b.get("reliefZ", 3.0)))
            resp["land_png"] = base64.b64encode(png).decode("ascii")
            layers = dict(layers, continents=False, coastlines=False)
        elif land_style == "relief":
            resp["messages"].append("Relief file (assets/gebco_*.nc) not found: land drawn in flat colours.")
        if layers.get("continents", True):
            resp["continents"] = clip_fc_to_extent(MODEL.continents_layer(age), extent)
        if layers.get("coastlines", True):
            resp["coastlines"] = clip_fc_to_extent(MODEL.coastlines_layer(age), extent)
        if layers.get("plates"):
            resp["plates"] = clip_fc_to_extent(MODEL.plate_boundaries_layer(age), extent)
        if layers.get("plateNames"):
            min_area = float(b.get("plateNameMinArea", 4.5))
            names = MODEL.plate_names_layer(age)
            names = {"type": "FeatureCollection",
                     "features": [f for f in names["features"] if f["properties"]["area_mkm2"] >= min_area]}
            resp["plate_names"] = clip_fc_to_extent(names, extent, margin=0)
        if layers.get("faults"):
            if MODEL.faults_path:
                resp["faults"] = clip_fc_to_extent(MODEL.faults_layer(age), extent)
            else:
                resp["messages"].append("Fault layer requested but data/active_faults.geojson is missing.")

        user = b.get("geojson")
        if user:
            step = float(b["trackStep"]) if b.get("tracks") else None
            fc = MODEL.reconstruct_geojson(user, age, track_step=step)
            resp["points"] = fc
            nf = [f["properties"].get("label") or f["properties"].get("name") or "(unnamed)"
                  for f in fc["features"] if f["properties"]["_status"] == "not_formed"]
            npl = [f["properties"].get("label") or f["properties"].get("name") or "(unnamed)"
                   for f in fc["features"] if f["properties"]["_status"] == "no_plate"]
            if nf:
                resp["messages"].append(f"Not drawn, seafloor younger than {age:g} Ma: " + ", ".join(nf))
            if npl:
                resp["messages"].append("No plate found (left in place): " + ", ".join(npl))
        resp["elapsed_s"] = round(time.time() - t0, 2)
        return jsonify(resp)
    except Exception as exc:  # noqa: BLE001
        traceback.print_exc()
        return jsonify({"error": f"{type(exc).__name__}: {exc}"}), 400


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    app.run(host="127.0.0.1", port=port, debug=False, threaded=True)
