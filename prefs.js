/* prefs.js
 *
 * Home Assistant Tiles - preferences
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {HaClient} from './lib/haClient.js';
import * as E from './lib/entities.js';
import {MAX_SHORTCUTS} from './lib/shortcuts.js';

const SMART_HOME_UUID = 'smart-home@chlumskyvaclav.gmail.com';
const MAIN_ENTITY_DOMAINS = new Set(['light', 'switch', 'fan', 'input_boolean', 'cover', 'automation', 'lock']);

// GNOME's own keybinding schemas, checked before recording a shortcut
const GNOME_KEYBINDING_SCHEMAS = [
    'org.gnome.desktop.wm.keybindings',
    'org.gnome.shell.keybindings',
    'org.gnome.mutter.keybindings',
    'org.gnome.mutter.wayland.keybindings',
    'org.gnome.settings-daemon.plugins.media-keys',
];

// Gtk.accelerator_parse knows <Super> but not the X11-style <Mod4> GNOME
// schemas sometimes use; normalise the modifier names before parsing
function parseAccelerator(text) {
    if (!text)
        return null;
    const normalized = text.trim()
        .replace(/<Mod4>/gi, '<Super>')
        .replace(/<Mod1>/gi, '<Alt>');
    const [ok, keyval, mods] = Gtk.accelerator_parse(normalized);
    if (!ok)
        return null;
    return {keyval, mods: mods & Gtk.accelerator_get_default_mod_mask()};
}

// The first GNOME keybinding using this accelerator, or null. Custom
// shortcuts are checked too and reported by name.
function gnomeShortcutKey(accelerator) {
    const wanted = parseAccelerator(accelerator);
    if (!wanted)
        return null;
    const source = Gio.SettingsSchemaSource.get_default();
    for (const schemaId of GNOME_KEYBINDING_SCHEMAS) {
        const schema = source.lookup(schemaId, true);
        if (!schema)
            continue;
        let settings;
        try {
            settings = new Gio.Settings({settings_schema: schema});
        } catch {
            continue;
        }
        for (const key of schema.list_keys()) {
            if (schema.get_key(key).get_value_type().dup_string() !== 'as')
                continue;
            for (const value of settings.get_strv(key)) {
                const parsed = parseAccelerator(value);
                if (parsed && parsed.keyval === wanted.keyval && parsed.mods === wanted.mods)
                    return key;
            }
        }
    }

    const mediaKeys = source.lookup('org.gnome.settings-daemon.plugins.media-keys', true);
    if (!mediaKeys)
        return null;
    let mediaSettings;
    try {
        mediaSettings = new Gio.Settings({settings_schema: mediaKeys});
    } catch {
        return null;
    }
    for (const path of mediaSettings.get_strv('custom-keybindings')) {
        const schema = source.lookup('org.gnome.settings-daemon.plugins.media-keys.custom-keybinding', true);
        if (!schema)
            continue;
        let settings;
        try {
            settings = new Gio.Settings({settings_schema: schema, path});
        } catch {
            continue;
        }
        const parsed = parseAccelerator(settings.get_string('binding'));
        if (parsed && parsed.keyval === wanted.keyval && parsed.mods === wanted.mods) {
            const name = settings.get_string('name');
            return `Custom shortcut "${name || path}"`;
        }
    }
    return null;
}

const newId = () => GLib.uuid_string_random().slice(0, 8);

function parseJson(text) {
    try {
        const value = JSON.parse(text);
        return Array.isArray(value) ? value : [];
    } catch {
        return [];
    }
}

// Home Assistant connections saved by the Smart Home extension, as [{name, url, token}]
function smartHomeConnections() {
    const dirs = [
        GLib.build_filenamev([GLib.get_user_data_dir(), 'gnome-shell', 'extensions', SMART_HOME_UUID, 'schemas']),
        GLib.build_filenamev(['/usr/share/gnome-shell/extensions', SMART_HOME_UUID, 'schemas']),
    ];
    for (const dir of dirs) {
        if (!GLib.file_test(dir, GLib.FileTest.IS_DIR))
            continue;
        try {
            const source = Gio.SettingsSchemaSource.new_from_directory(dir, Gio.SettingsSchemaSource.get_default(), false);
            const schema = source.lookup('org.gnome.shell.extensions.smart-home', false);
            if (!schema?.has_key('home-assistant'))
                continue;
            const value = new Gio.Settings({settings_schema: schema}).get_value('home-assistant').recursiveUnpack();
            return Object.values(value).filter(c => c.ip && c.accessToken).map(c => {
                let url = c.ip.includes('://') ? c.ip : `http://${c.ip}`;
                const defaultPort = url.startsWith('https') ? '443' : '80';
                if (c.port && c.port !== defaultPort && !/:\d+$/.test(url))
                    url = `${url}:${c.port}`;
                return {name: c.name || url, url, token: c.accessToken};
            });
        } catch (e) {
            console.warn(`[Home Assistant Tiles] Could not read Smart Home settings: ${e.message}`);
        }
    }
    return [];
}

const escape = text => GLib.markup_escape_text(text, -1);

// GTK only finds icons through icon themes, so lay the bundled and cached
// Material Design Icons out as one; then the preferences window can use the
// same names as the tiles (e.g. "lightbulb-symbolic").
function registerIconTheme(extensionPath) {
    const themeDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'ha-tiles', 'prefs']);
    const actionsDir = GLib.build_filenamev([themeDir, 'hicolor', 'scalable', 'actions']);
    GLib.mkdir_with_parents(actionsDir, 0o755);

    for (const sourceDir of [
        GLib.build_filenamev([extensionPath, 'icons', 'mdi']),
        GLib.build_filenamev([GLib.get_user_cache_dir(), 'ha-tiles', 'mdi']),
    ]) {
        if (!GLib.file_test(sourceDir, GLib.FileTest.IS_DIR))
            continue;
        let enumerator;
        try {
            enumerator = Gio.File.new_for_path(sourceDir)
                .enumerate_children('standard::name,standard::type', Gio.FileQueryInfoFlags.NONE, null);
        } catch {
            continue;
        }
        let info;
        while ((info = enumerator.next_file(null)) !== null) {
            const fileName = info.get_name();
            if (info.get_file_type() !== Gio.FileType.REGULAR || !fileName.endsWith('-symbolic.svg'))
                continue;
            const target = Gio.File.new_for_path(GLib.build_filenamev([actionsDir, fileName]));
            if (target.query_exists(null))
                continue;
            try {
                Gio.File.new_for_path(GLib.build_filenamev([sourceDir, fileName]))
                    .copy(target, Gio.FileCopyFlags.OVERWRITE, null, null);
            } catch {
                // an unreadable icon falls back to the system default
            }
        }
    }

    const iconTheme = Gtk.IconTheme.get_for_display(Gdk.Display.get_default());
    if (!iconTheme.get_search_path().includes(themeDir))
        iconTheme.add_search_path(themeDir);
}

const safeIconName = name => (name && /^[a-z0-9-]+$/.test(name) ? name : 'applications-system');

function iconImage(name) {
    return new Gtk.Image({
        icon_name: `${safeIconName(name)}-symbolic`,
        pixel_size: 20,
        valign: Gtk.Align.CENTER,
    });
}

function setIcon(image, name) {
    image.icon_name = `${safeIconName(name)}-symbolic`;
}

const CSS = `
.haqs-badge {
    background-color: var(--accent-bg-color);
    color: var(--accent-fg-color);
    border-radius: 999px;
    padding: 2px 9px;
    font-weight: bold;
    transition: transform 200ms ease-out, background-color 200ms;
}
.haqs-badge.empty {
    background-color: alpha(currentColor, 0.15);
    color: inherit;
}
.haqs-badge.pulse {
    transform: scale(1.3);
}
`;

// Drag-and-drop reordering within one list. The drag carries "<scope>\n<ref>" so
// rows only accept drops from their own list (tiles, a tile's sections, a group's members).
function makeReorderable(row, scope, ref, onMove) {
    row.add_prefix(new Gtk.Image({icon_name: 'list-drag-handle-symbolic', css_classes: ['dim-label']}));

    const source = new Gtk.DragSource({actions: Gdk.DragAction.MOVE});
    source.connect('prepare', () => {
        const value = new GObject.Value();
        value.init(GObject.TYPE_STRING);
        value.set_string(`${scope}\n${ref}`);
        return Gdk.ContentProvider.new_for_value(value);
    });
    source.connect('drag-begin', src => src.set_icon(new Gtk.WidgetPaintable({widget: row}), 0, 0));
    row.add_controller(source);

    const target = Gtk.DropTarget.new(GObject.TYPE_STRING, Gdk.DragAction.MOVE);
    target.connect('drop', (_target, value) => {
        const [fromScope, fromRef] = value.split('\n');
        if (fromScope !== scope || fromRef === ref)
            return false;
        onMove(fromRef, ref);
        return true;
    });
    row.add_controller(target);
}

// Items for entity drop-downs: "name\tentity id". The selected value shows the name;
// the open list shows the full name with the entity id underneath.
function entityItemFactory(inList) {
    const factory = new Gtk.SignalListItemFactory();
    factory.connect('setup', (_f, item) => {
        const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 2});
        const name = new Gtk.Label({xalign: 0});
        if (inList) {
            name.set({wrap: true, max_width_chars: 40, width_chars: 28});
            const id = new Gtk.Label({xalign: 0, css_classes: ['dim-label', 'caption']});
            box.append(name);
            box.append(id);
        } else {
            name.set({ellipsize: 3 /* Pango.EllipsizeMode.END */, max_width_chars: 24});
            box.append(name);
        }
        item.child = box;
    });
    factory.connect('bind', (_f, item) => {
        const [name, id] = item.item.string.split('\t');
        const box = item.child;
        box.get_first_child().label = name;
        const idLabel = box.get_first_child().get_next_sibling();
        if (idLabel) {
            idLabel.label = id;
            idLabel.visible = !!id;
        }
    });
    return factory;
}

