# PaleoMap Studio

Paste or upload GeoJSON markers in **present-day coordinates**, pick an **age** (0–250 Ma) and a **box**, and get one print-ready map. At age 0 the markers sit where they are today. At any other age, each marker is moved with the tectonic plate it sits on today, onto a map of the Earth at that time.


![150 Ma example](examples/150Ma.png)

## What the map shows

| Layer | Source | Notes |
|---|---|---|
| Ocean floor | The model's seafloor **age grids**, either as **paleo-depth** (hill-shaded, from the Stein & Stein 1992 age–depth relation) or as a **seafloor-age** colour scale | Ocean floor created after the chosen age, and floor already subducted, appear correctly. Between grid ages the nearest grid is used, and the status line says so. |
| Continental crust / shelves | The model's continental polygons, rotated to the chosen age | Includes submerged margins. |
| Land | **Today's** coastlines, rotated with their plates | These are not ancient shorelines: shallow seas that flooded continents in the past are not shown. |
| Plate boundaries | The model's plate boundaries **at that age** (ridges, subduction zones, transforms, other) | |
| Active faults (optional) | GEM Global Active Faults, rotated with their plates | These are today's faults, shown where that crust was. They are not ancient faults. |
| Markers | Your GeoJSON (points, lines, polygons), rotated with their plates | Labels come from `label`, `name` or `title`, and colour from `color`. Ocean-floor points younger than the chosen age are left off and listed in the status line. Optional **motion paths** trace each point from the chosen age to today. |
| Antipodes (optional) | Worked out in the browser from each marker's position **at the chosen age** | The **Antipode** toggle adds a hollow "ap- Name" marker on the opposite side of the globe from every point marker, to help with orientation on an unfamiliar Earth. |

Positions are in the model's **mantle reference frame**.

## Setup (Linux / macOS)

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
chmod +x download.sh run.sh
./download.sh          # model + age grids every 10 Myr + faults (~220 MB); ./download.sh 1 for every 1 Myr
./run.sh               # then open http://127.0.0.1:8000
```

`download.sh` fills `data/` with the following:

```
data/model/        unzipped Müller et al. (2019) v3.0 plate model (Zenodo 11601026)
data/agegrids/     Muller_etal_2019_Tectonics_v2.0_AgeGrid-<age>.nc
data/active_faults.geojson
```

Any subset of age grids works. Use more grids for an exact ocean floor at more ages; continents and markers are exact at any age regardless. The first fault render assigns plates to about 16,000 faults and caches the result in `data/`. Later renders take a second or two.

## Using it

1. **Age:** type a value or drag the slider. Releasing the slider re-renders.
2. **Box:** type the extent (0–360° longitudes work across the antimeridian), or use **Fit box to markers** to frame the markers as they were at that age, or **Whole globe**.
3. **Layers and style:** choose the ocean style, the hillshade settings, land and shelf colours, and toggle each layer.
4. **Markers:** paste GeoJSON or load a `.geojson` file, then **Render Map** and **Download PNG**. Give a feature `"color"` (any CSS colour) to set its own colour; its antipode and motion path use it too. Switch on **Antipode** to add the "ap-" markers. Toggling it re-renders the current map.

## Using it from Python or Jupyter

All the science lives in `paleomap_core.py`, so you can call it without the web page:

```python
from paleomap_core import PaleoModel
m = PaleoModel("data")
fc = m.reconstruct_geojson({"type": "Point", "coordinates": [18.42, -33.92]}, age=150)
print(fc["features"][0]["geometry"])          # Cape Town at 150 Ma (mantle frame)
```

## Licences and attribution for publication

| Item | Licence | What you must do |
|---|---|---|
| Plate model and seafloor age grids: Müller et al. (2019), *Tectonics* 38, doi:10.1029/2018TC005462 | CC BY 4.0 (Zenodo record and `License.txt`) | Credit the authors (the on-map attribution does this). The README inside the model zip still names CC BY-SA 4.0. If you need exclusive rights to your maps, ask the authors to confirm CC BY in writing. |
| GEM Global Active Faults: Styron & Pagani (2020) | CC BY-SA 4.0 | Credit the authors. A map that shows the faults may have to be released under CC BY-SA. Leave the layer off if that matters. |
| Age–depth relation: Stein & Stein (1992), *Nature* 359 | A published formula, not data | Citation is good practice. |
| pyGPlates | GPL v2 | Software only. It runs on your machine, and its licence does not cover the images. |
| Flask, NumPy, xarray, Pillow, netCDF4 | Permissive | Software only. |

## Limits

- Continents are moved as **rigid blocks**. The model's stretching of rift margins before breakup is not applied to the outlines.
- A marker on ocean floor that was later **subducted** cannot be given today, so it can't be tracked from today. Markers are always given in present-day coordinates.
- In paleo-depth style, regions with neither an ocean-floor age nor a continental polygon (young rifts, continent–ocean transitions, some deforming zones) are shown in a flat mid-blue, as listed in the legend.
