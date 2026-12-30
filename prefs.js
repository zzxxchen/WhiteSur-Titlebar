import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class WhiteSurTitlebarPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const settingsConnections = [];

        window.connect('destroy', () => {
            while (settingsConnections.length) {
                const [object, id] = settingsConnections.pop();
                try {
                    object.disconnect(id);
                } catch {
                    // The settings object may already be gone.
                }
            }
        });

        const connectSetting = (object, signal, callback) => {
            const id = object.connect(signal, callback);
            settingsConnections.push([object, id]);
            return id;
        };

        const matchingPage = new Adw.PreferencesPage({
            title: '窗口匹配',
            icon_name: 'focus-windows-symbolic',
        });
        window.add(matchingPage);

        const appGroup = new Adw.PreferencesGroup({
            title: '应用开关',
            description: '选择需要显示 WhiteSur 标题栏按钮的应用。',
        });
        matchingPage.add(appGroup);

        const apps = [
            {
                title: 'QQ',
                enabledKey: 'qq-enabled',
                subtitle: '在 QQ 窗口上显示交通灯按钮。',
            },
            {
                title: 'OpenCode',
                enabledKey: 'opencode-enabled',
                subtitle: '在 OpenCode 窗口上显示交通灯按钮。',
            },
            {
                title: 'Eudic',
                enabledKey: 'eudic-enabled',
                subtitle: '在 Eudic 主窗口和设置窗口上显示交通灯按钮。',
            },
            {
                title: '飞书',
                enabledKey: 'feishu-enabled',
                subtitle: '在飞书窗口上显示交通灯按钮。',
            },
            {
                title: 'WPS',
                enabledKey: 'wps-enabled',
                subtitle: '在 WPS 窗口上显示交通灯按钮。',
            },
            {
                title: 'RustDesk',
                enabledKey: 'rustdesk-enabled',
                subtitle: '在 RustDesk 窗口上显示交通灯按钮。',
            },
        ];

        for (const {title, enabledKey, subtitle} of apps) {
            const enabledRow = new Adw.SwitchRow({
                title,
                subtitle,
            });
            enabledRow.active = settings.get_boolean(enabledKey);
            enabledRow.connect('notify::active', () => {
                if (enabledRow.active !== settings.get_boolean(enabledKey))
                    settings.set_boolean(enabledKey, enabledRow.active);
            });
            connectSetting(settings, `changed::${enabledKey}`, () => {
                const active = settings.get_boolean(enabledKey);
                if (enabledRow.active !== active)
                    enabledRow.active = active;
            });
            appGroup.add(enabledRow);
        }

        const positionPage = new Adw.PreferencesPage({
            title: '按钮位置',
            icon_name: 'preferences-desktop-appearance-symbolic',
        });
        window.add(positionPage);

        const positionGroup = new Adw.PreferencesGroup({
            title: 'QQ 按钮位置',
            description: '选择 QQ 窗口的交通灯按钮显示在左侧还是右侧，默认左侧。OpenCode、Eudic、飞书、WPS 和 RustDesk 固定显示在右侧。',
        });
        positionPage.add(positionGroup);

        const positionRow = new Adw.ComboRow({
            title: '按钮位置',
            model: Gtk.StringList.new(['左侧', '右侧']),
        });
        positionRow.selected =
            settings.get_string('controls-position') === 'right' ? 1 : 0;
        positionRow.connect('notify::selected', () => {
            const value = positionRow.selected === 1 ? 'right' : 'left';
            if (value !== settings.get_string('controls-position'))
                settings.set_string('controls-position', value);
        });
        positionGroup.add(positionRow);

        connectSetting(settings, 'changed::controls-position', () => {
            const selected =
                settings.get_string('controls-position') === 'right'
                    ? 1
                    : 0;
            if (positionRow.selected !== selected)
                positionRow.selected = selected;
        });
    }
}