// A search entry that filters rows by title and subtitle
function searchGroup(rows) {
    const group = new Adw.PreferencesGroup();
    const entry = new Gtk.SearchEntry({placeholder_text: 'Search by name, entity ID or area'});
    entry.connect('search-changed', () => {
        const query = entry.text.trim().toLowerCase();
        for (const row of rows)
            row.visible = !query || `${row.title} ${row.subtitle}`.toLowerCase().includes(query);
    });
    group.add(entry);
    return group;
}

// Move `from` to where `to` is: after it when dragging down, before it when dragging up
function moveRef(list, from, to) {
    const result = list.filter(r => r !== from);
    const at = result.indexOf(to);
    result.splice(list.indexOf(from) < list.indexOf(to) ? at + 1 : at, 0, from);
    return result;
}

function button(label, {icon = null, css = []} = {}) {
    const b = icon
        ? new Gtk.Button({icon_name: icon, tooltip_text: label, valign: Gtk.Align.CENTER})
        : new Gtk.Button({label, valign: Gtk.Align.CENTER});
    css.forEach(c => b.add_css_class(c));
    if (icon)
        b.add_css_class('flat');
    return b;
}

// The capture dialog lives outside the class so the connections it makes are
// tied to the transient window rather than to the row's lifecycle.
function openShortcutEditor(row) {
    if (row._editor) {
        row._editor.present();
        return;
    }
    const content = new Adw.StatusPage({
        title: 'New shortcut',
        description: row.subtitle || 'Press the keys to use',
        icon_name: 'preferences-desktop-keyboard-shortcuts-symbolic',
    });
    const editor = new Adw.Window({
        modal: true,
        hide_on_close: true,
        transient_for: row.get_root(),
        width_request: 420,
        height_request: 280,
        content,
    });
    row._editor = editor;
    const controller = new Gtk.EventControllerKey();
    editor.add_controller(controller);
    controller.connect('key-pressed', (_c, keyval, keycode, state) => {
        row._onKeyPressed(keyval, keycode, state);
        return Gdk.EVENT_STOP;
    });
    editor.connect('destroy', () => {
        if (row._editor === editor)
            row._editor = null;
    });
    editor.present();
}

