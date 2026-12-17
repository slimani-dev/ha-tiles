/* extension.js
 *
 * Home Assistant Tiles
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {QuickMenuToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';

import {HaClient, State} from './lib/haClient.js';
import {IconCache} from './lib/icons.js';
import * as E from './lib/entities.js';
import {MAX_SHORTCUTS} from './lib/shortcuts.js';
import {DeviceHeaderItem, EntityItem, SectionHeaderItem} from './lib/widgets.js';

const DEFAULT_TILE = {id: 'default', title: 'Home Assistant', icon: 'mdi:home-assistant', primary: '', sections: 'all', wide: false, indicator: false};

// Keybindings must be backed by a schema key, so tiles and entities share a
// pool of fixed slot keys; their accelerators live in the tiles and
// entity-shortcuts settings.
const SHELL_VERSION = Number.parseInt(Config.PACKAGE_VERSION, 10);

function splitEntityShortcut(entry) {
    const index = entry.indexOf('\t');
    return index < 0 ? [entry, ''] : [entry.slice(0, index), entry.slice(index + 1)];
}

function parseJson(text, fallback) {
    try {
        const value = JSON.parse(text);
        return Array.isArray(value) ? value : fallback;
    } catch {
        return fallback;
    }
}

const HaTile = GObject.registerClass(
class HaTile extends QuickMenuToggle {
    constructor(ctx, config) {
        super({title: config.title || 'Home Assistant', toggleMode: false});
        this._ctx = ctx;
        this._config = config;
        this._items = [];
        this._sectionsKey = '';

        this.connect('clicked', () => this._onClicked());

        // Scrollable body so long entity lists don't overflow the screen
        this._section = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._section);
        this.menu.box.remove_child(this._section.actor);
        this._scroll = new St.ScrollView({
            style_class: 'haqs-scroll vfade',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            child: this._section.actor,
        });
        this.menu.box.add_child(this._scroll);

        // Size the list to the space below the tile each time the menu opens
        const open = this.menu.open.bind(this.menu);
        this.menu.open = animate => {
            this._fitToScreen();
            open(animate);
        };

        // Header buttons instead of menu rows, to leave the height to the list
        this._headerButtons = new St.BoxLayout({
            style_class: 'haqs-header-buttons',
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });
        for (const [icon, name, action] of [
            ['open-in-new', 'Open Home Assistant', () => ctx.openHomeAssistant()],
            ['cog', 'Settings', () => ctx.openPreferences()],
        ]) {
            const headerButton = new St.Button({
                style_class: 'icon-button haqs-header-button',
                child: new St.Icon({gicon: ctx.icons.lookup(icon)}),
                accessible_name: name,
                can_focus: true,
            });
            headerButton.connect('clicked', action);
            this._headerButtons.add_child(headerButton);
        }

        this.rebuild();
    }

    // The menu opens below this tile's row; give the list whatever height is left
    // on the monitor after the menu header and footer.
    _fitToScreen() {
        const monitor = Main.layoutManager.findMonitorForActor(this) ?? Main.layoutManager.primaryMonitor;
        const workArea = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
        const [, tileY] = this.get_transformed_position();
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;

        this._scroll.style = null;
        const [, boxHeight] = this.menu.box.get_preferred_height(-1);
        const [, listHeight] = this._scroll.get_preferred_height(-1);
        const chrome = boxHeight - listHeight + 48; // header, footer, menu padding and spacing
        const available = workArea.y + workArea.height - (tileY + this.height) - chrome;
        const maxHeight = Math.max(160 * scale, available);
        this._scroll.style = `max-height: ${Math.floor(maxHeight / scale)}px;`;
    }

    get config() {
        return this._config;
    }

    destroy() {
        // The list lives in a scroll view and the buttons in the menu header;
        // destroy them explicitly rather than relying on the menu's teardown
        this._section.destroy();
        this._scroll.destroy();
        this._headerButtons.destroy();
        this._section = null;
        this._scroll = null;
        this._headerButtons = null;
        this._items = [];
        super.destroy();
    }

    _sectionRefs() {
        const {sections, sectionOrder} = this._config;
        const refs = sections === 'all' || !Array.isArray(sections)
            ? E.allSections(this._ctx.client, this._ctx.settings.groups).map(s => s.ref)
            : sections;
        return E.orderRefs(refs, sectionOrder);
    }

    _resolve() {
        return E.resolveSections(this._ctx.client, this._sectionRefs(), this._ctx.settings);
    }

    rebuild() {
        const {client} = this._ctx;
        this._section.removeAll();
        this._items = [];

        const sections = client.registryLoaded ? this._resolve() : [];
        this._sectionsKey = JSON.stringify(sections.map(s => [s.ref, s.entities]));
        this._snapshotMembership();
        this._toggleIds = sections.flatMap(s => s.entities).filter(id => E.domainOf(id) === 'light');

        sections.forEach((section, index) => {
            if (index > 0)
                this._section.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            const header = new SectionHeaderItem(this._ctx, section);
            this._addItem(header);

            for (const cluster of E.clusterByDevice(client, section.entities, section.order)) {
                if (cluster.deviceId)
                    this._addItem(new DeviceHeaderItem(this._ctx, cluster));
                for (const id of cluster.entities) {
                    const row = new EntityItem(this._ctx, id, [cluster.name, section.name]);
                    if (cluster.deviceId)
                        row.add_style_class_name('haqs-in-device');
                    this._addItem(row);
                }
            }
        });

        // Without sections there is nothing to open: hide the menu arrow. Before the
        // registry loads, keep it for tiles that have sections configured.
        this.menuEnabled = client.registryLoaded ? sections.length > 0 : this._sectionRefs().length > 0;
        this.sync();
    }

    _addItem(item) {
        this._section.addMenuItem(item);
        if (item.colorPanel)
            this._section.addMenuItem(item.colorPanel);
        this._items.push(item);
    }

    // What decides which entities a section lists and in which order: the entity exists, is (un)available, and
    // its friendly name (sections are sorted by it). A state change that touches none of them (the usual one: a
    // sensor value, a light's brightness) cannot move an entity between sections.
    _membershipOf(id) {
        const st = this._ctx.client.states.get(id);
        return st ? `${E.isUnavailable(st) ? 0 : 1}|${st.attributes?.friendly_name ?? ''}` : undefined;
    }

    _snapshotMembership() {
        this._membership = new Map();
        for (const id of this._ctx.client.states.keys())
            this._membership.set(id, this._membershipOf(id));
    }

    _membershipMayHaveChanged(changedIds) {
        return changedIds.some(id => this._membershipOf(id) !== this._membership?.get(id));
    }

    // Rebuilds when section membership changed, otherwise syncs the changed rows
    update(changedIds) {
        // resolveSections() sorts every section and Home Assistant sends about two events per second for all the
        // entities: it is only run when one of the changed entities could change the membership.
        if (this._ctx.client.registryLoaded && this._membershipMayHaveChanged(changedIds)) {
            const key = JSON.stringify(this._resolve().map(s => [s.ref, s.entities]));
            this._snapshotMembership();
            if (key !== this._sectionsKey) {
                this.rebuild();
                return;
            }
        }
        const changed = new Set(changedIds);
        for (const item of this._items) {
            if (!item.entityId || changed.has(item.entityId))
                item.sync();
        }
        this.sync();
    }

    refreshIcons() {
        for (const item of this._items)
            item.refreshIcon ? item.refreshIcon() : item.sync();
        this.sync();
    }

    _tileIcon(on = null) {
        const {client} = this._ctx;
        const {icon, primary} = this._config;
        if (icon && icon !== 'auto')
            return icon.replace(/^mdi:/, '');
        const target = E.resolveTarget(client, primary);
        if (target?.areaId && client.areas.get(target.areaId)?.icon)
            return E.areaIconOf(client, target.areaId);
        if (target?.ids.length) {
            const id = target.ids[0];
            const state = client.states.get(id);
            return E.entityIcon(client, id,
                on === null || !state ? state : {...state, state: on ? 'on' : 'off'});
        }
        return 'home-assistant';
    }

    sync() {
        const {client, icons} = this._ctx;
        const {primary} = this._config;
        const connected = client.state === State.CONNECTED;

        const gicon = icons.lookup(this._tileIcon());
        this.gicon = gicon;

        const lightsOn = this._toggleIds.filter(id => E.isOn(client.states.get(id))).length;
        const target = E.resolveTarget(client, primary);
        const targetOn = target?.ids.filter(id => E.isOn(client.states.get(id))).length ?? 0;
        let subtitle;
        if (!connected)
            subtitle = client.state === State.AUTH_FAILED ? 'Login failed' : client.state === State.IDLE ? 'Not set up' : 'Connecting…';
        else if (target && !target.ids.length)
            subtitle = 'Unavailable';
        else if (target?.ids.length === 1)
            subtitle = E.stateLabel(client, target.ids[0]);
        else if (target)
            subtitle = targetOn ? `${targetOn} of ${target.ids.length} on` : 'Off';
        else
            subtitle = lightsOn ? `${lightsOn} on` : 'All off';

        this.checked = connected && (target ? targetOn > 0 : lightsOn > 0);
        this.subtitle = subtitle;
        this.reactive = connected;

        const menuSubtitle = connected
            ? (this._toggleIds.length ? `${lightsOn} of ${this._toggleIds.length} lights on` : '')
            : subtitle;
        this.menu.setHeader(gicon, this._config.title || 'Home Assistant', menuSubtitle);
        if (!this._headerButtons.get_parent()) {
            this.menu.addHeaderSuffix(this._headerButtons);
            // The header keeps an expanding spacer after the suffix and has no public
            // way to right-align it; hide the spacer so the buttons sit at the end
            this.menu._headerSpacer.hide();
        }
    }

    _onClicked() {
        const {client} = this._ctx;
        const target = E.resolveTarget(client, this._config.primary);
        // An area or device switches together: all off if any is on, otherwise all on.
        // Without a target, the tile switches the lights in its sections.
        const ids = target ? target.ids : this._toggleIds;
        if (!ids.length)
            return;
        const anyOn = ids.some(id => E.isOn(client.states.get(id)));
        this.checked = !anyOn; // optimistic
        if (target)
            return client.callService('homeassistant', anyOn ? 'turn_off' : 'turn_on', ids);
        return client.callService('light', anyOn ? 'turn_off' : 'turn_on', ids);
    }

    // What a keyboard shortcut overlay shows for this tile: its current state
    // and, for a single light, the level after the toggle. empty is set when
    // the tile has nothing to switch.
    osdInfo() {
        const {client} = this._ctx;
        const target = E.resolveTarget(client, this._config.primary);
        const ids = target ? target.ids : this._toggleIds;
        const title = this._config.title || 'Home Assistant';
        if (!ids.length) {
            return {
                title,
                empty: true,
                icon: this._ctx.icons.lookup(this._tileIcon()),
            };
        }
        const on = ids.some(id => E.isOn(client.states.get(id)));
        let level = null;
        if (ids.length === 1 && E.domainOf(ids[0]) === 'light') {
            const brightness = client.states.get(ids[0])?.attributes?.brightness;
            const pct = typeof brightness === 'number' ? brightness / 255 : 1;
            level = on ? 0 : pct;
        }
        return {
            title,
            empty: false,
            on,
            level,
            icon: this._ctx.icons.lookup(this._tileIcon(!on)),
        };
    }

    // What a keyboard shortcut does: the same as clicking the tile button.
    // Returns the service call promise, or undefined when there is nothing to switch.
    toggle() {
        return this._onClicked();
    }

});

const HaIndicator = GObject.registerClass(
class HaIndicator extends SystemIndicator {
    constructor(ctx, config) {
        super();
        this._indicator = this._addIndicator();
        this.tile = new HaTile(ctx, config);
        this.quickSettingsItems.push(this.tile);

        this.tile.bind_property('gicon', this._indicator, 'gicon', GObject.BindingFlags.SYNC_CREATE);
        const syncVisible = () => {
            this._indicator.visible = !!config.indicator && this.tile.checked;
        };
        this.tile.connectObject('notify::checked', syncVisible, this);
        syncVisible();
    }

    destroy() {
        this.tile.disconnectObject(this);
        this.quickSettingsItems.forEach(item => item.destroy());
        this.quickSettingsItems = [];
        this.tile = null;
        this._indicator = null;
        super.destroy();
    }
});

export default class HaTilesExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        const log = msg => {
            if (this._settings?.get_boolean('debug'))
                console.log(`[Home Assistant Tiles] ${msg}`);
        };
        this._log = log;

        this._client = new HaClient({log});
        this._icons = new IconCache(GLib.build_filenamev([this.path, 'icons', 'mdi']));
        this._ctx = {
            client: this._client,
            icons: this._icons,
            settings: {},
            openPreferences: () => {
                Main.panel.closeQuickSettings();
                this.openPreferences();
            },
            openHomeAssistant: () => {
                Main.panel.closeQuickSettings();
                const url = this._settings.get_string('url');
                if (url)
                    Gio.AppInfo.launch_default_for_uri(url, null);
            },
        };
        this._indicators = [];
        this._shortcutBindings = [];
        this._osdRefreshId = 0;
        this._osd = null;
        this._readSettings();
        this._createTiles();

        this._client.connectObject(
            'notify::state', () => this._indicators.forEach(i => i.tile.sync()),
            'states-changed', (_c, ids) => this._indicators.forEach(i => i.tile.update(ids)),
            'registry-changed', () => this._indicators.forEach(i => i.tile.rebuild()),
            this);
        this._icons.connectObject('changed', () => this._queueIconRefresh(), this);

        this._settings.connectObject(
            'changed::url', () => this._configureClient(),
            'changed::token', () => this._configureClient(),
            'changed::tiles', () => this._createTiles(),
            'changed::groups', () => this._settingsChanged(),
            'changed::domains', () => this._settingsChanged(),
            'changed::hidden-entities', () => this._settingsChanged(),
            'changed::show-ha-hidden', () => this._settingsChanged(),
            'changed::group-controls', () => this._settingsChanged(),
            'changed::hide-unavailable', () => this._settingsChanged(),
            'changed::entity-shortcuts', () => this._registerShortcuts(),
            this);

        this._configureClient();
    }

    disable() {
        this._unregisterShortcuts();
        if (this._osdRefreshId) {
            GLib.Source.remove(this._osdRefreshId);
            this._osdRefreshId = 0;
        }
        this._osd = null;
        if (this._iconRefreshId) {
            GLib.Source.remove(this._iconRefreshId);
            this._iconRefreshId = 0;
        }
        this._destroyTiles();
        this._settings.disconnectObject(this);
        this._client.disconnectObject(this);
        this._icons.disconnectObject(this);
        this._client.destroy();
        this._icons.destroy();
        this._client = null;
        this._icons = null;
        this._ctx = null;
        this._log = null;
        this._settings = null;
    }

    _configureClient() {
        this._client.configure(this._settings.get_string('url').trim(), this._settings.get_string('token').trim());
    }

    _readSettings() {
        const s = this._settings;
        Object.assign(this._ctx.settings, {
            groups: parseJson(s.get_string('groups'), []),
            domains: new Set(s.get_strv('domains')),
            hiddenEntities: new Set(s.get_strv('hidden-entities')),
            showHaHidden: s.get_boolean('show-ha-hidden'),
            groupControls: s.get_boolean('group-controls'),
            hideUnavailable: s.get_boolean('hide-unavailable'),
        });
    }

    _settingsChanged() {
        this._readSettings();
        this._indicators.forEach(i => i.tile.rebuild());
    }

    _createTiles() {
        this._destroyTiles();
        let tiles = parseJson(this._settings.get_string('tiles'), []);
        if (!tiles.length)
            tiles = [DEFAULT_TILE];
        for (const config of tiles) {
            const indicator = new HaIndicator(this._ctx, config);
            this._indicators.push(indicator);
            Main.panel.statusArea.quickSettings.addExternalIndicator(indicator, config.wide ? 2 : 1);
        }
        this._registerShortcuts();
    }

    _destroyTiles() {
        this._indicators?.forEach(i => i.destroy());
        this._indicators = [];
    }

    //#region Keyboard shortcuts
    // Tiles and entities keep their accelerators in settings; the actual
    // bindings are registered on the fixed shortcut-N schema keys.
    _registerShortcuts() {
        this._unregisterShortcuts();
        if (!this._settings)
            return;
        const actions = [];
        for (const indicator of this._indicators) {
            const accelerator = indicator.tile.config.shortcut?.trim();
            if (accelerator) {
                actions.push({
                    accelerator,
                    name: indicator.tile.config.title || 'Home Assistant',
                    handler: () => this._toggleTile(indicator.tile),
                });
            }
        }
        for (const entry of this._settings.get_strv('entity-shortcuts')) {
            const [entityId, accelerator] = splitEntityShortcut(entry);
            if (entityId && accelerator)
                actions.push({accelerator, name: entityId, handler: () => this._toggleEntity(entityId)});
        }
        if (actions.length > MAX_SHORTCUTS) {
            const skipped = actions.slice(MAX_SHORTCUTS)
                .map(action => `${action.accelerator} (${action.name})`).join(', ');
            this._log?.(`Skipped shortcuts over ${MAX_SHORTCUTS}: ${skipped}`);
        }
        actions.slice(0, MAX_SHORTCUTS).forEach(({accelerator, handler}, index) => {
            const key = `ha-tiles-shortcut-${index + 1}`;
            const current = this._settings.get_strv(key);
            if (current.length !== 1 || current[0] !== accelerator)
                this._settings.set_strv(key, [accelerator]);
            Main.wm.addKeybinding(key, this._settings, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                Shell.ActionMode.ALL, handler);
            this._shortcutBindings.push(key);
        });
        for (let index = actions.length; index < MAX_SHORTCUTS; index++) {
            const key = `ha-tiles-shortcut-${index + 1}`;
            if (this._settings.get_strv(key).length)
                this._settings.set_strv(key, []);
        }
    }

    _unregisterShortcuts() {
        for (const key of this._shortcutBindings ?? [])
            Main.wm.removeKeybinding(key);
        this._shortcutBindings = [];
    }

    // The same action as activating an entity row, plus the shortcut overlay
    _toggleEntity(entityId) {
        const {client, icons} = this._ctx;
        const name = E.friendlyName(client, entityId);
        const currentIcon = icons.lookup(E.entityIcon(client, entityId));
        if (client.state !== State.CONNECTED) {
            this._showOsd(currentIcon, `${name}: Home Assistant not connected`);
            return;
        }
        const state = client.states.get(entityId);
        if (E.isUnavailable(state))
            return;
        const domain = E.domainOf(entityId);
        const on = E.isOn(state);
        let request = null;
        if (E.isToggleable(entityId))
            request = client.callService('homeassistant', on ? 'turn_off' : 'turn_on', entityId);
        else if (domain === 'cover')
            request = client.callService('cover', 'toggle', entityId);
        else if (domain === 'scene' || domain === 'script')
            request = client.callService(domain, 'turn_on', entityId);
        else if (domain === 'button')
            request = client.callService('button', 'press', entityId);

        const icon = icons.lookup(E.entityIcon(client, entityId, {...state, state: on ? 'off' : 'on'}));
        let level = null;
        if (domain === 'light') {
            const brightness = state.attributes?.brightness;
            const pct = typeof brightness === 'number' ? brightness / 255 : 1;
            level = on ? 0 : pct;
        }
        let label;
        if (domain === 'scene' || domain === 'script')
            label = `${name} activated`;
        else if (domain === 'button')
            label = `${name} pressed`;
        else if (domain === 'cover')
            label = `${name} ${on ? 'closed' : 'open'}`;
        else
            label = `${name} ${on ? 'off' : 'on'}`;
        this._showOsd(icon, label, level);
        request?.then(ok => {
            if (!ok)
                this._showOsd(currentIcon, `${name}: failed`);
        });
    }

    _toggleTile(tile) {
        const info = tile.osdInfo();
        if (this._ctx.client.state !== State.CONNECTED) {
            this._showOsd(info.icon, `${info.title}: Home Assistant not connected`);
            return;
        }
        if (info.empty) {
            this._showOsd(info.icon, `${info.title}: nothing to switch`);
            return;
        }
        const request = tile.toggle();
        this._showOsd(info.icon, `${info.title} ${info.on ? 'off' : 'on'}`, info.level);
        request?.then(ok => {
            if (!ok)
                this._showOsd(info.icon, `${info.title}: failed`);
        });
    }

    // The shell's OSD ignores show() while it fades out (FADE_TIME is 100 ms
    // in osdWindow.js), so draw now and again after the fade to make sure a
    // quick second press still shows the new state.
    _showOsd(gicon, label, level = null) {
        if (!this._settings?.get_boolean('shortcut-osd'))
            return;
        this._osd = {gicon, label, level};
        this._drawOsd();
        if (this._osdRefreshId)
            GLib.Source.remove(this._osdRefreshId);
        this._osdRefreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            this._osdRefreshId = 0;
            this._drawOsd();
            return GLib.SOURCE_REMOVE;
        });
    }

    _drawOsd() {
        if (!this._osd || !this._settings?.get_boolean('shortcut-osd'))
            return;
        const {gicon, label, level} = this._osd;
        const maxLevel = level === null ? null : 1;
        if (SHELL_VERSION >= 49)
            Main.osdWindowManager.showAll(gicon, label, level, maxLevel);
        else
            Main.osdWindowManager.show(-1, gicon, label, level, maxLevel);
    }
    //#endregion Keyboard shortcuts

    _queueIconRefresh() {
        if (this._iconRefreshId)
            return;
        // Downloads finish in bursts; refresh once they settle
        this._iconRefreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            this._iconRefreshId = 0;
            this._indicators.forEach(i => i.tile.refreshIcons());
            return GLib.SOURCE_REMOVE;
        });
    }

}
