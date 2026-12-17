"""
paleomap_core.py -- the science half of PaleoMap Studio.

Everything that touches pygplates lives here, so the same functions can be
used from the Flask backend (app.py) or directly from a Jupyter notebook:

    from paleomap_core import PaleoModel
    m = PaleoModel("data")
    fc = m.reconstruct_geojson(my_geojson, age=150)

Data expected under data_dir (see download.sh):
    model/      the unzipped Mueller et al. (2019) v3.0 plate model (Zenodo 11601026)
    agegrids/   Muller_etal_2019_Tectonics_v2.0_AgeGrid-<N>.nc  (any subset of ages)
    active_faults.geojson   optional, GEM Global Active Faults
"""
from __future__ import annotations

import glob
import io
import json
import math
import os
import re
import threading
from functools import lru_cache

import numpy as np
import pygplates
import xarray as xr
from PIL import Image

EARTH_R_KM = 6371.0


# ----------------------------------------------------------------------------
# small helpers
# ----------------------------------------------------------------------------

def _find(data_dir: str, pattern: str, required: bool = True) -> str | None:
    hits = sorted(glob.glob(os.path.join(data_dir, "**", pattern), recursive=True))
    if not hits:
        if required:
            raise FileNotFoundError(f"No file matching {pattern} under {data_dir}")
        return None
    return hits[0]


def _wrap_geometry(geom, wrapper):
    """pygplates geometry -> list of GeoJSON geometries, split at the dateline."""
    out = []
    if isinstance(geom, pygplates.PointOnSphere):
        la, lo = geom.to_lat_lon()
        return [{"type": "Point", "coordinates": [lo, la]}]
    if isinstance(geom, pygplates.MultiPointOnSphere):
        pts = [p.to_lat_lon() for p in geom.get_points()]
        return [{"type": "MultiPoint", "coordinates": [[lo, la] for la, lo in pts]}]
    if isinstance(geom, pygplates.PolygonOnSphere):
        for w in wrapper.wrap(geom):
            ring = [[p.get_longitude(), p.get_latitude()] for p in w.get_exterior_points()]
            if len(ring) >= 3:
                ring.append(ring[0])
                out.append({"type": "Polygon", "coordinates": [ring]})
        return out
    if isinstance(geom, pygplates.PolylineOnSphere):
        for w in wrapper.wrap(geom):
            line = [[p.get_longitude(), p.get_latitude()] for p in w.get_points()]
            if len(line) >= 2:
                out.append({"type": "LineString", "coordinates": line})
        return out
    return out


def _geojson_to_pygplates(geometry: dict):
    """GeoJSON geometry -> list of pygplates geometries (lon/lat order in, lat/lon out)."""
    t = geometry.get("type")
    c = geometry.get("coordinates")
    if t == "Point":
        return [pygplates.PointOnSphere(c[1], c[0])]
    if t == "MultiPoint":
        return [pygplates.PointOnSphere(p[1], p[0]) for p in c]
    if t == "LineString":
        return [pygplates.PolylineOnSphere([(p[1], p[0]) for p in c])]
    if t == "MultiLineString":
        return [pygplates.PolylineOnSphere([(p[1], p[0]) for p in line]) for line in c if len(line) >= 2]
    if t == "Polygon":
        return [pygplates.PolygonOnSphere([(p[1], p[0]) for p in c[0][:-1] or c[0]])]
    if t == "MultiPolygon":
        return [pygplates.PolygonOnSphere([(p[1], p[0]) for p in poly[0][:-1] or poly[0]]) for poly in c]
    if t == "GeometryCollection":
        out = []
        for g in geometry.get("geometries", []):
            out.extend(_geojson_to_pygplates(g))
        return out
    raise ValueError(f"Unsupported GeoJSON geometry type: {t}")


def normalize_features(geo) -> list[dict]:
    """Accept FeatureCollection, Feature, list of Features or a bare geometry."""
    if isinstance(geo, str):
        geo = json.loads(geo)
    if isinstance(geo, list):
        return [f for f in geo if f and f.get("geometry")]
    if geo.get("type") == "FeatureCollection":
        return [f for f in geo.get("features", []) if f and f.get("geometry")]
    if geo.get("type") == "Feature":
        return [geo]
    if "coordinates" in geo or geo.get("type") == "GeometryCollection":
        return [{"type": "Feature", "properties": {}, "geometry": geo}]
    raise ValueError('GeoJSON must be a FeatureCollection, Feature or geometry')