// A row that records a key combination. Adapted from the Caffeine extension's
// shortcut widget; validation follows GNOME Control Center's keyboard panel.
const ShortcutRow = GObject.registerClass(
class ShortcutRow extends Adw.ActionRow {
    constructor({title, subtitle = '', accelerator = '', onChanged}) {
        super({title, subtitle, activatable: true});
        this._accelerator = accelerator;
        this._onChanged = onChanged;
        this._editor = null;
        this._label = new Gtk.ShortcutLabel({
            accelerator,
            disabled_text: 'New shortcut…',
            valign: Gtk.Align.CENTER,
        });
        this.add_suffix(this._label);
        this.connect('activated', () => this._capture());
    }

    _capture() {
        openShortcutEditor(this);
    }

    _onKeyPressed(keyval, keycode, state) {
        let mask = state & Gtk.accelerator_get_default_mod_mask();
        mask &= ~Gdk.ModifierType.LOCK_MASK;

        if (!mask && keyval === Gdk.KEY_Escape) {
            this._closeEditor();
            return;
        }
        if (!mask && keyval === Gdk.KEY_BackSpace) {
            this._save();
            return;
        }
        if (!this._isValidBinding(mask, keycode, keyval) || !this._isValidAccel(mask, keyval))
            return;
        this._save(keyval, keycode, mask);
    }

    _closeEditor() {
        const editor = this._editor;
        this._editor = null;
        editor?.destroy();
    }

    _save(keyval = 0, keycode = 0, mask = 0) {
        const accelerator = keyval || keycode
            ? Gtk.accelerator_name_with_keycode(null, keyval, keycode, mask)
            : '';
        this._closeEditor();
        if (accelerator === this._accelerator)
            return;
        this._accelerator = accelerator;
        this._label.accelerator = accelerator;
        this._onChanged(accelerator);
    }

    // https://gitlab.gnome.org/GNOME/gnome-control-center/-/blob/main/panels/keyboard/keyboard-shortcuts.c
    _keyvalIsForbidden(keyval) {
        return [
            Gdk.KEY_Home,
            Gdk.KEY_Left,
            Gdk.KEY_Up,
            Gdk.KEY_Right,
            Gdk.KEY_Down,
            Gdk.KEY_Page_Up,
            Gdk.KEY_Page_Down,
            Gdk.KEY_End,
            Gdk.KEY_Tab,
            Gdk.KEY_KP_Tab,
            Gdk.KEY_ISO_Left_Tab,
            Gdk.KEY_BackSpace,
            Gdk.KEY_Sys_Req,
            Gdk.KEY_Print,
            Gdk.KEY_KP_Enter,
            Gdk.KEY_Return,
            Gdk.KEY_Mode_switch,
        ].includes(keyval);
    }

    _isValidBinding(mask, keycode, keyval) {
        return !(mask === 0 || (mask === Gdk.ModifierType.SHIFT_MASK && keycode !== 0 &&
            ((keyval >= Gdk.KEY_a && keyval <= Gdk.KEY_z) ||
                (keyval >= Gdk.KEY_A && keyval <= Gdk.KEY_Z) ||
                (keyval >= Gdk.KEY_0 && keyval <= Gdk.KEY_9) ||
                (keyval >= Gdk.KEY_kana_fullstop && keyval <= Gdk.KEY_semivoicedsound) ||
                (keyval >= Gdk.KEY_Arabic_comma && keyval <= Gdk.KEY_Arabic_sukun) ||
                (keyval >= Gdk.KEY_Serbian_dje && keyval <= Gdk.KEY_Cyrillic_HARDSIGN) ||
                (keyval >= Gdk.KEY_Greek_ALPHAaccent && keyval <= Gdk.KEY_Greek_omega) ||
                (keyval >= Gdk.KEY_hebrew_doublelowline && keyval <= Gdk.KEY_hebrew_taf) ||
                (keyval >= Gdk.KEY_Thai_kokai && keyval <= Gdk.KEY_Thai_lekkao) ||
                (keyval >= Gdk.KEY_Hangul_Kiyeog && keyval <= Gdk.KEY_Hangul_J_YeorinHieuh) ||
                (keyval === Gdk.KEY_space && mask === 0) || this._keyvalIsForbidden(keyval)))
        );
    }

    _isValidAccel(mask, keyval) {
        return Gtk.accelerator_valid(keyval, mask) || (keyval === Gdk.KEY_Tab && mask !== 0);
    }
});

