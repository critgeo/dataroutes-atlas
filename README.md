# Dataroutes Atlas

An Obsidian plugin that maps the networks (ASNs) mentioned in your notes. It finds the AS numbers you have written, looks up the country where each one is registered, and shades a world map accordingly. Click a country to see its ASNs and the notes that mention them.

## Install

The country map is included, so there is nothing to set up for the map.

1. Download `dataroutes-atlas.zip` from the [latest release](../../releases/latest) and unzip it. Use that file rather than the green "Code" button: the folder must be called `dataroutes-atlas`.
2. In Obsidian, open **Settings → Community plugins** and turn community plugins on if asked.
3. Next to "Installed plugins", click the folder icon. The plugins folder opens.
4. Copy the whole `dataroutes-atlas` folder into it.
5. Restart Obsidian, then switch on **Dataroutes Atlas** in Community plugins.
6. Click the globe icon in the left bar.

**To check that it works:** write `AS3356` in any note. After a few seconds, the United States should be shaded, and hovering over it should show the count.

## What you see

| Area | What it shows |
|---|---|
| Map | Countries shaded by the number of ASNs from your notes registered there. Hover for the count. |
| Country tab | For the country you clicked: its ASNs and links to your notes. With no country selected: an overview, including ASNs no longer assigned to anyone. |
| Layers tab | Extra map layers you can switch on and off. Only the country map is included, so this starts empty. |
| Recently modified notes | Your latest notes. |
| Zotero | Recent items from the Zotero app on the same computer, when it is running. |
| Live notebooks | Notes whose properties include `type: notebook` and `status: LIVE`. |
| Recent files | Recent Google Drive files. Needs your own Google client ID, so you can ignore it. |

Drag the dividers between panels to resize them, and double-click a divider to reset it. Pinch or scroll over the map to zoom. On a tablet, pinch over a panel to change its text size; with an iPad trackpad, hold Cmd or Ctrl and scroll instead.

## How it works

1. **It reads your notes.** It picks up `AS3356`, `AS 3356` and `ASN 3356`, and plain numbers in a table column headed `ASN`, `AS`, `Peer AS` or similar. Private and reserved numbers are ignored.
2. **It looks up each ASN** in the allocation files of the five regional internet registries (RIPE NCC, ARIN, APNIC, LACNIC, AFRINIC).
3. **It shades the map.** The more ASNs registered in a country, the darker the colour.

Recent copies of the registry files are included, and the plugin downloads new ones once a week.

**Read the map with care:** it shows where an ASN is *registered*, not where the network operates. Google's AS15169 counts only for the United States, although Google has equipment in many countries.

## Read only some of your notes

By default the plugin reads the whole vault. To limit it, open **Settings → Dataroutes Atlas → Vault folder to index** and enter a folder name.

## Add your own map layers

You can add cables, landing points, internet exchanges or any other layer:

1. Open the `maps` folder inside the `dataroutes-atlas` plugin folder.
2. Add your files, in subfolders if you like. Each folder becomes a heading in the Layers tab.
3. Close and reopen the atlas, then tick the layer in the Layers tab.

- **Formats:** GeoJSON (`.geojson`, `.json`) or shapefile (`.shp`). Keep a shapefile's `.dbf`, `.prj` and `.shx` files next to it.
- **Coordinates:** longitude and latitude (WGS 84). Projected shapefiles are refused.
- **Choose what goes on top:** with two or more layers ticked, the Layers tab starts with a list of them. Use ↑ and ↓ to move a layer; the first one is drawn on top. The order is saved.
- **Click a cable or point** to see its details. Click empty space to select the country.

To keep your layers somewhere else, change **Cartography folder (computer)** in the settings. iOS and Android use **Cartography folder (iOS / Android)**, which must be a folder inside the vault. Copy the `countries` folder there too, because the map needs it.

## Updating

Replace the plugin files with those from the new release. Save your `maps` folder and `data.json` (your settings) first, and put them back afterwards.

## Problems

| Problem | Try this |
|---|---|
| "Folder not found" or "base layer not found" | Check that the plugin folder is called `dataroutes-atlas` and contains `maps/countries`. If your vault's settings folder is not `.obsidian`, correct the path in both **Cartography folder** settings. |
| No country is shaded | Check that your notes contain ASNs and that "Vault folder to index" is empty or correct. Then run **Rebuild vault ASN index** from the command palette. |
| Registry data looks old | Run **Refresh registry data** from the command palette. |

Developed and used on a Mac. Also used on an iPad. Windows, Linux and Android have not been tested.

## Privacy

Your notes are read on your computer and are not sent anywhere. The plugin goes online to download the public registry files, and contacts Zotero or Google only if you set those up.

Licences and data sources: see [THIRD-PARTY.md](THIRD-PARTY.md).