# ----------------------------------------------------------------------------
# ocean depth from seafloor age (Stein & Stein 1992, GDH1)
# ----------------------------------------------------------------------------

def depth_from_age(age_myr: np.ndarray) -> np.ndarray:
    """Depth below sea level (m, positive down) of oceanic crust of the given age.
    GDH1: d = 2600 + 365*sqrt(t) for t < 20 Myr; d = 5651 - 2473*exp(-0.0278 t) otherwise."""
    a = np.clip(age_myr, 0, None)
    return np.where(a < 20, 2600.0 + 365.0 * np.sqrt(a), 5651.0 - 2473.0 * np.exp(-0.0278 * a))


OCEAN_STOPS = [(-10500, (2, 5, 16)), (-7500, (4, 11, 34)), (-5500, (8, 22, 64)),
               (-4200, (13, 38, 102)), (-3000, (24, 72, 152)), (-1800, (46, 126, 198)),
               (-600, (82, 174, 226)), (-150, (118, 204, 238)), (0, (152, 222, 242))]

# perceptually ordered ramp for seafloor age (young = warm/light, old = dark)
AGE_STOPS = [(0, (253, 231, 37)), (20, (160, 218, 57)), (40, (74, 193, 109)),
             (60, (31, 161, 135)), (90, (39, 127, 142)), (120, (54, 92, 141)),
             (150, (70, 50, 126)), (200, (68, 1, 84))]


# Land tint by |latitude| at the chosen age: an illustrative climate-belt palette for a
# warm world (humid tropics, dry subtropics, temperate forest, cool high latitudes).
CLIMATE_STOPS = [(0, (62, 118, 58)), (10, (82, 126, 62)), (16, (138, 144, 84)),
                 (22, (196, 172, 120)), (30, (200, 176, 126)), (36, (140, 146, 92)),
                 (44, (86, 122, 74)), (58, (70, 106, 76)), (70, (118, 128, 108)),
                 (90, (150, 150, 138))]
# Height takes over above ~600 m: rock browns, then pale grey above ~4 km
HEIGHT_STOPS = [(0, (150, 132, 100)), (1500, (150, 124, 94)), (2800, (128, 110, 96)),
                (4000, (205, 200, 196)), (6000, (245, 245, 245))]
# Continental shelves by today's depth (m)
SHELF_STOPS = [(-1000, (58, 120, 182)), (-400, (84, 152, 205)), (-150, (128, 192, 222)),
               (-40, (164, 214, 232)), (0, (184, 226, 238))]


ANTARCTIC_PLATES = (802, 804)   # East Antarctica, Marie Byrd Land
GREENLAND_PLATES = (102,)


def _ice_mask(pids, age):
    """Ice sheets, illustratively, on today's ice-sheet continents: Antarctica from ~34 Ma
    (Eocene-Oligocene glaciation), Greenland from ~3 Myr. Applied to their land pixels."""
    ice = np.zeros(pids.shape, bool)
    if age <= 34:
        ice |= np.isin(pids, ANTARCTIC_PLATES)
    if age <= 3:
        ice |= np.isin(pids, GREENLAND_PLATES)
    return ice


def _rotate_latlon(rot, lat, lon):
    """Apply a pygplates FiniteRotation to arrays of lat/lon (degrees) with numpy."""
    if rot.represents_identity_rotation():
        return lat, lon
    plat, plon, ang = rot.get_lat_lon_euler_pole_and_angle_degrees()
    k = np.array([np.cos(np.radians(plat)) * np.cos(np.radians(plon)),
                  np.cos(np.radians(plat)) * np.sin(np.radians(plon)),
                  np.sin(np.radians(plat))])
    a = np.radians(ang)
    K = np.array([[0, -k[2], k[1]], [k[2], 0, -k[0]], [-k[1], k[0], 0]])
    R = np.eye(3) + np.sin(a) * K + (1 - np.cos(a)) * (K @ K)
    la, lo = np.radians(lat), np.radians(lon)
    v = np.stack([np.cos(la) * np.cos(lo), np.cos(la) * np.sin(lo), np.sin(la)])
    v2 = R @ v.reshape(3, -1)
    lat2 = np.degrees(np.arcsin(np.clip(v2[2], -1, 1))).reshape(lat.shape)
    lon2 = np.degrees(np.arctan2(v2[1], v2[0])).reshape(lat.shape)
    return lat2, lon2


