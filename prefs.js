import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

// GSettings changes rebuild every overlay. Wait for the user to stop typing
// instead of tearing the overlays down on every keystroke.
const COMMIT_DELAY_MS = 350;

export default class WhiteSurTitlebarPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const settingsConnections = [];
        const commitSources = [];
        const commits = [];

        window.connect('close-request', () => {
            for (const commit of commits)
                commit();
            return false;
        });
        window.connect('destroy', () => {
            while (commitSources.length) {
                GLib.source_remove(commitSources.pop());
            }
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

        const addEnabledRow = (group, enabledKey, subtitle) => {
            const enabledRow = new Adw.SwitchRow({
                title: '启用 WhiteSur 标题栏按钮',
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
            group.add(enabledRow);
        };

        const addWindowClassesGroup = ({
            page,
            groupTitle,
            enabledKey,
            enabledSubtitle,
            settingsKey,
            description,
            resetSubtitle,
        }) => {
            const windowGroup = new Adw.PreferencesGroup({
                title: groupTitle,
                description,
            });
            page.add(windowGroup);

            addEnabledRow(windowGroup, enabledKey, enabledSubtitle);

            const classesRow = new Adw.EntryRow({
                title: '窗口类名',
            });
            classesRow.text = settings.get_string(settingsKey);

            let commitSource = 0;
            let syncing = false;

            const cancelCommit = () => {
                if (!commitSource)
                    return;

                GLib.source_remove(commitSource);
                const index = commitSources.indexOf(commitSource);
                if (index >= 0)
                    commitSources.splice(index, 1);
                commitSource = 0;
            };

            const commit = () => {
                cancelCommit();
                const value = classesRow.text;
                if (value !== settings.get_string(settingsKey))
                    settings.set_string(settingsKey, value);
            };
            commits.push(commit);

            const scheduleCommit = () => {
                if (syncing)
                    return;

                cancelCommit();
                const sourceId = GLib.timeout_add(
                    GLib.PRIORITY_DEFAULT, COMMIT_DELAY_MS, () => {
                        const index = commitSources.indexOf(sourceId);
                        if (index >= 0)
                            commitSources.splice(index, 1);
                        commitSource = 0;
                        commit();
                        return GLib.SOURCE_REMOVE;
                    });
                commitSource = sourceId;
                commitSources.push(sourceId);
            };

            classesRow.connect('changed', scheduleCommit);
            connectSetting(settings, `changed::${settingsKey}`, () => {
                const value = settings.get_string(settingsKey);
                if (classesRow.text !== value) {
                    syncing = true;
                    classesRow.text = value;
                    syncing = false;
                }
            });

            windowGroup.add(classesRow);

            const resetRow = new Adw.ActionRow({
                title: '恢复默认',
                subtitle: resetSubtitle,
            });
            const resetButton = new Gtk.Button({
                label: '恢复默认',
                valign: Gtk.Align.CENTER,
            });
            resetButton.connect('clicked', () => {
                cancelCommit();
                settings.reset(settingsKey);
            });
            resetRow.add_suffix(resetButton);
            windowGroup.add(resetRow);
        };

        const matchingPage = new Adw.PreferencesPage({
            title: '窗口匹配',
            icon_name: 'focus-windows-symbolic',
        });
        window.add(matchingPage);

        addWindowClassesGroup({
            page: matchingPage,
            groupTitle: 'QQ',
            enabledKey: 'qq-enabled',
            enabledSubtitle: '在匹配的 QQ 窗口上显示交通灯按钮。',
            settingsKey: 'window-classes',
            description: '只对匹配的 QQ 窗口生效，多个类名用英文逗号分隔。默认 QQ,linuxqq。',
            resetSubtitle: '将 QQ 窗口类名改回 QQ,linuxqq。',
        });

        addWindowClassesGroup({
            page: matchingPage,
            groupTitle: 'OpenCode',
            enabledKey: 'opencode-enabled',
            enabledSubtitle: '在匹配的 OpenCode 窗口上显示交通灯按钮。',
            settingsKey: 'opencode-window-classes',
            description: '只对匹配的 OpenCode 窗口生效，多个类名用英文逗号分隔。默认 ai.opencode.desktop,opencode。',
            resetSubtitle: '将 OpenCode 窗口类名改回 ai.opencode.desktop,opencode。',
        });

        addWindowClassesGroup({
            page: matchingPage,
            groupTitle: 'Eudic',
            enabledKey: 'eudic-enabled',
            enabledSubtitle: '在 Eudic 主窗口和设置窗口上显示交通灯按钮。',
            settingsKey: 'eudic-window-classes',
            description: '只对标题为“欧路词典”或“设置中心”的匹配 Eudic 窗口生效，多个类名用英文逗号分隔。默认 eudic。交通灯固定显示在右侧。',
            resetSubtitle: '将 Eudic 窗口类名改回 eudic。',
        });

        addWindowClassesGroup({
            page: matchingPage,
            groupTitle: '飞书',
            enabledKey: 'feishu-enabled',
            enabledSubtitle: '在匹配的飞书窗口上显示交通灯按钮。',
            settingsKey: 'feishu-window-classes',
            description: '只对匹配的飞书窗口生效，多个类名用英文逗号分隔。默认 bytedance-feishu。交通灯固定显示在右侧。',
            resetSubtitle: '将飞书窗口类名改回 bytedance-feishu。',
        });

        addWindowClassesGroup({
            page: matchingPage,
            groupTitle: 'WPS',
            enabledKey: 'wps-enabled',
            enabledSubtitle: '在匹配的 WPS 窗口上显示交通灯按钮。',
            settingsKey: 'wps-window-classes',
            description: '只对匹配的 WPS 窗口生效，多个类名用英文逗号分隔。默认 wpsoffice。交通灯固定显示在右侧。',
            resetSubtitle: '将 WPS 窗口类名改回 wpsoffice。',
        });

        const positionPage = new Adw.PreferencesPage({
            title: '按钮位置',
            icon_name: 'preferences-desktop-appearance-symbolic',
        });
        window.add(positionPage);

        const positionGroup = new Adw.PreferencesGroup({
            title: 'QQ 按钮位置',
            description: '选择 QQ 窗口的交通灯按钮显示在左侧还是右侧，默认左侧。OpenCode、Eudic、飞书和 WPS 固定显示在右侧。',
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