export default class HaTilesPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        this._settings = this.getSettings();
        this._window = window;
        registerIconTheme(this.path);

        const css = new Gtk.CssProvider();
        css.load_from_string(CSS);
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
        window.set_default_size(720, 820);
        window.search_enabled = true;

        this._client = new HaClient({subscribe: false});
        window.connect('close-request', () => {
            this._client?.destroy();
            this._client = null;
            this._settings = null;
            this._window = null;
            this._tilesPage = null;
            this._shortcutsPage = null;
            this._groupsPage = null;
            this._displayPage = null;
            this._dynamicGroups = null;
            this._expanded = null;
            this._statusRow = null;
            this._statusIcon = null;
            return false;
        });

        this._tilesPage = new Adw.PreferencesPage({title: 'Tiles', icon_name: 'view-grid-symbolic'});
        this._shortcutsPage = new Adw.PreferencesPage({title: 'Shortcuts', icon_name: 'preferences-desktop-keyboard-shortcuts-symbolic'});
        this._groupsPage = new Adw.PreferencesPage({title: 'Groups', icon_name: 'view-list-symbolic'});
        this._displayPage = new Adw.PreferencesPage({title: 'Display', icon_name: 'preferences-desktop-display-symbolic'});

        window.add(this._buildConnectionPage());
        window.add(this._tilesPage);
        window.add(this._shortcutsPage);
        window.add(this._groupsPage);
        window.add(this._displayPage);

        this._dynamicGroups = new Map();
        this._expanded = new Set(); // expander rows kept open across rebuilds
        this._refreshAll();
        this._connect();
    }

    //#region Data
    get _ready() {
        return this._client.registryLoaded;
    }

    _connect() {
        const url = this._settings.get_string('url').trim();
        const token = this._settings.get_string('token').trim();
        if (!url || !token) {
            this._setStatus('Enter the URL and access token, then press Enter or Apply', 'dialog-information-symbolic');
            return;
        }
        this._setStatus('Connecting…', 'content-loading-symbolic');
        this._client.configure(url, token);
        this._client.whenReady(10).then(() => {
            if (!this._client)
                return;
            const c = this._client;
            this._setStatus(`Connected to ${c.config?.location_name ?? 'Home Assistant'} · Home Assistant ${c.config?.version ?? ''} · ${c.states.size} entities, ${c.areas.size} areas`,
                'emblem-ok-symbolic');
            this._refreshAll();
        }).catch(e => {
            if (!this._client)
                return;
            this._setStatus(`Could not connect: ${e.message}`, 'dialog-error-symbolic');
            this._client.configure('', '');
        });
    }

    _entitiesSorted(filter = () => true) {
        const ids = [...this._client.states.keys()].filter(filter);
        return ids.sort((a, b) => E.friendlyName(this._client, a).localeCompare(E.friendlyName(this._client, b)));
    }

    _entitySubtitle(id) {
        const areaId = E.entityAreaId(this._client, id);
        const area = areaId ? this._client.areas.get(areaId)?.name : null;
        return area ? `${id} · ${area}` : id;
    }

    // Opens a page on top of the window (with a back button). build(render) returns
    // the page's groups; call render() to rebuild them, e.g. after a reorder.
    _pushSubpage(title, build, onHidden) {
        const page = new Adw.PreferencesPage();
        const toolbar = new Adw.ToolbarView({content: page});
        toolbar.add_top_bar(new Adw.HeaderBar());
        const nav = new Adw.NavigationPage({title, child: toolbar});
        let groups = [];
        const render = () => {
            groups.forEach(g => page.remove(g));
            groups = build(render);
            groups.forEach(g => page.add(g));
        };
        render();
        if (onHidden)
            nav.connect('hidden', onHidden);
        this._window.push_subpage(nav);
    }

    // [search, list] for a list group whose rows are SwitchRows
    _withSearch(list) {
        const rows = [];
        const collect = w => {
            for (let c = w.get_first_child(); c; c = c.get_next_sibling())
                c instanceof Adw.SwitchRow ? rows.push(c) : collect(c);
        };
        collect(list);
        return [searchGroup(rows), list];
    }

    _subpageRow(title, subtitle, onActivate, suffix = null) {
        const row = new Adw.ActionRow({title: escape(title), subtitle: escape(subtitle), activatable: true});
        if (suffix)
            row.add_suffix(suffix);
        row.add_suffix(new Gtk.Image({icon_name: 'go-next-symbolic'}));
        row.connect('activated', onActivate);
        return row;
    }

    _trackExpanded(row, key) {
        row.expanded = this._expanded.has(key);
        row.connect('notify::expanded', () => {
            row.expanded ? this._expanded.add(key) : this._expanded.delete(key);
        });
    }

    _load(key) {
        return parseJson(this._settings.get_string(key));
    }

    _save(key, value) {
        this._settings.set_string(key, JSON.stringify(value));
    }

    _refreshAll() {
        this._refreshTiles();
        this._refreshShortcuts();
        this._refreshGroups();
        this._refreshDisplay();
    }

    // Swap a page's dynamic content group for a freshly built one
    _replaceGroups(page, key, groups) {
        for (const g of this._dynamicGroups.get(key) ?? [])
            page.remove(g);
        groups.forEach(g => page.add(g));
        this._dynamicGroups.set(key, groups);
    }

    _notConnectedGroup(what) {
        const group = new Adw.PreferencesGroup();
        group.add(new Adw.ActionRow({
            title: 'Not connected',
            subtitle: `Connect to Home Assistant on the Connection page to choose ${what}.`,
            activatable: false,
        }));
        return group;
    }
    //#endregion Data

    //#region Connection page
    _buildConnectionPage() {
        const page = new Adw.PreferencesPage({title: 'Connection', icon_name: 'network-server-symbolic'});

        const group = new Adw.PreferencesGroup({
            title: 'Home Assistant',
            description: 'Create a long-lived access token in Home Assistant under your profile → Security.',
        });
        const urlRow = new Adw.EntryRow({title: 'URL', text: this._settings.get_string('url'), show_apply_button: true});
        urlRow.connect('apply', () => {
            this._settings.set_string('url', urlRow.text.trim());
            this._connect();
        });
        const tokenRow = new Adw.PasswordEntryRow({title: 'Access token', text: this._settings.get_string('token'), show_apply_button: true});
        tokenRow.connect('apply', () => {
            this._settings.set_string('token', tokenRow.text.trim());
            this._connect();
        });
        group.add(urlRow);
        group.add(tokenRow);

        this._statusRow = new Adw.ActionRow({title: 'Status', activatable: false});
        this._statusIcon = new Gtk.Image({valign: Gtk.Align.CENTER});
        this._statusRow.add_prefix(this._statusIcon);
        const retry = button('Reconnect', {icon: 'view-refresh-symbolic'});
        retry.connect('clicked', () => this._connect());
        this._statusRow.add_suffix(retry);
        group.add(this._statusRow);
        page.add(group);

        const imports = smartHomeConnections();
        if (imports.length) {
            const importGroup = new Adw.PreferencesGroup({
                title: 'Import',
                description: 'Use a connection already saved by the Smart Home extension.',
            });
            for (const conn of imports) {
                const row = new Adw.ActionRow({title: conn.name, subtitle: conn.url});
                const importButton = button('Use this connection', {css: ['suggested-action']});
                importButton.connect('clicked', () => {
                    urlRow.text = conn.url;
                    tokenRow.text = conn.token;
                    this._settings.set_string('url', conn.url);
                    this._settings.set_string('token', conn.token);
                    this._connect();
                });
                row.add_suffix(importButton);
                importGroup.add(row);
            }
            page.add(importGroup);
        }
        return page;
    }

    _setStatus(text, icon) {
        if (!this._statusRow)
            return;
        this._statusRow.subtitle = GLib.markup_escape_text(text, -1);
        this._statusIcon.icon_name = icon;
    }
    //#endregion Connection page

    //#region Tiles page
    _refreshTiles() {
        const tiles = this._load('tiles');
        const groups = [];
        const save = () => this._save('tiles', tiles);

        const list = new Adw.PreferencesGroup({
            title: 'Quick Settings tiles',
            description: 'Each tile is a button in Quick Settings; its arrow opens a menu with the sections you choose. Drag tiles to reorder them.',
        });
        const add = new Adw.ButtonRow({title: 'Add tile'});
        add.connect('activated', () => {
            // No sections until the user picks some; the tile has no menu until then
            const tile = {id: newId(), title: 'New tile', icon: 'auto', primary: '', sections: [], wide: false, indicator: false};
            tiles.push(tile);
            this._expanded.add(`tile:${tile.id}`);
            save();
            this._refreshTiles();
        });
        groups.push(list);

        if (!tiles.length) {
            list.add(new Adw.ActionRow({
                title: 'No tiles yet',
                subtitle: 'A default "Home Assistant" tile showing every section is used until you add one.',
                activatable: false,
            }));
        }
        for (const tile of tiles) {
            const row = this._tileRow(tiles, tile, save);
            makeReorderable(row, 'tiles', tile.id, (from, to) => {
                const ids = moveRef(tiles.map(t => t.id), from, to);
                tiles.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
                save();
                this._refreshTiles();
            });
            list.add(row);
        }
        list.add(add);

        if (!this._ready)
            groups.push(this._notConnectedGroup('what tile buttons switch, and sections'));
        this._replaceGroups(this._tilesPage, 'tiles', groups);
    }

    // The icon the tile would show: its own choice, else its area, else its
    // first target entity, matching HaTile._tileIcon()
    _tileIconName(tile) {
        if (tile.icon && tile.icon !== 'auto')
            return tile.icon.replace(/^mdi:/, '');
        if (this._ready) {
            const target = E.resolveTarget(this._client, tile.primary);
            if (target?.areaId && this._client.areas.get(target.areaId)?.icon)
                return E.areaIconOf(this._client, target.areaId);
            if (target?.ids.length)
                return E.entityIcon(this._client, target.ids[0]);
        }
        return 'home-assistant';
    }

    _tileRow(tiles, tile, save) {
        const expander = new Adw.ExpanderRow({title: escape(tile.title || 'Untitled'), subtitle: this._tileSummary(tile)});
        this._trackExpanded(expander, `tile:${tile.id}`);
        const tileIcon = iconImage(this._tileIconName(tile));
        expander.add_prefix(tileIcon);
        const resummarize = () => {
            expander.title = escape(tile.title || 'Untitled');
            expander.subtitle = this._tileSummary(tile);
        };

        const del = button('Remove tile', {icon: 'user-trash-symbolic'});
        del.connect('clicked', () => {
            tiles.splice(tiles.indexOf(tile), 1);
            save();
            this._refreshTiles();
        });
        expander.add_suffix(del);

        const title = new Adw.EntryRow({title: 'Name', text: tile.title ?? ''});
        title.connect('changed', () => {
            tile.title = title.text;
            save();
            resummarize();
        });
        expander.add_row(title);

        const icon = new Adw.EntryRow({title: 'Icon: "auto" or an mdi: name, e.g. mdi:desk', text: tile.icon ?? 'auto'});
        icon.connect('changed', () => {
            tile.icon = icon.text.trim() || 'auto';
            save();
            setIcon(tileIcon, this._tileIconName(tile));
        });
        expander.add_row(icon);

        if (this._ready) {
            // Areas, then devices, then single entities. Entities hidden in Home Assistant
            // (e.g. the switch behind a light) only clutter the list.
            const {areas, devices} = E.targetCandidates(this._client);
            const entities = this._entitiesSorted(id => MAIN_ENTITY_DOMAINS.has(E.domainOf(id)) &&
                (!this._client.entities.get(id)?.hidden || id === tile.primary));
            const count = ids => {
                const noun = ids.every(id => E.domainOf(id) === 'light') ? 'light' : 'entity';
                return `${ids.length} ${ids.length === 1 ? noun : noun === 'light' ? 'lights' : 'entities'}`;
            };
            const refs = ['', ...areas.map(a => a.ref), ...devices.map(d => d.ref), ...entities];
            // Each item is "name\tsecond line"; search matches either part
            const items = [
                'None — the tile switches its lights\t',
                ...areas.map(a => `${a.name}\tArea · ${count(a.ids)}`),
                ...devices.map(d => `${d.name}\tDevice · ${count(d.ids)}`),
                ...entities.map(id => `${E.friendlyName(this._client, id)}\t${id}`),
            ];
            const primary = new Adw.ComboRow({
                title: 'Tile button',
                subtitle: 'What clicking the tile switches: an area, a device or a single entity. With icon "auto", the tile uses its area icon.',
                model: Gtk.StringList.new(items),
                enable_search: true,
                // Search needs to know which text to match; StringList items expose it as "string"
                expression: new Gtk.PropertyExpression(Gtk.StringObject, null, 'string'),
                search_match_mode: Gtk.StringFilterMatchMode.SUBSTRING,
                factory: entityItemFactory(false),
                list_factory: entityItemFactory(true),
                selected: Math.max(0, refs.indexOf(tile.primary)),
            });
            primary.connect('notify::selected', () => {
                // The name follows the target while it is still the default or the previous
                // target's name; a name the user typed is kept
                const previous = tile.primary ? E.resolveTarget(this._client, tile.primary).name : null;
                tile.primary = refs[primary.selected] ?? '';
                if (!tile.title || tile.title === 'New tile' || tile.title === previous) {
                    tile.title = tile.primary ? E.resolveTarget(this._client, tile.primary).name : 'New tile';
                    title.text = tile.title;
                }
                save();
                resummarize();
                setIcon(tileIcon, this._tileIconName(tile));
            });
            expander.add_row(primary);
            expander.add_row(this._subpageRow('Sections', 'Which areas and groups the menu shows, and their order',
                () => this._pushSubpage(`${tile.title || 'Tile'} · Sections`,
                    render => this._tileSectionsGroups(tile, save, render),
                    () => this._refreshTiles())));
        }

        const wide = new Adw.SwitchRow({title: 'Wide tile', subtitle: 'Span both Quick Settings columns', active: !!tile.wide});
        wide.connect('notify::active', () => {
            tile.wide = wide.active;
            save();
        });
        expander.add_row(wide);

        const indicator = new Adw.SwitchRow({title: 'Top bar icon', subtitle: 'Show the tile icon in the top bar while it is on', active: !!tile.indicator});
        indicator.connect('notify::active', () => {
            tile.indicator = indicator.active;
            save();
        });
        expander.add_row(indicator);

        expander.add_row(new ShortcutRow({
            title: 'Keyboard shortcut',
            subtitle: 'Toggles this tile’s button from anywhere',
            accelerator: tile.shortcut ?? '',
            onChanged: accelerator => {
                if (!this._acceptShortcut(accelerator, {tileId: tile.id})) {
                    this._refreshTiles();
                    return;
                }
                tile.shortcut = accelerator;
                save();
            },
        }));
        return expander;
    }

    // Which sections the tile shows, in menu order; drag to reorder
    _tileSectionsGroups(tile, save, render) {
        const sections = E.allSections(this._client, this._load('groups'));
        const allRefs = sections.map(s => s.ref);
        const byRef = new Map(sections.map(s => [s.ref, s]));

        const allGroup = new Adw.PreferencesGroup();
        const allRow = new Adw.SwitchRow({
            title: 'All sections',
            subtitle: 'Includes areas and groups added later',
            active: tile.sections === 'all',
        });
        allGroup.add(allRow);

        const list = new Adw.PreferencesGroup({title: 'Sections', description: 'Drag to set the menu order.'});
        let syncing = false;
        const rows = [];
        const selected = () => tile.sections === 'all' ? [...allRefs] : [...tile.sections];
        for (const ref of E.orderRefs(allRefs, tile.sectionOrder)) {
            const section = byRef.get(ref);
            const row = new Adw.SwitchRow({
                title: escape(section.name),
                subtitle: ref.startsWith('group:') ? 'Custom group' : ref === 'unassigned' ? 'Entities without an area' : 'Area',
                active: selected().includes(ref),
            });
            row.connect('notify::active', () => {
                if (syncing)
                    return;
                const current = selected();
                tile.sections = row.active ? [...new Set([...current, ref])] : current.filter(r => r !== ref);
                syncing = true;
                allRow.active = false;
                syncing = false;
                save();
            });
            makeReorderable(row, `sections:${tile.id}`, ref, (from, to) => {
                tile.sectionOrder = moveRef(E.orderRefs(allRefs, tile.sectionOrder), from, to);
                save();
                render();
            });
            rows.push(row);
            list.add(row);
        }

        allRow.connect('notify::active', () => {
            if (syncing)
                return;
            tile.sections = allRow.active ? 'all' : [...allRefs];
            syncing = true;
            rows.forEach(r => (r.active = true));
            syncing = false;
            save();
        });
        return [allGroup, list];
    }

    _tileSummary(tile) {
        const parts = [];
        if (tile.primary)
            parts.push(this._ready ? E.resolveTarget(this._client, tile.primary).name : tile.primary);
        parts.push(tile.sections === 'all' ? 'all sections' : `${tile.sections?.length ?? 0} sections`);
        return escape(parts.join(' · '));
    }
    //#endregion Tiles page

    //#region Groups page
    _refreshGroups() {
        const groups = this._load('groups');
        const result = [];
        const save = () => this._save('groups', groups);

        const list = new Adw.PreferencesGroup({
            title: 'Custom groups',
            description: 'Group devices and entities your own way, e.g. all beacons together. ' +
                'Members of a custom group are not shown in their Home Assistant area. ' +
                'Areas themselves are managed in Home Assistant.',
        });
        const add = new Adw.ButtonRow({title: 'Add group'});
        add.connect('activated', () => {
            const group = {id: newId(), name: 'New group', icon: 'mdi:group', devices: [], entities: [], order: [], exclude: []};
            groups.push(group);
            this._expanded.add(`group:${group.id}`);
            save();
            this._refreshGroups();
            this._refreshTiles();
        });
        result.push(list);

        if (!groups.length)
            list.add(new Adw.ActionRow({title: 'No custom groups', subtitle: 'Sections follow your Home Assistant areas.', activatable: false}));
        for (const group of groups) {
            const row = this._groupRow(groups, group, save);
            makeReorderable(row, 'groups', group.id, (from, to) => {
                const ids = moveRef(groups.map(g => g.id), from, to);
                groups.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
                save();
                this._refreshGroups();
                this._refreshTiles();
            });
            list.add(row);
        }
        list.add(add);

        if (!this._ready)
            result.push(this._notConnectedGroup('devices and entities'));
        this._replaceGroups(this._groupsPage, 'groups', result);
    }

    _groupRow(groups, group, save) {
        group.devices ??= [];
        group.entities ??= [];
        group.exclude ??= [];
        const summary = () => escape(`${group.devices.length} devices, ${group.entities.length} entities`);
        const expander = new Adw.ExpanderRow({title: escape(group.name || 'Untitled'), subtitle: summary()});
        this._trackExpanded(expander, `group:${group.id}`);

        const del = button('Remove group', {icon: 'user-trash-symbolic'});
        del.connect('clicked', () => {
            groups.splice(groups.indexOf(group), 1);
            save();
            this._refreshGroups();
            this._refreshTiles();
        });
        expander.add_suffix(del);

        const name = new Adw.EntryRow({title: 'Name', text: group.name ?? ''});
        name.connect('changed', () => {
            group.name = name.text;
            expander.title = escape(group.name || 'Untitled');
            save();
        });
        expander.add_row(name);

        const icon = new Adw.EntryRow({title: 'Icon: an mdi: name, e.g. mdi:map-marker-radius', text: group.icon ?? ''});
        icon.connect('changed', () => {
            group.icon = icon.text.trim();
            save();
        });
        expander.add_row(icon);

        if (!this._ready)
            return expander;

        // The name follows the group's only member while it is still "New group" or that
        // automatic name; a name the user typed is kept
        const autoName = () => {
            if (!this._ready)
                return null;
            const refs = E.groupMemberRefs(group);
            if (refs.length !== 1)
                return null;
            const id = refs[0].slice(refs[0].indexOf(':') + 1);
            return refs[0].startsWith('device:') ? this._client.devices.get(id)?.name ?? null : E.friendlyName(this._client, id);
        };
        let lastAutoName = autoName();

        // Member count badge, updated live while devices and entities are switched on and off
        const badge = new Gtk.Label({css_classes: ['haqs-badge'], valign: Gtk.Align.CENTER});
        let pulseId = 0;
        const updateMembers = (animate = true) => {
            if (animate) {
                const next = autoName();
                if (next && (!group.name || group.name === 'New group' || group.name === lastAutoName)) {
                    group.name = next;
                    name.text = group.name;
                    lastAutoName = next;
                }
            }
            const count = String(E.groupMemberRefs(group).length);
            expander.subtitle = summary();
            if (badge.label === count)
                return;
            badge.label = count;
            count === '0' ? badge.add_css_class('empty') : badge.remove_css_class('empty');
            if (!animate)
                return;
            badge.add_css_class('pulse');
            if (pulseId)
                GLib.Source.remove(pulseId);
            pulseId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                pulseId = 0;
                badge.remove_css_class('pulse');
                return GLib.SOURCE_REMOVE;
            });
        };
        badge.connect('destroy', () => pulseId && GLib.Source.remove(pulseId));
        updateMembers(false);

        const refresh = () => this._refreshGroups();
        const title = what => `${group.name || 'Group'} · ${what}`;
        expander.add_row(this._subpageRow('Add devices', 'A device brings all of its entities',
            () => this._pushSubpage(title('Add devices'), () => this._withSearch(this._deviceChoiceGroup(group, save, updateMembers)), refresh)));
        expander.add_row(this._subpageRow('Add single entities', 'Entities without their whole device',
            () => this._pushSubpage(title('Add single entities'), () => this._withSearch(this._entityChoiceGroup(group, save, updateMembers)), refresh)));
        expander.add_row(this._subpageRow('Members', 'Devices and entities in menu order; choose what each device shows',
            () => this._pushSubpage(title('Members'), render => [this._membersGroup(group, save, render)], refresh),
            badge));
        return expander;
    }

    _toggleMember(group, list, id, active, save, onChange) {
        const set = new Set(group[list]);
        active ? set.add(id) : set.delete(id);
        group[list] = [...set];
        save();
        onChange();
    }

    _deviceChoiceGroup(group, save, onChange) {
        const list = new Adw.PreferencesGroup({description: 'A device brings all of its entities; choose which ones show under Members.'});
        const deviceIds = [...this._client.devices.keys()]
            .filter(id => E.deviceEntities(this._client, id).length)
            .sort((a, b) => (this._client.devices.get(a)?.name ?? '').localeCompare(this._client.devices.get(b)?.name ?? ''));
        for (const deviceId of deviceIds) {
            const device = this._client.devices.get(deviceId);
            const area = device?.areaId ? this._client.areas.get(device.areaId)?.name : null;
            const row = new Adw.SwitchRow({
                title: escape(device?.name || deviceId),
                subtitle: escape([area, `${E.deviceEntities(this._client, deviceId).length} entities`].filter(Boolean).join(' · ')),
                active: group.devices.includes(deviceId),
            });
            row.connect('notify::active', () => this._toggleMember(group, 'devices', deviceId, row.active, save, onChange));
            list.add(row);
        }
        return list;
    }

    _entityChoiceGroup(group, save, onChange) {
        const list = new Adw.PreferencesGroup();
        for (const id of this._entitiesSorted(id => !this._client.entities.get(id)?.category)) {
            const row = new Adw.SwitchRow({
                title: escape(E.friendlyName(this._client, id)),
                subtitle: escape(this._entitySubtitle(id)),
                active: group.entities.includes(id),
            });
            row.connect('notify::active', () => this._toggleMember(group, 'entities', id, row.active, save, onChange));
            list.add(row);
        }
        return list;
    }

    _membersGroup(group, save, render) {
        const list = new Adw.PreferencesGroup({description: 'Drag to set the menu order. Open a device to choose which of its entities show.'});
        const refs = E.groupMemberRefs(group);
        if (!refs.length)
            list.add(new Adw.ActionRow({title: 'No members yet', subtitle: 'Use Add devices or Add single entities.', activatable: false}));
        refs.forEach(ref => list.add(this._memberRow(group, ref, save, render)));
        return list;
    }

    _memberRow(group, ref, save, render) {
        const client = this._client;
        const id = ref.slice(ref.indexOf(':') + 1);
        let row;
        if (ref.startsWith('device:')) {
            const deviceName = client.devices.get(id)?.name || id;
            const ids = E.deviceEntities(client, id);
            const shown = () => `${ids.filter(e => !group.exclude.includes(e)).length} of ${ids.length} entities shown`;
            row = new Adw.ExpanderRow({title: escape(deviceName), subtitle: shown()});
            this._trackExpanded(row, `member:${group.id}:${ref}`);
            for (const entityId of ids) {
                const entityRow = new Adw.SwitchRow({
                    title: escape(E.shortName(client, entityId, [deviceName])),
                    subtitle: escape(entityId),
                    active: !group.exclude.includes(entityId),
                });
                entityRow.connect('notify::active', () => {
                    const exclude = new Set(group.exclude);
                    entityRow.active ? exclude.delete(entityId) : exclude.add(entityId);
                    group.exclude = [...exclude];
                    row.subtitle = shown();
                    save();
                });
                row.add_row(entityRow);
            }
        } else {
            row = new Adw.ActionRow({title: escape(E.friendlyName(client, id)), subtitle: escape(this._entitySubtitle(id))});
        }
        makeReorderable(row, `members:${group.id}`, ref, (from, to) => {
            group.order = moveRef(E.groupMemberRefs(group), from, to);
            save();
            render();
        });
        return row;
    }
    //#endregion Groups page

    //#region Shortcuts page
    // Entity shortcuts are stored as "entity_id<TAB>accelerator"; the shell
    // registers them together with the per-tile shortcuts.
    _entityShortcuts() {
        return this._settings.get_strv('entity-shortcuts').map(entry => {
            const index = entry.indexOf('\t');
            return index < 0
                ? {entityId: entry, accelerator: ''}
                : {entityId: entry.slice(0, index), accelerator: entry.slice(index + 1)};
        }).filter(entry => entry.entityId);
    }

    _saveEntityShortcuts(shortcuts) {
        this._settings.set_strv('entity-shortcuts',
            shortcuts.map(({entityId, accelerator}) => `${entityId}\t${accelerator}`));
    }

    // Tile and entity shortcuts with a non-empty accelerator, excluding one item
    _shortcutCount({tileId = null, entityId = null} = {}) {
        let count = 0;
        for (const tile of this._load('tiles')) {
            if (tile.id !== tileId && tile.shortcut?.trim())
                count++;
        }
        for (const entry of this._entityShortcuts()) {
            if (entry.entityId !== entityId && entry.accelerator)
                count++;
        }
        return count;
    }

    // Whether a newly captured accelerator can be saved for this tile or entity
    _acceptShortcut(accelerator, {tileId = null, entityId = null} = {}) {
        if (!accelerator)
            return true;
        const gnomeKey = gnomeShortcutKey(accelerator);
        if (gnomeKey) {
            this._toast(`Already used by GNOME: ${gnomeKey}`);
            return false;
        }
        if (this._shortcutTaken(accelerator, {tileId, entityId})) {
            this._toastDuplicate();
            return false;
        }
        if (this._shortcutCount({tileId, entityId}) >= MAX_SHORTCUTS) {
            this._toast(`At most ${MAX_SHORTCUTS} shortcuts`);
            return false;
        }
        return true;
    }

    _shortcutTaken(accelerator, {tileId = null, entityId = null} = {}) {
        if (!accelerator)
            return false;
        for (const tile of this._load('tiles')) {
            if (tile.id !== tileId && tile.shortcut === accelerator)
                return true;
        }
        for (const entry of this._entityShortcuts()) {
            if (entry.entityId !== entityId && entry.accelerator === accelerator)
                return true;
        }
        return false;
    }

    _toast(title) {
        this._window?.add_toast(new Adw.Toast({title}));
    }

    _toastDuplicate() {
        this._toast('That shortcut is already used');
    }

    _refreshShortcuts() {
        const result = [];
        const shortcuts = this._entityShortcuts();

        const list = new Adw.PreferencesGroup({
            title: 'Entity switches',
            description: 'Toggle a single entity from anywhere, whether or not its tile menu is open.',
        });
        if (!shortcuts.length) {
            list.add(new Adw.ActionRow({
                title: 'No entity shortcuts',
                subtitle: 'Add an entity, then record a key combination for it.',
                activatable: false,
            }));
        }
        for (const entry of shortcuts) {
            const row = new ShortcutRow({
                title: this._ready ? escape(E.friendlyName(this._client, entry.entityId)) : escape(entry.entityId),
                subtitle: this._ready ? escape(this._entitySubtitle(entry.entityId)) : '',
                accelerator: entry.accelerator,
                onChanged: accelerator => {
                    if (!this._acceptShortcut(accelerator, {entityId: entry.entityId})) {
                        this._refreshShortcuts();
                        return;
                    }
                    entry.accelerator = accelerator;
                    this._saveEntityShortcuts(shortcuts);
                },
            });
            const remove = button('Remove shortcut', {icon: 'user-trash-symbolic'});
            remove.connect('clicked', () => {
                this._saveEntityShortcuts(shortcuts.filter(s => s !== entry));
                this._refreshShortcuts();
            });
            row.add_prefix(iconImage(this._ready ? E.entityIcon(this._client, entry.entityId) : null));
            row.add_suffix(remove);
            list.add(row);
        }

        if (this._ready) {
            if (this._shortcutCount() >= MAX_SHORTCUTS) {
                list.add(new Adw.ActionRow({
                    title: `At most ${MAX_SHORTCUTS} shortcuts`,
                    subtitle: 'Remove a tile or entity shortcut to free a slot.',
                    activatable: false,
                }));
            } else {
                const add = new Adw.ButtonRow({title: 'Add entity shortcut'});
                add.connect('activated', () => this._pushSubpage('Add entity shortcut',
                    () => this._entityShortcutChoices(), () => this._refreshShortcuts()));
                list.add(add);
            }
        }
        result.push(list);

        if (!this._ready)
            result.push(this._notConnectedGroup('entities to toggle'));
        this._replaceGroups(this._shortcutsPage, 'shortcuts', result);
    }

    _entityShortcutChoices() {
        const existing = new Set(this._entityShortcuts().map(s => s.entityId));
        const rows = this._entitiesSorted(id => !existing.has(id) &&
                (E.isToggleable(id) || ['cover', 'scene', 'script', 'button'].includes(E.domainOf(id))))
            .map(id => {
                const row = new Adw.ActionRow({
                    title: escape(E.friendlyName(this._client, id)),
                    subtitle: escape(this._entitySubtitle(id)),
                    activatable: true,
                });
                row.add_prefix(iconImage(E.entityIcon(this._client, id)));
                row.add_suffix(new Gtk.Image({icon_name: 'list-add-symbolic'}));
                row.connect('activated', () => {
                    const shortcuts = this._entityShortcuts();
                    shortcuts.push({entityId: id, accelerator: ''});
                    this._saveEntityShortcuts(shortcuts);
                    this._window.pop_subpage?.();
                });
                return row;
            });
        const list = new Adw.PreferencesGroup({
            title: 'Entities',
            description: rows.length
                ? 'Choose an entity, then record its shortcut on the Shortcuts page.'
                : 'Every supported entity already has a shortcut.',
        });
        rows.forEach(row => list.add(row));
        return [searchGroup(rows), list];
    }
    //#endregion Shortcuts page

    //#region Display page
    _refreshDisplay() {
        const result = [];

        const domains = new Adw.PreferencesGroup({
            title: 'Entity types in areas',
            description: 'Which kinds of entities area sections show. Custom groups always show all of their members.',
        });
        const enabled = new Set(this._settings.get_strv('domains'));
        for (const [domain, label] of Object.entries(E.DOMAIN_LABELS)) {
            const row = new Adw.SwitchRow({title: label, active: enabled.has(domain)});
            row.connect('notify::active', () => {
                const current = new Set(this._settings.get_strv('domains'));
                row.active ? current.add(domain) : current.delete(domain);
                this._settings.set_strv('domains', [...current]);
            });
            domains.add(row);
        }
        result.push(domains);

        const behaviour = new Adw.PreferencesGroup({title: 'Behaviour'});
        const switches = [
            ['group-controls', 'Section controls', 'A switch for sections with two or more toggleable members; a brightness slider or color picker only when two or more lights support it'],
            ['hide-unavailable', 'Hide unavailable entities', ''],
            ['show-ha-hidden', 'Show entities hidden in Home Assistant', 'Hidden entities are usually duplicates, e.g. the switch behind a light'],
            ['shortcut-osd', 'Shortcut overlay', 'Show the icon and state on screen, like the volume overlay, when a keyboard shortcut is used'],
            ['debug', 'Debug logging', 'Log connection details to the system journal'],
        ];
        for (const [key, title, subtitle] of switches) {
            const row = new Adw.SwitchRow({title, subtitle});
            this._settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
            behaviour.add(row);
        }
        result.push(behaviour);

        if (this._ready) {
            const hiddenGroup = new Adw.PreferencesGroup({title: 'Visible entities'});
            const summary = () => `${this._settings.get_strv('hidden-entities').length} hidden`;
            const open = this._subpageRow('Entities', summary(), () => this._pushSubpage('Visible entities', () => {
                const hidden = new Set(this._settings.get_strv('hidden-entities'));
                const list = new Adw.PreferencesGroup({description: 'Hidden entities are left out of every menu.'});
                const rows = this._entitiesSorted().map(id => {
                    const row = new Adw.SwitchRow({
                        title: escape(E.friendlyName(this._client, id)),
                        subtitle: escape(this._entitySubtitle(id)),
                        active: !hidden.has(id),
                    });
                    row.connect('notify::active', () => {
                        row.active ? hidden.delete(id) : hidden.add(id);
                        this._settings.set_strv('hidden-entities', [...hidden]);
                        open.subtitle = summary();
                    });
                    list.add(row);
                    return row;
                });
                return [searchGroup(rows), list];
            }));
            hiddenGroup.add(open);
            result.push(hiddenGroup);
        }
        this._replaceGroups(this._displayPage, 'display', result);
    }
    //#endregion Display page
}