def _ramp(values: np.ndarray, stops) -> np.ndarray:
    xs = np.array([s[0] for s in stops], float)
    cols = np.array([s[1] for s in stops], float)
    v = np.clip(values, xs[0], xs[-1])
    return np.stack([np.interp(v, xs, cols[:, k]) for k in range(3)], axis=-1)


# ----------------------------------------------------------------------------
# map pixel grid -- must match the front end's projection math exactly
# ----------------------------------------------------------------------------

def _merc_y(lat):
    r = np.radians(np.clip(lat, -85, 85))
    return np.log(np.tan(np.pi / 4 + r / 2))


def _inv_merc_y(y):
    return np.degrees(2 * np.arctan(np.exp(y)) - np.pi / 2)


def pixel_lat_lon(extent: dict, out_w: int, out_h: int, proj: str):
    v = (np.arange(out_h) + 0.5) / out_h
    u = (np.arange(out_w) + 0.5) / out_w
    if proj == "mercator":
        y0, y1 = _merc_y(extent["south"]), _merc_y(extent["north"])
        lat = _inv_merc_y(y1 - v * (y1 - y0))
    else:
        lat = extent["north"] - v * (extent["north"] - extent["south"])
    lon = extent["west"] + u * (extent["east"] - extent["west"])
    return lat, lon


def _horn_shade(z, lat, dlon_deg, opts):
    """Horn's method hillshade on a (h, w) array, like the GEBCO studio's JS."""
    h, w = z.shape
    zp = np.pad(z, 1, mode="edge")
    a, b, d = zp[:-2, :-2], zp[:-2, 1:-1], zp[:-2, 2:]
    e, f = zp[1:-1, :-2], zp[1:-1, 2:]
    g, hh, i = zp[2:, :-2], zp[2:, 1:-1], zp[2:, 2:]
    dx = (dlon_deg * 111320.0 * np.maximum(0.05, np.cos(np.radians(lat))))[:, None]
    dlat = np.abs(np.gradient(lat))
    dy = (dlat * 110540.0)[:, None]
    zf = opts.get("zFactor", 4.0)
    dzdx = ((d + 2 * f + i) - (a + 2 * e + g)) / (8 * dx) * zf
    dzdy = ((g + 2 * hh + i) - (a + 2 * b + d)) / (8 * dy) * zf
    slope = np.arctan(np.hypot(dzdx, dzdy))
    aspect = np.arctan2(dzdy, -dzdx)
    azs = [225, 270, 315, 360] if opts.get("multidir", True) else [opts.get("azimuth", 315)]
    alt = np.radians(opts.get("altitude", 45))
    acc = np.zeros_like(z)
    for az in azs:
        azr = np.radians(360 - az + 90)
        hs = np.sin(alt) * np.cos(slope) + np.cos(alt) * np.sin(slope) * np.cos(azr - aspect)
        acc += np.maximum(0, hs)
    return acc / len(azs)


# ----------------------------------------------------------------------------
# the model
# ----------------------------------------------------------------------------

