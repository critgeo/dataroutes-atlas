# Dataroutes Atlas

An Obsidian map of the ASNs mentioned in your notes. Countries are shaded by how many of those ASNs are registered there.

## Install

1. Download `dataroutes-atlas.zip` from the [latest release](../../releases/latest) and unzip it.
2. In Obsidian, open Settings → Community plugins and turn community plugins on if asked.
3. Next to "Installed plugins", click the folder icon. The plugins folder opens.
4. Copy the whole `dataroutes-atlas` folder into it.
5. Restart Obsidian, then switch on **Dataroutes Atlas** in Community plugins.
6. Click the globe icon in the left bar.

## Use

- Write ASNs in your notes as `AS3356` or `ASN 3356`, or in a table column headed `ASN`.
- Hover over a country for its count. Click it for the list of ASNs and the notes that mention them.
- Pinch on the trackpad over the panels to change the text size, or over the map to zoom.

## Optional

- **Read only one folder of notes:** Settings → Dataroutes Atlas → "Vault folder to index". Empty means the whole vault.
- **Add map layers:** put `.geojson` or `.shp` files (with their `.dbf` and `.prj`) in the `maps` folder inside the plugin folder, reopen the atlas, and tick them in the Layers panel.
- **Zotero:** the panel reads the Zotero app on the same computer, if it is running.
- **Google Drive:** needs your own Google client ID. You can ignore this panel.

The plugin downloads ASN registry data from the five regional registries and RIPE once a week. Your notes are not sent anywhere.

Country borders: Natural Earth (public domain).
