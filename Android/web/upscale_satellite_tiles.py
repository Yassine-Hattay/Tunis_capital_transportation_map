"""Create two interpolated zoom levels from the downloaded satellite MBTiles."""
import os
import sqlite3
from io import BytesIO
from PIL import Image

SOURCE = r"C:\Users\hatta\Desktop\presonal-projects\Tunis_transport_map\Maintenance\map\satellite_tunis.mbtiles"
OUTPUT = os.path.join(os.path.dirname(__file__), "data", "pmtiles", "satellite_tunis_upscaled.mbtiles")
TARGET_MAX_ZOOM = 16

def main():
    os.makedirs(os.path.dirname(OUTPUT), exist_ok=True)
    if os.path.exists(OUTPUT):
        os.remove(OUTPUT)
    src = sqlite3.connect("file:" + SOURCE.replace("\\", "/") + "?mode=ro", uri=True)
    dst = sqlite3.connect(OUTPUT)
    src.backup(dst)
    dst.execute("DELETE FROM tiles WHERE zoom_level > 14")
    dst.execute("UPDATE metadata SET value=? WHERE name='maxzoom'", (str(TARGET_MAX_ZOOM),))
    dst.commit()
    for zoom in range(15, TARGET_MAX_ZOOM + 1):
        parent_zoom = zoom - 1
        parents = dst.execute("SELECT tile_column,tile_row,tile_data FROM tiles WHERE zoom_level=?", (parent_zoom,)).fetchall()
        rows = []
        for x, tms_y, blob in parents:
            xyz_y = (1 << parent_zoom) - 1 - tms_y
            with Image.open(BytesIO(blob)) as image:
                enlarged = image.convert("RGB").resize((512, 512), Image.Resampling.LANCZOS)
                for dx in (0, 1):
                    for dy in (0, 1):
                        tile = enlarged.crop((dx * 256, dy * 256, (dx + 1) * 256, (dy + 1) * 256))
                        data = BytesIO()
                        tile.save(data, format="JPEG", quality=92, optimize=True)
                        child_x = x * 2 + dx
                        child_xyz_y = xyz_y * 2 + dy
                        child_tms_y = (1 << zoom) - 1 - child_xyz_y
                        rows.append((zoom, child_x, child_tms_y, data.getvalue()))
        dst.executemany("INSERT OR REPLACE INTO tiles VALUES (?,?,?,?)", rows)
        dst.commit()
        print("Generated zoom", zoom, "tiles:", len(rows))
    dst.close()
    src.close()
    print("Wrote", OUTPUT)

if __name__ == "__main__":
    main()