class PaleoModel:
    def __init__(self, data_dir: str = "data"):
        self.data_dir = data_dir
        rot = _find(data_dir, "*CombinedRotations.rot")
        self.rotation_model = pygplates.RotationModel(rot)
        self.static_polygons = pygplates.FeatureCollection(_find(data_dir, "*StaticPlatePolygons.gpmlz"))
        self.coastlines = pygplates.FeatureCollection(_find(data_dir, "*Global_Coastlines.gpmlz"))
        cont = _find(data_dir, "*ContPolygons*.shp", required=False)
        self.continents = pygplates.FeatureCollection(cont) if cont else None
        self.topologies = pygplates.FeatureCollection(_find(data_dir, "*PlateBoundaries_DeformingNetworks.gpmlz"))
        self.age_grid_files = {}
        for f in glob.glob(os.path.join(data_dir, "**", "*AgeGrid-*.nc"), recursive=True):
            m = re.search(r"AgeGrid-(\d+(?:\.\d+)?)\.nc$", f)
            if m:
                self.age_grid_files.setdefault(float(m.group(1)), f)
        pd_grid = _find(data_dir, "*PresentDay_AgeGrid.nc", required=False)
        if pd_grid and 0.0 not in self.age_grid_files:
            self.age_grid_files[0.0] = pd_grid
        self.faults_path = _find(data_dir, "active_faults.geojson", required=False)
        self._faults = None
        self._lock = threading.Lock()
        self._wrapper = pygplates.DateLineWrapper()
        self.max_age = 250.0

    # ---------------- seafloor age grids ----------------

    def nearest_grid_age(self, age: float):
        if not self.age_grid_files:
            return None
        return min(self.age_grid_files, key=lambda a: (abs(a - age), a))

    @lru_cache(maxsize=4)
    def _grid(self, grid_age: float):
        ds = xr.open_dataset(self.age_grid_files[grid_age])
        var = list(ds.data_vars)[0]
        arr = ds[var].values.astype(np.float32)
        lat = ds["lat"].values
        lon = ds["lon"].values
        ds.close()
        return arr, lat, lon

    def sample_grid(self, grid_age: float, lat: np.ndarray, lon: np.ndarray) -> np.ndarray:
        """Bilinear sample of the age grid at 2-D lat/lon arrays; NaN where no oceanic crust."""
        arr, glat, glon = self._grid(grid_age)
        dlat = glat[1] - glat[0]
        dlon = glon[1] - glon[0]
        lonn = (lon + 180.0) % 360.0 - 180.0
        fy = (lat - glat[0]) / dlat
        fx = (lonn - glon[0]) / dlon
        y0 = np.clip(np.floor(fy).astype(int), 0, arr.shape[0] - 2)
        x0 = np.clip(np.floor(fx).astype(int), 0, arr.shape[1] - 2)
        wy = np.clip(fy - y0, 0, 1)
        wx = np.clip(fx - x0, 0, 1)
        out_num = np.zeros(lat.shape, np.float64)
        out_den = np.zeros(lat.shape, np.float64)
        for oy, ox, wgt in ((0, 0, (1 - wy) * (1 - wx)), (0, 1, (1 - wy) * wx),
                            (1, 0, wy * (1 - wx)), (1, 1, wy * wx)):
            v = arr[y0 + oy, x0 + ox]
            ok = np.isfinite(v)
            out_num += np.where(ok, v, 0) * wgt
            out_den += ok * wgt
        # pixel counts as ocean only if its nearest grid node is ocean
        ny = np.clip(np.rint(fy).astype(int), 0, arr.shape[0] - 1)
        nx = np.clip(np.rint(fx).astype(int), 0, arr.shape[1] - 1)
        nearest_ok = np.isfinite(arr[ny, nx])
        with np.errstate(invalid="ignore", divide="ignore"):
            res = out_num / out_den
        res[~nearest_ok | (out_den == 0)] = np.nan
        return res

    def render_ocean_png(self, age, extent, out_w, out_h, proj="equirectangular",
                         style="paleodepth", shade_opts=None):
        """RGBA PNG of the ocean floor at `age`; transparent where the grid has no ocean."""
        shade_opts = shade_opts or {}
        grid_age = self.nearest_grid_age(age)
        if grid_age is None:
            img = Image.new("RGBA", (out_w, out_h), (0, 0, 0, 0))
            buf = io.BytesIO(); img.save(buf, "PNG")
            return buf.getvalue(), None
        lat1, lon1 = pixel_lat_lon(extent, out_w, out_h, proj)
        lat2, lon2 = np.meshgrid(lat1, lon1, indexing="ij")
        crust_age = self.sample_grid(grid_age, lat2, lon2)
        ocean = np.isfinite(crust_age)
        filled = np.where(ocean, crust_age, np.nanmedian(crust_age) if ocean.any() else 0)
        if style == "age":
            rgb = _ramp(filled, AGE_STOPS)
            factor = np.ones_like(filled)
            if shade_opts.get("shadeAge", False):
                z = -depth_from_age(filled)
                s = _horn_shade(z, lat1, (extent["east"] - extent["west"]) / out_w, shade_opts)
                factor = 0.55 + 0.45 * s
        else:
            z = -depth_from_age(filled)
            rgb = _ramp(z, OCEAN_STOPS)
            s = _horn_shade(z, lat1, (extent["east"] - extent["west"]) / out_w, shade_opts)
            factor = 0.35 + 0.65 * s
        rgb = np.clip(rgb * factor[..., None], 0, 255).astype(np.uint8)
        alpha = np.where(ocean, 255, 0).astype(np.uint8)
        img = Image.fromarray(np.dstack([rgb, alpha]), "RGBA")
        buf = io.BytesIO()
        img.save(buf, "PNG")
        return buf.getvalue(), grid_age

    # ---------------- land relief (today's GEBCO, moved with the plates) ----------------

    @property
    def relief(self):
        """(elevation int16 array, res_deg) of the bundled GEBCO file, or None."""
        if not hasattr(self, "_relief"):
            path = (_find(self.data_dir, "gebco_*.nc", required=False)
                    or _find(os.path.join(os.path.dirname(os.path.abspath(__file__)), "assets"), "gebco_*.nc", required=False))
            self._relief = None
            if path:
                ds = xr.open_dataset(path)
                z = ds["elevation"].values.astype(np.float32)
                ds.close()
                self._relief = (z, 180.0 / z.shape[0])
        return self._relief

    def _sample_relief(self, lat, lon):
        """Bilinear sample of the relief grid (cell centres, north-up, lon wrap)."""
        z, res = self.relief
        ny, nx = z.shape
        fy = (90.0 - lat) / res - 0.5
        fx = ((lon + 180.0) % 360.0) / res - 0.5
        y0 = np.clip(np.floor(fy).astype(int), 0, ny - 2)
        wy = np.clip(fy - y0, 0, 1)
        x0 = np.floor(fx).astype(int)
        wx = fx - x0
        x0 %= nx
        x1 = (x0 + 1) % nx
        return ((1 - wy) * ((1 - wx) * z[y0, x0] + wx * z[y0, x1]) +
                wy * ((1 - wx) * z[y0 + 1, x0] + wx * z[y0 + 1, x1]))

    def _plate_raster(self, age, extent, out_w, out_h, proj):
        """Plate ID of the continental (or coastline) polygon covering each pixel at `age` (0 = none),
        and a mask of pixels inside today's coastlines (land today, ice sheets included)."""
        from PIL import ImageDraw
        img = Image.new("I", (out_w, out_h), 0)
        draw = ImageDraw.Draw(img)
        land_img = Image.new("L", (out_w, out_h), 0)
        land_draw = ImageDraw.Draw(land_img)
        w, e, s, n = extent["west"], extent["east"], extent["south"], extent["north"]
        if proj == "mercator":
            y0m, y1m = _merc_y(s), _merc_y(n)
            ypix = lambda la: (y1m - _merc_y(la)) / (y1m - y0m) * out_h
        else:
            ypix = lambda la: (n - la) / (n - s) * out_h
        sources = [fc for fc in (self.continents, self.coastlines) if fc is not None]
        for fc in sources:
            recon = []
            pygplates.reconstruct(fc, self.rotation_model, recon, float(age))
            for r in recon:
                pid = r.get_feature().get_reconstruction_plate_id()
                g = r.get_reconstructed_geometry()
                if not isinstance(g, pygplates.PolygonOnSphere):
                    continue
                for piece in self._wrapper.wrap(g):
                    pts = np.array([(p.get_longitude(), p.get_latitude()) for p in piece.get_exterior_points()])
                    if len(pts) < 3:
                        continue
                    yy = ypix(pts[:, 1])
                    for shift in (0.0, 360.0, -360.0):
                        lo = pts[:, 0] + shift
                        if lo.max() < w or lo.min() > e:
                            continue
                        xx = (lo - w) / (e - w) * out_w
                        poly = list(zip(xx.tolist(), yy.tolist()))
                        draw.polygon(poly, fill=int(pid))
                        if fc is self.coastlines:
                            land_draw.polygon(poly, fill=1)
        return np.array(img, dtype=np.int64), np.array(land_img, dtype=bool)

    def render_land_png(self, age, extent, out_w, out_h, proj="equirectangular", relief_z=3.0):
        """RGBA PNG of continental crust at `age`: today's GEBCO relief moved with each plate,
        land tinted by the climate belt of its latitude at `age` (illustrative), shelves by depth."""
        if self.relief is None:
            return None
        lat1, lon1 = pixel_lat_lon(extent, out_w, out_h, proj)
        lat, lon = np.meshgrid(lat1, lon1, indexing="ij")
        pids, today_land = self._plate_raster(age, extent, out_w, out_h, proj)
        elev = np.full(lat.shape, np.nan, np.float32)
        for pid in np.unique(pids):
            if pid == 0:
                continue
            m = pids == pid
            la, lo = lat[m], lon[m]
            if age > 0:
                rot = self.rotation_model.get_rotation(0.0, int(pid), float(age))  # age -> today
                la, lo = _rotate_latlon(rot, la, lo)
            elev[m] = self._sample_relief(la, lo)
        inside = np.isfinite(elev)
        z = np.where(inside, elev, 0.0)
        shade = _horn_shade(np.maximum(z, 0) , lat1, (extent["east"] - extent["west"]) / out_w,
                            {"zFactor": relief_z, "multidir": True, "altitude": 45})
        land = inside & (today_land | (z > 0))
        z = np.where(land, np.maximum(z, 0.0), z)      # land below sea level (e.g. under ice) -> lowland
        rgb = np.zeros(lat.shape + (3,), np.float32)
        # land: climate belt at this age, then height, then hillshade
        base = _ramp(np.abs(lat), CLIMATE_STOPS)
        ice = land & _ice_mask(pids, age)
        base[ice] = (238, 242, 246)
        hi = _ramp(z, HEIGHT_STOPS)
        t = np.clip((z - 600.0) / 2400.0, 0, 1)[..., None]
        t = np.where(ice[..., None], 0.0, t)
        col = base * (1 - t) + hi * t
        f = (0.62 + 0.5 * shade)[..., None]
        rgb = np.where(land[..., None], col * f, rgb)
        # shelves: shallow-water ramp by today's depth, lightly shaded
        shelf = inside & ~land
        sh = _ramp(z, SHELF_STOPS)
        rgb = np.where(shelf[..., None], sh, rgb)
        rgb = np.clip(rgb, 0, 255).astype(np.uint8)
        alpha = np.where(inside, 255, 0).astype(np.uint8)
        buf = io.BytesIO()
        Image.fromarray(np.dstack([rgb, alpha]), "RGBA").save(buf, "PNG")
        return buf.getvalue()

    # ---------------- vector layers ----------------

    def _reconstructed_fc(self, features, age, kind):
        recon = []
        pygplates.reconstruct(features, self.rotation_model, recon, float(age))
        out = []
        for r in recon:
            for g in _wrap_geometry(r.get_reconstructed_geometry(), self._wrapper):
                out.append({"type": "Feature", "properties": {"layer": kind}, "geometry": g})
        return {"type": "FeatureCollection", "features": out}

    @lru_cache(maxsize=16)
    def continents_layer(self, age: float):
        if self.continents is None:
            return {"type": "FeatureCollection", "features": []}
        return self._reconstructed_fc(self.continents, age, "continent")

    @lru_cache(maxsize=16)
    def coastlines_layer(self, age: float):
        return self._reconstructed_fc(self.coastlines, age, "coastline")

    @lru_cache(maxsize=16)
    def plate_boundaries_layer(self, age: float):
        resolved, shared = [], []
        pygplates.resolve_topologies(self.topologies, self.rotation_model, resolved, float(age), shared)
        out = []
        for sec in shared:
            ftype = sec.get_feature().get_feature_type().get_name()
            kind = {"SubductionZone": "subduction", "MidOceanRidge": "ridge",
                    "Transform": "transform"}.get(ftype, "other")
            for sub in sec.get_shared_sub_segments():
                for g in _wrap_geometry(sub.get_resolved_geometry(), self._wrapper):
                    out.append({"type": "Feature", "properties": {"layer": "plate_boundary", "kind": kind}, "geometry": g})
        return {"type": "FeatureCollection", "features": out}

    @lru_cache(maxsize=16)
    def plate_names_layer(self, age: float):
        """One labelled point per rigid plate at `age`, at the interior centroid of its
        largest piece, with the plate's total area (million km^2) for filtering."""
        resolved = []
        pygplates.resolve_topologies(self.topologies, self.rotation_model, resolved, float(age))
        plates = {}
        for r in resolved:
            if not isinstance(r, pygplates.ResolvedTopologicalBoundary):
                continue  # deforming networks are not plates
            poly = r.get_resolved_boundary()
            feat = r.get_feature()
            pid = feat.get_reconstruction_plate_id()
            area = poly.get_area() * EARTH_R_KM ** 2 / 1e6
            p = plates.setdefault(pid, {"area": 0.0, "best": None, "best_area": -1.0, "name": ""})
            p["area"] += area
            if area > p["best_area"]:
                p.update(best=poly, best_area=area, name=feat.get_name())
        out = []
        for pid, p in plates.items():
            name = clean_plate_name(p["name"])
            if not name:
                continue
            la, lo = p["best"].get_interior_centroid().to_lat_lon()
            out.append({"type": "Feature",
                        "properties": {"layer": "plate_name", "name": name, "plate_id": int(pid),
                                       "area_mkm2": round(p["area"], 2)},
                        "geometry": {"type": "Point", "coordinates": [lo, la]}})
        out.sort(key=lambda f: -f["properties"]["area_mkm2"])
        return {"type": "FeatureCollection", "features": out}

    def _faults_features(self):
        """GEM faults as pygplates features with plate IDs (computed once, cached to disk)."""
        if self._faults is not None or not self.faults_path:
            return self._faults
        with self._lock:
            if self._faults is not None:
                return self._faults
            cache = os.path.join(self.data_dir, "active_faults_with_plateids.gpmlz")
            if os.path.exists(cache) and os.path.getmtime(cache) >= os.path.getmtime(self.faults_path):
                self._faults = pygplates.FeatureCollection(cache)
                return self._faults
            with open(self.faults_path) as fh:
                gj = json.load(fh)
            feats = []
            for f in gj.get("features", []):
                try:
                    geoms = _geojson_to_pygplates(f["geometry"])
                except Exception:
                    continue
                for g in geoms:
                    pf = pygplates.Feature()
                    pf.set_geometry(g)
                    feats.append(pf)
            part = pygplates.partition_into_plates(
                self.static_polygons, self.rotation_model, feats,
                partition_method=pygplates.PartitionMethod.most_overlapping_plate)
            fc = pygplates.FeatureCollection(part)
            try:
                fc.write(cache)
            except Exception:
                pass
            self._faults = fc
            return fc

    @lru_cache(maxsize=16)
    def faults_layer(self, age: float):
        fc = self._faults_features()
        if fc is None:
            return {"type": "FeatureCollection", "features": []}
        return self._reconstructed_fc(fc, age, "fault")

    # ---------------- user features ----------------

    def reconstruct_geojson(self, geo, age: float, track_step: float | None = None):
        """Reconstruct user GeoJSON (present-day coordinates) to `age` Ma.

        Each output feature keeps its properties and gains:
          _plate_id   plate the feature was assigned to (0 = none found)
          _status     'ok' | 'not_formed' (oceanic point younger than age) | 'no_plate'
          _present    present-day [lon, lat] for points
          _crust_age  present-day seafloor age at the point (None on continents)
        Points that did not exist yet at `age` are returned with geometry null.
        If track_step is given, points also carry a LineString '_track' from age to 0.
        """
        age = float(age)
        src = normalize_features(geo)
        pg_feats, meta = [], []
        for i, f in enumerate(src):
            props = dict(f.get("properties") or {})
            for g in _geojson_to_pygplates(f["geometry"]):
                pf = pygplates.Feature()
                pf.set_geometry(g)
                pf.set_name(str(i))
                pg_feats.append(pf)
                meta.append((i, props, g))
        if not pg_feats:
            return {"type": "FeatureCollection", "features": []}
        parts = pygplates.partition_into_plates(
            self.static_polygons, self.rotation_model, pg_feats,
            partition_method=pygplates.PartitionMethod.most_overlapping_plate,
            properties_to_copy=[pygplates.PartitionProperty.reconstruction_plate_id])
        present_grid = 0.0 if 0.0 in self.age_grid_files else None
        out = []
        for pf, (i, props, g) in zip(parts, meta):
            pid = pf.get_reconstruction_plate_id()
            p = dict(props)
            p["_plate_id"] = int(pid)
            p["_status"] = "ok" if pid else "no_plate"
            geom_out = None
            crust_age = None
            if isinstance(g, pygplates.PointOnSphere):
                la, lo = g.to_lat_lon()
                p["_present"] = [lo, la]
                if present_grid is not None:
                    a = self.sample_grid(present_grid, np.array([[la]]), np.array([[lo]]))[0, 0]
                    crust_age = None if not np.isfinite(a) else float(a)
                p["_crust_age"] = crust_age
                if crust_age is not None and age > crust_age:
                    p["_status"] = "not_formed"
            if p["_status"] != "not_formed":
                rot = self.rotation_model.get_rotation(age, pid) if pid else pygplates.FiniteRotation.create_identity_rotation()
                rg = rot * g
                gs = _wrap_geometry(rg, self._wrapper)
                if len(gs) == 1:
                    geom_out = gs[0]
                elif gs:
                    kind = gs[0]["type"]
                    multi = {"LineString": "MultiLineString", "Polygon": "MultiPolygon"}.get(kind)
                    geom_out = {"type": multi, "coordinates": [x["coordinates"] for x in gs]}
                if track_step and isinstance(g, pygplates.PointOnSphere) and pid and age > 0:
                    start = age if crust_age is None else min(age, crust_age)
                    ts = np.arange(start, -1e-9, -abs(track_step))
                    if ts[-1] != 0:
                        ts = np.append(ts, 0.0)
                    pts = []
                    for t in ts:
                        q = (self.rotation_model.get_rotation(float(t), pid) * g).to_lat_lon()
                        pts.append([q[1], q[0]])
                    p["_track"] = pts
            out.append({"type": "Feature", "properties": p, "geometry": geom_out})
        return {"type": "FeatureCollection", "features": out}

    def bbox_of(self, fc, pad_deg=8.0):
        """Bounding box (west, east, south, north) around reconstructed points, dateline-aware."""
        lons, lats = [], []
        for f in fc["features"]:
            g = f.get("geometry")
            if not g:
                continue
            for lo, la in _iter_coords(g):
                lons.append(lo); lats.append(la)
        if not lons:
            return None
        lons = np.array(lons); lats = np.array(lats)
        # choose the longitude frame (-180..180 or 0..360) with the smaller span
        span1 = lons.max() - lons.min()
        l360 = lons % 360
        span2 = l360.max() - l360.min()
        if span2 < span1:
            w, e = l360.min(), l360.max()
        else:
            w, e = lons.min(), lons.max()
        return {"west": float(w - pad_deg), "east": float(e + pad_deg),
                "south": float(max(-89.0, lats.min() - pad_deg)), "north": float(min(89.0, lats.max() + pad_deg))}


