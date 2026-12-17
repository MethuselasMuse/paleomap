#!/bin/bash
# Fetch the data PaleoMap Studio needs into ./data/
#
#   ./download.sh            # plate model + age grids every 10 Myr (0-250 Ma, ~200 MB) + GEM faults
#   ./download.sh 5          # age grids every 5 Myr
#   ./download.sh 1          # every 1 Myr (251 files, ~1.9 GB): exact ocean floor at any whole-Ma age
set -euo pipefail
STEP="${1:-10}"
cd "$(dirname "$0")"
mkdir -p data/agegrids

# 1. Mueller et al. (2019) plate model v3.0 (Zenodo 11601026), CC BY 4.0
MODEL_ZIP=data/Muller_etal_2019_Tectonics_PlateMotionModel_v3.0.zip
if [ ! -d data/model ]; then
  curl -L -o "$MODEL_ZIP" \
    "https://zenodo.org/records/11601026/files/Muller_etal_2019_Tectonics_PlateMotionModel_v3.0.zip?download=1"
  echo "5e9ee8f142c30041a6abc2b217103bad  $MODEL_ZIP" | md5sum -c -
  mkdir -p data/model
  # skip the large deforming-mesh points and the duplicate zip nested inside the archive
  unzip -q "$MODEL_ZIP" -d data/model -x 'DeformingMeshPoints/*' '*PlateMotionModel_v3.0.zip'
  rm -f "$MODEL_ZIP"
fi

# 2. Matching v2.0 seafloor age grids (EarthByte), one file per age
BASE="https://www.earthbyte.org/webdav/ftp/Data_Collections/Muller_etal_2019_Tectonics/Muller_etal_2019_Agegrids/Muller_etal_2019_Tectonics_v2.0_netCDF"
for AGE in $(seq 0 "$STEP" 250); do
  F="Muller_etal_2019_Tectonics_v2.0_AgeGrid-${AGE}.nc"
  [ -s "data/agegrids/$F" ] || curl -L --fail -o "data/agegrids/$F" "$BASE/$F"
done

# 3. Optional: GEM Global Active Faults (CC BY-SA 4.0, ~12 MB)
[ -s data/active_faults.geojson ] || curl -L --fail -o data/active_faults.geojson \
  https://raw.githubusercontent.com/GEMScienceTools/gem-global-active-faults/master/geojson/gem_active_faults.geojson

echo "Done. Start the app with ./run.sh"
