import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {EudicTitlebarController} from './lib/eudic.js';
import {OpenCodeTitlebarController} from './lib/opencode.js';
import {QQTitlebarController} from './lib/qq.js';

export default class WhiteSurTitlebarExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._qq = new QQTitlebarController();
        this._opencode = new OpenCodeTitlebarController();
        this._eudic = new EudicTitlebarController();
        this._qq.enable(this._settings);
        this._opencode.enable(this._settings);
        this._eudic.enable(this._settings);
    }

    disable() {
        if (this._eudic) {
            this._eudic.disable();
            this._eudic = null;
        }
        if (this._opencode) {
            this._opencode.disable();
            this._opencode = null;
        }
        if (this._qq) {
            this._qq.disable();
            this._qq = null;
        }
        this._settings = null;
    }
}