_PLATE_ABBREV = {"NAM": "North America", "SAM": "South America", "AFR": "Africa", "ANT": "Antarctica",
                 "AUS": "Australia", "EUR": "Eurasia", "IND": "India", "ARB": "Arabia", "PAC": "Pacific"}


def clean_plate_name(raw: str) -> str:
    """Tidy a plate-model feature name for a map label:
    'Somalia Plate from PB03 GS' -> 'Somalia', 'NAM_5-0Ma' -> 'North America',
    'Farallon Plate 150-147' -> 'Farallon', 'Capricorn Plate (Kremeer et al 2003 AT)' -> 'Capricorn'."""
    s = (raw or "").strip()
    s = re.sub(r"\(.*?\)", " ", s)                       # parenthetical notes / citations
    s = re.sub(r"\bfrom\b.*$", " ", s, flags=re.I)       # '... from PB03 GS'
    s = re.sub(r"\b\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?\s*(?:Ma)?\b", " ", s)  # age ranges
    s = re.sub(r"_[\w-]*", " ", s)                        # '_5-0Ma', '_1_0', 'ARB_001_000' suffixes
    tokens = [t for t in s.split() if not re.fullmatch(r"[A-Z]{1,3}\d*|NW\d+|\d+|GS|Plate|plate", t)]
    if not tokens and s.split():
        tokens = s.split()[:1]
    name = " ".join(tokens).strip(" -,")
    return _PLATE_ABBREV.get(name.upper(), name) if name.upper() in _PLATE_ABBREV else name


def _iter_coords(g):
    t, c = g["type"], g["coordinates"]
    if t == "Point":
        yield c
    elif t in ("MultiPoint", "LineString"):
        yield from c
    elif t in ("MultiLineString", "Polygon"):
        for part in c:
            yield from part
    elif t == "MultiPolygon":
        for poly in c:
            for ring in poly:
                yield from ring


def clip_fc_to_extent(fc, extent, margin=5.0):
    """Drop features whose bounding box misses the map extent (keeps payloads small)."""
    w, e, s, n = extent["west"] - margin, extent["east"] + margin, extent["south"] - margin, extent["north"] + margin
    keep = []
    for f in fc["features"]:
        g = f.get("geometry")
        if not g:
            continue
        cs = list(_iter_coords(g))
        if not cs:
            continue
        la = [p[1] for p in cs]
        if max(la) < s or min(la) > n:
            continue
        lo = np.array([p[0] for p in cs])
        hit = False
        for shift in (0, 360, -360):
            l2 = lo + shift
            if l2.max() >= w and l2.min() <= e:
                hit = True
                break
        if hit:
            keep.append(f)
    return {"type": "FeatureCollection", "features": keep}
