import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

const LOG_PREFIX = '[whitesur-titlebar]';
const EFFECT_NAME = 'ocw-titlebar';

// Rune draws OpenCode's Linux client-side titlebar in the top 44 logical
// pixels of the window surface. The native caption cluster on the right is
// 115px wide (three 34px cells, 3px gaps, 7px padding).
const TITLEBAR_HEIGHT = 44;
const MASK_WIDTH = 115;

// WhiteSur traffic lights: 16px dots in 24px hit cells (8px gaps), centered
// vertically in the titlebar, with a 14px margin from the right window edge.
const DOT_SIZE = 16;
const BUTTON_SIZE = 24;
const RIGHT_MARGIN = 14;
const GROUP_WIDTH = BUTTON_SIZE * 3;

// The mask colour is read per frame in the shader from this plain titlebar
// patch just left of the native caption cluster. In-app modal scrims (such as
// the image viewer) dim the whole titlebar, so the sample follows them in the
// same frame with no async readback delay.
const SAMPLE_CENTER_X = 11;
const SAMPLE_CENTER_Y = 9;
const SAMPLE_TAP_STEP = 2;

const BUTTONS = [
    {styleClass: 'oc-wsl-close', action: 'close'},
    {styleClass: 'oc-wsl-min', action: 'minimize'},
    {styleClass: 'oc-wsl-max', action: 'maximize'},
];

// Right-side layout follows GNOME / WhiteSur: minimize, maximize, close.
const BUTTON_ORDER = ['minimize', 'maximize', 'close'];

const FALLBACK_HEADERBAR_DARK = [0x37 / 255, 0x37 / 255, 0x37 / 255];
const FALLBACK_HEADERBAR_LIGHT = [1, 1, 1];

// OpenCode's default theme tokens:
//   dark:  background-bg-deep = grey-1200 #080808
//   light: background-bg-deep = grey-100  #fafafa
const OPENCODE_DARK_BG = [0x08 / 255, 0x08 / 255, 0x08 / 255];
const OPENCODE_LIGHT_BG = [0xfa / 255, 0xfa / 255, 0xfa / 255];

const SHADER_DECLARATIONS = `
uniform vec2 ocw_tex_origin;
uniform vec2 ocw_tex_size;
uniform vec4 ocw_content_rect;
uniform float ocw_titlebar_top;
uniform float ocw_titlebar_height;
uniform float ocw_mask_start;
uniform float ocw_enabled;
uniform vec3 ocw_source_bg;
uniform vec3 ocw_target_bg;
`;

// Covers only Rune's native caption-button area with OpenCode's own titlebar
// background colour, keeping the rest of the titlebar (tabs, menu, text,
// outer border highlight and rounded corner) untouched. Surface alpha is
// preserved so rounded corners and anti-aliasing stay intact.
//
// Clutter renders the effect into an offscreen texture that is enlarged by
// three pixels around the actor's paint box (see
// _clutter_actor_box_enlarge_for_effects). The shader therefore maps texture
// coordinates back into the actor's local coordinate system instead of
// assuming that texture coordinate 0..1 spans the actor size exactly.
const SHADER_CODE = `
  vec2 ocw_p = ocw_tex_origin +
      cogl_tex_coord0_in.xy * ocw_tex_size;
  float ocw_bottom = min(
      ocw_titlebar_top + ocw_titlebar_height, ocw_content_rect.w);
  bool ocw_in_titlebar =
      ocw_p.x >= ocw_content_rect.x && ocw_p.x < ocw_content_rect.z &&
      ocw_p.y >= ocw_titlebar_top && ocw_p.y < ocw_bottom;

  if (ocw_enabled > 0.5 && ocw_in_titlebar) {
      // Cover only Rune's native caption buttons with OpenCode's own titlebar
      // background. The rest of the titlebar, including its outer 1px border
      // highlight and rounded top-right corner, stays untouched.
      float ocw_mask_right = max(
          ocw_mask_start, ocw_content_rect.z - 8.0);
      float ocw_mask_top = ocw_titlebar_top + 4.0;
      float ocw_mask_bottom = ocw_bottom - 4.0;
      bool ocw_in_mask =
          ocw_p.x >= ocw_mask_start &&
          ocw_p.x < ocw_mask_right &&
          ocw_p.y >= ocw_mask_top &&
          ocw_p.y < ocw_mask_bottom;
      if (ocw_in_mask) {
          vec2 ocw_sample_center = vec2(
              ocw_mask_start - ${SAMPLE_CENTER_X.toFixed(1)},
              ocw_titlebar_top + ${SAMPLE_CENTER_Y.toFixed(1)});
          vec3 ocw_bg = ocw_source_bg;
          if (ocw_sample_center.x >= ocw_content_rect.x + 1.0) {
              vec4 ocw_accum = vec4(0.0);
              for (int ocw_y = -1; ocw_y <= 1; ocw_y++) {
                  for (int ocw_x = -1; ocw_x <= 1; ocw_x++) {
                      vec2 ocw_sample_p = ocw_sample_center +
                          vec2(float(ocw_x), float(ocw_y)) *
                          ${SAMPLE_TAP_STEP.toFixed(1)};
                      vec2 ocw_sample_uv = cogl_tex_coord0_in.xy +
                          (ocw_sample_p - ocw_p) / ocw_tex_size;
                      ocw_accum += texture2D(cogl_sampler0, ocw_sample_uv);
                  }
              }
              ocw_accum /= 9.0;
              if (ocw_accum.a > 0.0)
                  ocw_bg = ocw_accum.rgb / ocw_accum.a;
          }
          float ocw_alpha = cogl_color_out.a;
          cogl_color_out =
              vec4(ocw_bg * ocw_alpha, ocw_alpha);
      }
  }
`;

const OpenCodeTitlebarEffect = GObject.registerClass(
    class OpenCodeTitlebarEffect extends Shell.GLSLEffect {
        vfunc_build_pipeline() {
            this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT,
                SHADER_DECLARATIONS, SHADER_CODE, false);
        }

        constructor() {
            super();
            this._uniforms = {
                textureOrigin: this.get_uniform_location('ocw_tex_origin'),
                textureSize: this.get_uniform_location('ocw_tex_size'),
                contentRect: this.get_uniform_location('ocw_content_rect'),
                titlebarTop: this.get_uniform_location('ocw_titlebar_top'),
                titlebarHeight: this.get_uniform_location('ocw_titlebar_height'),
                maskStart: this.get_uniform_location('ocw_mask_start'),
                enabled: this.get_uniform_location('ocw_enabled'),
                sourceBg: this.get_uniform_location('ocw_source_bg'),
                targetBg: this.get_uniform_location('ocw_target_bg'),
            };
        }

        setState(state) {
            const set1 = (location, value) => {
                if (location >= 0)
                    this.set_uniform_float(location, 1, [value]);
            };
            const set2 = (location, x, y) => {
                if (location >= 0)
                    this.set_uniform_float(location, 2, [x, y]);
            };
            const set3 = (location, value) => {
                if (location >= 0)
                    this.set_uniform_float(location, 3, value);
            };
            const set4 = (location, value) => {
                if (location >= 0)
                    this.set_uniform_float(location, 4, value);
            };

            const u = this._uniforms;
            set2(u.textureOrigin, state.textureOrigin[0], state.textureOrigin[1]);
            set2(u.textureSize, state.textureSize[0], state.textureSize[1]);
            set4(u.contentRect, state.contentRect);
            set1(u.titlebarTop, state.titlebarTop);
            set1(u.titlebarHeight, state.titlebarHeight);
            set1(u.maskStart, state.maskStart);
            set1(u.enabled, state.enabled ? 1 : 0);
            set3(u.sourceBg, state.sourceBg);
            set3(u.targetBg, state.targetBg);
            this.queue_repaint();
        }
    });

// Mirrors Clutter's offscreen-effect texture allocation. Clutter takes the
// actor's paint volume, rounds its size and pads it asymmetrically by three
// pixels; `cogl_tex_coord0_in` then covers that padded texture rather than the
// actor allocation. Returning the padded box in actor-local coordinates lets
// the shader address pixels inside the window content precisely.
function computeEffectTextureGeometry(actor) {
    const rawWidth = actor.get_width();
    const rawHeight = actor.get_height();
    const actorWidth =
        Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : 1;
    const actorHeight =
        Number.isFinite(rawHeight) && rawHeight > 0 ? rawHeight : 1;
    let x1 = 0;
    let y1 = 0;
    let x2 = actorWidth;
    let y2 = actorHeight;
    let hasGeometry = rawWidth > 0 && rawHeight > 0 &&
        Number.isFinite(rawWidth) && Number.isFinite(rawHeight);

    try {
        const volume = actor.get_paint_volume?.();
        if (volume) {
            const origin = volume.get_origin();
            const width = volume.get_width();
            const height = volume.get_height();
            if (origin && Number.isFinite(width) && Number.isFinite(height) &&
                width > 0 && height > 0 &&
                Number.isFinite(origin.x) && Number.isFinite(origin.y)) {
                x1 = origin.x;
                y1 = origin.y;
                x2 = x1 + width;
                y2 = y1 + height;
                hasGeometry = true;
            }
        }
    } catch {
        // Fall back to the actor allocation if the paint volume is unavailable.
    }

    const roundedWidth = Math.round(x2 - x1);
    const roundedHeight = Math.round(y2 - y1);
    const expandedX2 = Math.ceil(x2 + 0.75);
    const expandedY2 = Math.ceil(y2 + 0.75);
    const expandedX1 = expandedX2 - roundedWidth - 3;
    const expandedY1 = expandedY2 - roundedHeight - 3;

    return {
        origin: [Math.trunc(expandedX1), Math.trunc(expandedY1)],
        size: [expandedX2 - expandedX1, expandedY2 - expandedY1],
        hasGeometry,
    };
}

function clampUnit(value) {
    return Math.min(1, Math.max(0, value));
}

function colorLuminance(color) {
    return 0.2126 * color[0] + 0.7152 * color[1] + 0.0722 * color[2];
}

function splitCssArguments(text) {
    const args = [];
    let depth = 0;
    let start = 0;

    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (char === '(') {
            depth++;
        } else if (char === ')') {
            depth--;
        } else if (char === ',' && depth === 0) {
            args.push(text.slice(start, i).trim());
            start = i + 1;
        }
    }
    args.push(text.slice(start).trim());
    return args;
}

function parseCssNumber(token) {
    const text = token.trim();
    if (text.endsWith('%')) {
        const value = Number.parseFloat(text.slice(0, -1));
        return Number.isFinite(value) ? value / 100 : null;
    }
    const value = Number.parseFloat(text);
    return Number.isFinite(value) ? value : null;
}

function parseCssColor(input) {
    if (!input)
        return null;

    const text = input.trim();
    if (!text)
        return null;

    const named = {
        black: [0, 0, 0],
        white: [1, 1, 1],
    };
    const namedColor = named[text.toLowerCase()];
    if (namedColor)
        return [...namedColor];

    const hex = text.match(/^#([0-9a-f]{3,8})$/i);
    if (hex) {
        const digits = hex[1];
        if (digits.length === 3 || digits.length === 4) {
            return [0, 1, 2].map(index =>
                parseInt(digits[index] + digits[index], 16) / 255);
        }
        if (digits.length === 6 || digits.length === 8) {
            return [0, 1, 2].map(index =>
                parseInt(digits.slice(index * 2, index * 2 + 2), 16) / 255);
        }
        return null;
    }

    const functional = text.match(/^(rgba?|mix)\((.*)\)$/i);
    if (!functional)
        return null;

    const name = functional[1].toLowerCase();
    const args = splitCssArguments(functional[2]);

    if (name === 'rgb' || name === 'rgba') {
        if (args.length < 3)
            return null;

        const channels = [];
        for (let i = 0; i < 3; i++) {
            const raw = args[i].trim();
            let value = parseCssNumber(raw);
            if (value === null)
                return null;
            if (!raw.endsWith('%'))
                value /= 255;
            channels.push(clampUnit(value));
        }
        return channels;
    }

    // GTK's mix(color1, color2, factor) weights color1 by (1 - factor)
    // and color2 by factor.
    if (name === 'mix') {
        if (args.length < 3)
            return null;
        const first = parseCssColor(args[0]);
        const second = parseCssColor(args[1]);
        const factor = parseCssNumber(args[2]);
        if (!first || !second || factor === null)
            return null;
        const weight = clampUnit(factor);
        return first.map((channel, index) =>
            clampUnit(channel * (1 - weight) + second[index] * weight));
    }

    return null;
}

function stripCssComments(css) {
    return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function findCssDefine(css, name) {
    const pattern = new RegExp(
        `@define-color\\s+${name}\\s+([^;]+);`, 'gi');
    let color = null;
    for (const match of css.matchAll(pattern)) {
        const parsed = parseCssColor(match[1]);
        if (parsed)
            color = parsed;
    }
    return color;
}

function findHeaderbarBackdropRule(css) {
    const pattern = /headerbar:backdrop\s*\{([^}]*)\}/gi;
    let color = null;
    for (const match of css.matchAll(pattern)) {
        const background =
            match[1].match(/background(?:-color)?\s*:\s*([^;]+);/i);
        if (!background)
            continue;
        const parsed = parseCssColor(background[1]);
        if (parsed)
            color = parsed;
    }
    return color;
}

function findMatchingCssBrace(css, openIndex) {
    let depth = 0;
    let quote = '';
    for (let i = openIndex; i < css.length; i++) {
        const char = css[i];
        if (quote) {
            if (char === '\\')
                i++;
            else if (char === quote)
                quote = '';
            continue;
        }
        if (char === '"' || char === "'") {
            quote = char;
        } else if (char === '{') {
            depth++;
        } else if (char === '}') {
            depth--;
            if (depth === 0)
                return i;
        }
    }
    return -1;
}

// GTK user CSS on this system wraps light and dark color definitions in
// `@media (prefers-color-scheme: ...)` blocks. Resolve them to the active
// color scheme the same way GTK would, so the headerbar colour is not taken
// from the wrong branch.
function filterCssByColorScheme(css, dark) {
    const text = stripCssComments(css);
    let output = '';
    let index = 0;

    while (index < text.length) {
        const mediaIndex = text.indexOf('@media', index);
        if (mediaIndex < 0) {
            output += text.slice(index);
            break;
        }

        const openIndex = text.indexOf('{', mediaIndex);
        if (openIndex < 0) {
            output += text.slice(index);
            break;
        }

        const prelude = text.slice(mediaIndex, openIndex);
        const scheme = prelude.match(
            /@media\s*\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)/i);
        output += text.slice(index, mediaIndex);

        if (!scheme) {
            output += text.slice(mediaIndex, openIndex + 1);
            index = openIndex + 1;
            continue;
        }

        const closeIndex = findMatchingCssBrace(text, openIndex);
        if (closeIndex < 0) {
            output += text.slice(mediaIndex);
            break;
        }

        const matches = (scheme[1].toLowerCase() === 'dark') === dark;
        if (matches)
            output += filterCssByColorScheme(
                text.slice(openIndex + 1, closeIndex), dark);
        index = closeIndex + 1;
    }

    return output;
}

function readTextFile(path) {
    try {
        const file = Gio.File.new_for_path(path);
        const [ok, contents] = file.load_contents(null);
        if (!ok || !contents)
            return null;
        return new TextDecoder('utf-8').decode(contents);
    } catch {
        return null;
    }
}

function findThemeCss(themeName) {
    if (!themeName)
        return null;

    const home = GLib.get_home_dir();
    const candidates = [
        GLib.build_filenamev([home, '.themes', themeName, 'gtk-4.0', 'gtk.css']),
        GLib.build_filenamev([
            home, '.local', 'share', 'themes', themeName, 'gtk-4.0', 'gtk.css',
        ]),
        GLib.build_filenamev([
            '/usr/share/themes', themeName, 'gtk-4.0', 'gtk.css',
        ]),
    ];

    for (const path of candidates) {
        const css = readTextFile(path);
        if (css)
            return stripCssComments(css);
    }
    return null;
}

function readUserGtkCss() {
    const path = GLib.build_filenamev([
        GLib.get_user_config_dir(), 'gtk-4.0', 'gtk.css',
    ]);
    const css = readTextFile(path);
    return css ? stripCssComments(css) : null;
}

function resolveThemeInfo(interfaceSettings) {
    let gtkTheme = '';
    let colorScheme = 'default';

    if (interfaceSettings) {
        try {
            gtkTheme = interfaceSettings.get_string('gtk-theme') || '';
        } catch {
            // Fall through to the WhiteSur defaults.
        }
        try {
            colorScheme = interfaceSettings.get_string('color-scheme') || 'default';
        } catch {
            // Fall through to the default.
        }
    }

    const preferDark = colorScheme === 'prefer-dark';
    const themeNameDark = /(?:^|[-_ ])dark(?:$|[-_ ])/i.test(gtkTheme);

    let targetBg = preferDark || themeNameDark
        ? FALLBACK_HEADERBAR_DARK
        : FALLBACK_HEADERBAR_LIGHT;
    let targetBackdropBg = targetBg;
    let themeBgFound = false;

    const themeCss = findThemeCss(gtkTheme);
    if (themeCss) {
        const bg = findCssDefine(themeCss, 'headerbar_bg_color');
        if (bg) {
            targetBg = bg;
            targetBackdropBg = bg;
            themeBgFound = true;
        }

        const backdrop = findCssDefine(themeCss, 'headerbar_backdrop_color') ||
            findHeaderbarBackdropRule(themeCss);
        if (backdrop)
            targetBackdropBg = backdrop;
    }

    const effectiveDark = preferDark || themeNameDark ||
        (themeBgFound && colorLuminance(targetBg) < 0.5);

    const userCss = readUserGtkCss();
    if (userCss) {
        const userCssForScheme = filterCssByColorScheme(
            userCss, effectiveDark);
        const userBg = findCssDefine(userCssForScheme, 'headerbar_bg_color');
        if (userBg) {
            targetBg = userBg;
            targetBackdropBg = userBg;
        }

        const userBackdrop =
            findCssDefine(userCssForScheme, 'headerbar_backdrop_color') ||
            findHeaderbarBackdropRule(userCssForScheme);
        if (userBackdrop)
            targetBackdropBg = userBackdrop;
    }

    // The headerbar colour decides which OpenCode background variant we
    // remap from. This keeps the recolour consistent with the system theme.
    const targetDark = colorLuminance(targetBg) < 0.5;
    return {
        gtkTheme,
        colorScheme,
        targetDark,
        targetBg,
        targetBackdropBg,
        sourceBg: targetDark ? OPENCODE_DARK_BG : OPENCODE_LIGHT_BG,
    };
}

class OpenCodeTitlebarOverlay {
    constructor(metaWindow, themeInfo, overviewActive) {
        this._metaWindow = metaWindow;
        this._themeInfo = themeInfo;
        this._windowActor = metaWindow.get_compositor_private();
        this._destroyed = false;
        this._closing = false;
        this._overviewActive = overviewActive;
        this._animationHold = false;
        this._animationPollSource = 0;
        this._sizeChangePending = false;
        this._sizeChangePendingUntil = 0;
        this._actorOffsetX = 0;
        this._actorOffsetY = 0;
        this._geometryRetrySource = 0;
        this._geometryRetryAttempts = 0;
        this._connections = [];
        this._effectConnections = [];
        this._effect = null;
        this._effectActor = null;
        this._rootWidth = MASK_WIDTH;
        this._rootHeight = TITLEBAR_HEIGHT;
        this.onDestroyed = null;

        if (!this._windowActor)
            throw new Error('OpenCode window has no compositor actor');

        // Visual layer: only the traffic lights. The titlebar background
        // recolour and the right-side caption mask are done by the shader
        // applied to the window actor, so the visual layer never needs to
        // paint a solid strip over the OpenCode window.
        this._visualRoot = new St.Widget({
            style_class: 'oc-wsl-overlay',
            reactive: false,
            can_focus: false,
            x_expand: false,
            y_expand: false,
        });
        this._connect(this._visualRoot, 'destroy', () => this.destroy());

        this._buttons = [];
        this._icons = [];
        for (const {styleClass} of BUTTONS) {
            const button = new St.Widget({
                style_class: `oc-wsl-button ${styleClass}`,
                reactive: false,
                can_focus: false,
                x_expand: false,
                y_expand: false,
            });
            const icon = new St.Widget({
                style_class: 'oc-wsl-icon',
                reactive: false,
                can_focus: false,
                x_expand: false,
                y_expand: false,
            });
            button.add_child(icon);
            this._visualRoot.add_child(button);
            this._buttons.push(button);
            this._icons.push(icon);
        }

        // Transparent input layer in uiGroup, above the window group, so it
        // intercepts clicks/hover for the hidden native caption cluster and
        // drives the overlay buttons.
        this._inputRoot = new St.Widget({
            style_class: 'oc-wsl-input',
            reactive: false,
            can_focus: false,
            x_expand: false,
            y_expand: false,
        });
        this._connect(this._inputRoot, 'destroy', () => this.destroy());

        this._dragActors = [];
        for (let i = 0; i < 3; i++) {
            const dragActor = new St.Widget({
                reactive: true,
                can_focus: false,
                x_expand: false,
                y_expand: false,
            });
            dragActor.connect('button-press-event',
                (_actor, event) => this._onInputPress(event));
            this._inputRoot.add_child(dragActor);
            this._dragActors.push(dragActor);
        }

        this._inputButtons = BUTTONS.map(({action}, index) => {
            const button = new St.Button({
                style_class: 'oc-wsl-input-button',
                reactive: true,
                can_focus: true,
                track_hover: true,
                x_expand: false,
                y_expand: false,
            });

            button.connect('notify::hover', () => this._syncHover());
            // Crossing events re-derive the visual state even when
            // St.Button.hover is stale after minimize/restore.
            button.connect_after('enter-event', () => {
                this._syncHover();
                return Clutter.EVENT_PROPAGATE;
            });
            button.connect_after('leave-event', () => {
                this._syncHover();
                return Clutter.EVENT_PROPAGATE;
            });
            button.connect('notify::pressed', () => this._syncPressed(index));
            button.connect('clicked', () => this._activate(action));
            this._inputRoot.add_child(button);
            return button;
        });

        // The visual layer lives inside the window's surface container so it
        // inherits the shell's minimize / maximize / restore transforms and
        // magic-lamp deform effects. The input layer stays in uiGroup above
        // all windows and is disabled while the window animation is running.
        this._syncVisualParent();
        Main.uiGroup.add_child(this._inputRoot);

        // Attach the titlebar recolour shader to the window surface actor
        // rather than the top-level window actor. Window-manager effects such
        // as magic-lamp minimize animations deform the top-level actor; keeping
        // our effect on the surface child ensures the native captions are
        // already masked before that deformation runs, so they never reappear
        // while minimizing or restoring.
        this._attachEffect();

        this._connect(this._metaWindow, 'position-changed',
            () => this._syncGeometry());
        this._connect(this._metaWindow, 'size-changed', () => {
            this._syncGeometry();
            this.syncVisibility();
        });
        this._connect(this._metaWindow, 'workspace-changed',
            () => this.syncVisibility());
        this._connect(this._metaWindow, 'notify::minimized', () => {
            this._beginAnimationHold();
            this.syncVisibility();
        });
        this._connect(this._metaWindow, 'notify::mapped', () => {
            this.syncVisibility();
        });
        this._connect(this._metaWindow, 'notify::appears-focused', () => {
            this._syncButtonState();
            this.syncVisibility();
        });
        this._connect(this._metaWindow, 'notify::maximized-horizontally',
            () => this._onMaximizeStateChanged());
        this._connect(this._metaWindow, 'notify::maximized-vertically',
            () => this._onMaximizeStateChanged());
        this._connect(this._metaWindow, 'notify::fullscreen', () => {
            this._updateEffect();
            this.syncVisibility();
        });
        this._connect(this._metaWindow, 'unmanaged', () => {
            this._closing = true;
            this._clearInputState();
            this._visualRoot.visible = false;
            this._inputRoot.visible = false;
        });

        this._connect(this._windowActor, 'notify::visible',
            () => this.syncVisibility());
        this._connect(this._windowActor, 'notify::size',
            () => this._syncGeometry());
        this._connect(this._windowActor, 'notify::position',
            () => this._syncGeometry());
        this._connect(this._windowActor, 'notify::first-child',
            () => this._onFirstChildChanged());
        this._connect(this._windowActor, 'destroy', () => this.destroy());

        this._connect(global.window_manager, 'minimize',
            (_wm, actor) => this._onMinimize(actor));
        this._connect(global.window_manager, 'unminimize',
            (_wm, actor) => this._onUnminimize(actor));
        this._connect(global.window_manager, 'size-change',
            (_wm, actor, whichChange) =>
                this._onSizeChange(actor, whichChange));
        this._connect(global.window_manager, 'size-changed',
            (_wm, actor) => this._onSizeChanged(actor));

        this._connect(global.display, 'grab-op-begin',
            (_display, window) => this._onGrabOp(window, true));
        this._connect(global.display, 'grab-op-end',
            (_display, window) => this._onGrabOp(window, false));

        this._syncButtonState();
        this._syncGeometry();
        this.syncVisibility();
        this.raise();
    }

    _connect(object, signal, callback) {
        const id = object.connect(signal, callback);
        this._connections.push([object, id]);
        return id;
    }

    _getSurfaceActorInfo() {
        try {
            const children = this._windowActor.get_children?.() ?? [];
            const surfaceChild = children.find(child =>
                child !== this._visualRoot &&
                /Surface/.test(child.constructor?.name ?? '')) ??
                children.find(child => child !== this._visualRoot);
            if (!surfaceChild)
                return {
                    parent: this._windowActor,
                    effectActor: this._windowActor,
                };

            // Wayland wraps the real surface in a container actor. Put the
            // overlay inside that container (so window-actor effects such as
            // magic-lamp deform it together with the surface) and attach the
            // titlebar shader to the inner surface actor (so it does not
            // recolour or mask the overlay itself).
            const innerChildren = surfaceChild.get_children?.() ?? [];
            const innerSurface = innerChildren.find(child =>
                child !== this._visualRoot &&
                /SurfaceActor/.test(child.constructor?.name ?? ''));
            if (innerSurface)
                return {parent: surfaceChild, effectActor: innerSurface};

            return {
                parent: this._windowActor,
                effectActor: surfaceChild,
            };
        } catch {
            // Fall back to the window actor if the actor tree is still
            // being constructed.
        }
        return {
            parent: this._windowActor,
            effectActor: this._windowActor,
        };
    }

    _syncVisualParent(info = this._getSurfaceActorInfo()) {
        if (this._destroyed || !this._visualRoot || !info?.parent)
            return;

        const parent = info.parent;
        const current = this._visualRoot.get_parent();
        if (current !== parent) {
            if (current) {
                try {
                    current.remove_child(this._visualRoot);
                } catch {
                    // The previous parent may already be disposed.
                }
            }
            try {
                parent.add_child(this._visualRoot);
            } catch {
                return;
            }
        }
        try {
            parent.set_child_above_sibling(this._visualRoot, null);
        } catch {
            // The actor may already be unmanaging.
        }
    }

    _getEffectActor() {
        return this._getSurfaceActorInfo().effectActor;
    }

    _attachEffect() {
        if (this._destroyed)
            return;

        this._syncVisualParent();
        const actor = this._getEffectActor();
        if (!actor || actor === this._effectActor)
            return;

        if (this._effect)
            this._detachEffect();

        try {
            const effect = new OpenCodeTitlebarEffect();
            actor.add_effect_with_name(EFFECT_NAME, effect);
            this._effect = effect;
            this._effectActor = actor;
            this._connectEffectActor(actor);
        } catch (error) {
            console.error(`${LOG_PREFIX} 无法创建标题栏着色器: ${error}`);
            this._effect = null;
            this._effectActor = null;
        }
    }

    _connectEffectActor(actor) {
        this._disconnectEffectActor();

        for (const signal of ['notify::size', 'notify::allocation', 'notify::mapped']) {
            try {
                const id = actor.connect(signal, () => this._onEffectActorChanged());
                this._effectConnections.push([actor, id]);
            } catch {
                // Some Clutter actor properties/signals depend on the actor backend.
            }
        }
    }

    _disconnectEffectActor() {
        for (const [object, id] of this._effectConnections) {
            try {
                object.disconnect(id);
            } catch {
                // The actor may already be disposed.
            }
        }
        this._effectConnections = [];
    }

    _onEffectActorChanged() {
        if (this._destroyed)
            return;
        this._syncGeometry();
    }

    _detachEffect() {
        this._disconnectEffectActor();

        const effect = this._effect;
        const actor = this._effectActor;
        this._effect = null;
        this._effectActor = null;
        if (!effect || !actor)
            return;

        try {
            actor.remove_effect(effect);
        } catch {
            try {
                actor.remove_effect_by_name(EFFECT_NAME);
            } catch {
                // The actor may already be disposed.
            }
        }
    }

    _onFirstChildChanged() {
        if (this._destroyed)
            return;
        this._attachEffect();
        this._syncGeometry();
    }

    _ensureGeometryRetry() {
        if (this._geometryRetrySource || this._destroyed)
            return;

        this._geometryRetryAttempts = 0;
        this._geometryRetrySource = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, 50, () => {
                if (this._destroyed) {
                    this._geometryRetrySource = 0;
                    return GLib.SOURCE_REMOVE;
                }

                this._geometryRetryAttempts++;
                this._attachEffect();
                this._syncGeometry();

                if (!this._needsGeometryRefresh() ||
                    this._geometryRetryAttempts >= 200) {
                    this._geometryRetrySource = 0;
                    return GLib.SOURCE_REMOVE;
                }
                return GLib.SOURCE_CONTINUE;
            });
    }

    _needsGeometryRefresh() {
        if (this._destroyed || !this._effect || !this._effectActor)
            return false;

        try {
            const rect = this._metaWindow.get_frame_rect();
            const geometry = computeEffectTextureGeometry(this._effectActor);
            return rect.width <= 0 || rect.height <= 0 ||
                !Number.isFinite(rect.width) || !Number.isFinite(rect.height) ||
                !geometry.hasGeometry ||
                this._getEffectActor() !== this._effectActor;
        } catch {
            return false;
        }
    }

    _updateEffect() {
        if (this._destroyed)
            return;

        this._attachEffect();

        if (!this._effect || !this._effectActor) {
            this._ensureGeometryRetry();
            return;
        }

        const rect = this._metaWindow.get_frame_rect();
        const buffer = this._metaWindow.get_buffer_rect();
        const textureGeometry = computeEffectTextureGeometry(this._effectActor);
        const invalidGeometry = rect.width <= 0 || rect.height <= 0 ||
            !Number.isFinite(rect.width) || !Number.isFinite(rect.height) ||
            !textureGeometry.hasGeometry;
        const frameLeft = rect.x - buffer.x;
        const frameTop = rect.y - buffer.y;
        const frameRight = frameLeft + rect.width;
        const frameBottom = frameTop + rect.height;
        const contentRect = [frameLeft, frameTop, frameRight, frameBottom];
        const maskStart = Math.max(frameLeft, frameRight - MASK_WIDTH);

        let fullscreen = false;
        try {
            fullscreen = this._metaWindow.is_fullscreen();
        } catch {
            // Treat as non-fullscreen if the query fails.
        }

        const focused = this._metaWindow.appears_focused;
        const targetBg = focused
            ? this._themeInfo.targetBg
            : this._themeInfo.targetBackdropBg;

        this._effect.setState({
            textureOrigin: textureGeometry.origin,
            textureSize: textureGeometry.size,
            contentRect,
            titlebarTop: frameTop,
            titlebarHeight: TITLEBAR_HEIGHT,
            maskStart,
            enabled: !fullscreen && !invalidGeometry,
            sourceBg: this._themeInfo.sourceBg,
            targetBg,
        });

        if (invalidGeometry)
            this._ensureGeometryRetry();
    }

    _onGrabOp(window, begin) {
        if (this._destroyed || window !== this._metaWindow)
            return;

        this._clearInputState();
        if (!begin) {
            this._syncGeometry();
            this._syncHover();
        }
    }

    _onMinimize(actor) {
        if (this._destroyed || !actor ||
            actor.metaWindow !== this._metaWindow)
            return;

        this._beginAnimationHold();
    }

    _onUnminimize(actor) {
        if (this._destroyed || !actor ||
            actor.metaWindow !== this._metaWindow)
            return;

        this._beginAnimationHold();
    }

    _onMaximizeStateChanged() {
        if (this._destroyed)
            return;

        this._syncButtonState();
        this._beginAnimationHold();
    }

    _onSizeChange(actor, whichChange) {
        if (this._destroyed || !actor ||
            actor.metaWindow !== this._metaWindow)
            return;

        if (whichChange !== Meta.SizeChange.MAXIMIZE &&
            whichChange !== Meta.SizeChange.UNMAXIMIZE &&
            whichChange !== Meta.SizeChange.FULLSCREEN &&
            whichChange !== Meta.SizeChange.UNFULLSCREEN)
            return;

        this._sizeChangePending = true;
        this._sizeChangePendingUntil = GLib.get_monotonic_time() + 1000000;
        this._beginAnimationHold();
    }

    _onSizeChanged(actor) {
        if (this._destroyed || !actor ||
            actor.metaWindow !== this._metaWindow)
            return;

        if (!this._sizeChangePending)
            return;

        this._sizeChangePending = false;
        if (this._animationHold)
            this._ensureAnimationPoll();
    }

    _beginAnimationHold() {
        if (this._destroyed)
            return;

        this._animationHold = true;
        this._clearInputState();
        if (this._inputRoot)
            this._inputRoot.visible = false;
        this.syncVisibility();
        this._ensureAnimationPoll();
    }

    _ensureAnimationPoll() {
        if (this._animationPollSource || this._destroyed)
            return;

        this._animationPollSource = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, 30, () => {
                if (this._destroyed) {
                    this._animationPollSource = 0;
                    return GLib.SOURCE_REMOVE;
                }

                if (this._windowAnimationActive())
                    return GLib.SOURCE_CONTINUE;

                this._animationPollSource = 0;
                this._animationHold = false;
                this.syncVisibility();
                return GLib.SOURCE_REMOVE;
            });
    }

    _windowAnimationActive() {
        if (this._sizeChangePending) {
            if (GLib.get_monotonic_time() < this._sizeChangePendingUntil)
                return true;
            this._sizeChangePending = false;
        }

        const actor = this._windowActor;
        if (!actor)
            return false;

        try {
            if (actor.opacity < 255)
                return true;
            if (Math.abs(actor.scale_x - 1) > 0.001 ||
                Math.abs(actor.scale_y - 1) > 0.001)
                return true;
            if (Math.abs((actor.translation_x ?? 0)) > 0.001 ||
                Math.abs((actor.translation_y ?? 0)) > 0.001)
                return true;

            for (const property of [
                'x', 'y', 'scale-x', 'scale-y', 'translation-x',
                'translation-y', 'opacity',
            ]) {
                if (actor.get_transition(property))
                    return true;
            }

            const effects = actor.get_effects?.() ?? [];
            for (const effect of effects) {
                const name = effect?.constructor?.name ?? '';
                if (/Minimize|Unminimize/i.test(name))
                    return true;
                if (typeof Clutter.DeformEffect === 'function' &&
                    effect instanceof Clutter.DeformEffect)
                    return true;
            }
        } catch {
            // Ignore transient actor state errors and let visibility settle.
        }

        return false;
    }

    _onInputPress(event) {
        if (this._destroyed || event.get_button() !== 1)
            return Clutter.EVENT_PROPAGATE;

        const source = event.get_source();
        if (source && this._inputButtons.some(button =>
            source === button || button.contains(source)))
            return Clutter.EVENT_PROPAGATE;

        if (this._metaWindow.allows_move &&
            !this._metaWindow.allows_move())
            return Clutter.EVENT_PROPAGATE;

        const sprite = this._findPointerSprite(event.get_source_device());
        if (!sprite)
            return Clutter.EVENT_PROPAGATE;

        try {
            const started = this._metaWindow.begin_grab_op(
                Meta.GrabOp.MOVING_UNCONSTRAINED,
                sprite,
                event.get_time(),
                null);
            return started ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        } catch (error) {
            console.error(`${LOG_PREFIX} 无法开始窗口拖动: ${error}`);
            return Clutter.EVENT_PROPAGATE;
        }
    }

    _findPointerSprite(device) {
        let firstPointer = null;
        let matched = null;

        try {
            global.stage.foreach_sprite((_stage, candidate) => {
                if (candidate.get_role() !== Clutter.SpriteRole.POINTER)
                    return true;

                if (!firstPointer)
                    firstPointer = candidate;

                if (device) {
                    let spriteDevice = null;
                    try {
                        spriteDevice = candidate.get_property('sprite-device');
                    } catch {
                        // The property may not be exposed.
                    }
                    if (spriteDevice === device) {
                        matched = candidate;
                        return false;
                    }
                }

                return true;
            });
        } catch (error) {
            console.error(`${LOG_PREFIX} 无法获取指针 sprite: ${error}`);
        }

        return matched || firstPointer;
    }

    _setClass(name, enabled) {
        if (this._destroyed)
            return;

        if (enabled)
            this._visualRoot.add_style_class_name(name);
        else
            this._visualRoot.remove_style_class_name(name);
    }

    _syncButtonState() {
        if (this._destroyed)
            return;

        const focused = this._metaWindow.appears_focused;
        const maximized = this._metaWindow.maximizedHorizontally &&
            this._metaWindow.maximizedVertically;

        this._setClass('oc-wsl-inactive', !focused);
        this._setClass('oc-wsl-maximized', maximized);
        this._setClass('oc-wsl-dark', this._themeInfo.targetDark);
        this._updateEffect();
    }

    updateTheme(themeInfo) {
        if (this._destroyed)
            return;
        this._themeInfo = themeInfo;
        this._syncButtonState();
    }

    _orderedButtonIndices() {
        return BUTTON_ORDER
            .map(action => BUTTONS.findIndex(button => button.action === action))
            .filter(index => index >= 0);
    }

    _activate(action) {
        if (this._destroyed)
            return;

        const window = this._metaWindow;

        if (action === 'minimize') {
            window.minimize();
        } else if (action === 'maximize') {
            if (window.maximizedHorizontally && window.maximizedVertically)
                window.unmaximize();
            else
                window.maximize();
        } else if (action === 'close') {
            window.delete(global.get_current_time());
        }
    }

    _pointerOverInput(index) {
        if (this._destroyed)
            return false;

        const button = this._inputButtons[index];
        if (!this._inputRoot.visible || !button.visible || !button.reactive)
            return false;

        // Input actors live directly in Main.uiGroup at the frame rect's stage
        // coordinates. Compare the pointer with the geometry we just assigned
        // instead of cached transformed positions, which can still reflect the
        // pre-maximize/pre-restore layout right after the animation ends.
        const x = this._inputRoot.x + button.x;
        const y = this._inputRoot.y + button.y;
        const width = button.width;
        const height = button.height;

        if (width <= 0 || height <= 0)
            return false;

        const [pointerX, pointerY] = global.get_pointer();
        return pointerX >= x && pointerX < x + width &&
            pointerY >= y && pointerY < y + height;
    }

    _syncHover() {
        if (this._destroyed)
            return;

        const hovered = this._inputButtons.findIndex((_button, index) =>
            this._pointerOverInput(index));

        this._buttons.forEach((button, index) => {
            if (index === hovered)
                button.add_style_pseudo_class('hover');
            else
                button.remove_style_pseudo_class('hover');
        });
    }

    _syncPressed(index) {
        if (this._destroyed)
            return;

        if (this._inputButtons[index].pressed)
            this._buttons[index].add_style_pseudo_class('active');
        else
            this._buttons[index].remove_style_pseudo_class('active');
    }

    _clearInputState() {
        if (this._destroyed)
            return;

        for (const button of this._buttons) {
            button.remove_style_pseudo_class('hover');
            button.remove_style_pseudo_class('active');
        }
        for (const button of this._inputButtons) {
            button.remove_style_pseudo_class('hover');
            button.remove_style_pseudo_class('active');
        }
    }

    _syncGeometry() {
        if (this._destroyed)
            return;

        this._attachEffect();

        const rect = this._metaWindow.get_frame_rect();
        const width = Math.min(MASK_WIDTH, Math.max(1, Math.round(rect.width)));
        const height = Math.min(TITLEBAR_HEIGHT,
            Math.max(1, Math.round(rect.height)));
        const x = Math.round(rect.x + rect.width - width);
        const y = Math.round(rect.y);

        // The Wayland surface container's local origin is the frame's
        // top-left corner, and its size matches the frame rect. Position the
        // visual layer directly from the frame width/height so first-open
        // placement does not depend on transient actor stage transforms.
        // Only the window-actor fallback needs the actor/frame offset.
        const parent = this._visualRoot.get_parent();
        if (parent && parent !== this._windowActor) {
            this._actorOffsetX = 0;
            this._actorOffsetY = 0;
        } else if (!this._animationHold && rect.width > 0 && rect.height > 0) {
            const actorX = Number(this._windowActor.x);
            const actorY = Number(this._windowActor.y);
            if (Number.isFinite(actorX) && Number.isFinite(actorY)) {
                this._actorOffsetX = actorX - rect.x;
                this._actorOffsetY = actorY - rect.y;
            }
        }

        const visualX = Math.round(
            rect.width - width - this._actorOffsetX);
        const visualY = Math.round(-this._actorOffsetY);

        this._rootWidth = width;
        this._rootHeight = height;
        this._visualRoot.set_position(visualX, visualY);
        this._visualRoot.set_size(width, height);
        this._inputRoot.set_position(x, y);
        this._inputRoot.set_size(width, height);

        const buttonY = Math.round((height - BUTTON_SIZE) / 2);
        const iconY = Math.round((BUTTON_SIZE - DOT_SIZE) / 2);
        const iconX = BUTTON_SIZE - DOT_SIZE;
        const groupStart = Math.max(0, width - RIGHT_MARGIN - GROUP_WIDTH);

        const ordered = this._orderedButtonIndices();
        ordered.forEach((index, slot) => {
            const cellX = groupStart + slot * BUTTON_SIZE;
            const button = this._buttons[index];
            button.set_position(cellX, buttonY);
            button.set_size(BUTTON_SIZE, BUTTON_SIZE);

            const icon = this._icons[index];
            icon.set_position(iconX, iconY);
            icon.set_size(DOT_SIZE, DOT_SIZE);

            const input = this._inputButtons[index];
            const isClose = BUTTONS[index].action === 'close';
            const inputWidth = isClose
                ? Math.min(width - cellX, BUTTON_SIZE + RIGHT_MARGIN)
                : Math.min(width - cellX, BUTTON_SIZE);
            input.set_position(cellX, buttonY);
            input.set_size(Math.max(1, inputWidth), BUTTON_SIZE);
        });

        // Cover the full masked strip with reactive drag surfaces. The
        // buttons sit above their own cells in the middle; the blank left
        // area and the top/bottom margins remain draggable.
        const buttonStart = groupStart;
        const rightWidth = Math.max(0, width - buttonStart);
        const [leftDrag, topDrag, bottomDrag] = this._dragActors;

        leftDrag.set_position(0, 0);
        leftDrag.set_size(Math.max(1, buttonStart), height);
        leftDrag.visible = buttonStart > 0 && height > 0;

        topDrag.set_position(buttonStart, 0);
        topDrag.set_size(Math.max(1, rightWidth), Math.max(1, buttonY));
        topDrag.visible = rightWidth > 0 && buttonY > 0;

        const bottomY = buttonY + BUTTON_SIZE;
        const bottomHeight = height - bottomY;
        bottomDrag.set_position(buttonStart, bottomY);
        bottomDrag.set_size(Math.max(1, rightWidth), Math.max(1, bottomHeight));
        bottomDrag.visible = rightWidth > 0 && bottomHeight > 0;

        this._updateEffect();
        this._syncInputInteractivity();
        this._syncHover();
    }

    _getHigherWindows() {
        const windows = global.display.sort_windows_by_stacking(
            global.get_window_actors()
                .map(actor => actor.metaWindow)
                .filter(window => window !== null));
        const index = windows.indexOf(this._metaWindow);
        if (index < 0)
            return [];

        const activeWorkspace = global.workspace_manager.get_active_workspace();

        return windows.slice(index + 1).filter(window => {
            if (window === this._metaWindow ||
                window.minimized ||
                !window.showing_on_its_workspace() ||
                !window.located_on_workspace(activeWorkspace))
                return false;

            const type = window.get_window_type();
            return type !== Meta.WindowType.DESKTOP &&
                type !== Meta.WindowType.DOCK &&
                type !== Meta.WindowType.TOOLTIP;
        });
    }

    _rectIsOccluded(rect, windows) {
        return windows.some(window => {
            const other = window.get_frame_rect();
            return other.x < rect.x + rect.width &&
                other.x + other.width > rect.x &&
                other.y < rect.y + rect.height &&
                other.y + other.height > rect.y;
        });
    }

    _syncInputInteractivity() {
        if (this._destroyed || !this._inputRoot)
            return;

        let windows;
        try {
            windows = this._getHigherWindows();
        } catch {
            windows = [];
        }

        const inputVisible = this._inputRoot.visible;
        const inputRootX = this._inputRoot.x;
        const inputRootY = this._inputRoot.y;
        const targets = [...this._dragActors, ...this._inputButtons];

        for (const actor of targets) {
            let reactive = false;
            if (inputVisible && actor.visible) {
                const rect = {
                    x: inputRootX + actor.x,
                    y: inputRootY + actor.y,
                    width: actor.width,
                    height: actor.height,
                };
                reactive = !this._rectIsOccluded(rect, windows);
            }

            actor.reactive = reactive;
            if (!reactive) {
                actor.remove_style_pseudo_class('hover');
                actor.remove_style_pseudo_class('active');
            }
        }

        this._inputButtons.forEach((input, index) => {
            if (!input.reactive) {
                this._buttons[index].remove_style_pseudo_class('hover');
                this._buttons[index].remove_style_pseudo_class('active');
            }
        });
    }

    syncVisibility() {
        if (this._destroyed || !this._visualRoot || !this._inputRoot)
            return;

        const onActiveWorkspace = this._metaWindow.is_on_all_workspaces() ||
            this._metaWindow.located_on_workspace(
                global.workspace_manager.get_active_workspace());

        let mapped = true;
        try {
            if (this._metaWindow.mapped === false)
                mapped = false;
        } catch {
            // Older Meta versions may not expose mapped.
        }

        let fullscreen = false;
        try {
            fullscreen = this._metaWindow.is_fullscreen();
        } catch {
            // Treat as non-fullscreen.
        }

        const animating = this._animationHold;
        const visualVisible = onActiveWorkspace &&
            (mapped || animating) &&
            !this._closing &&
            !fullscreen &&
            !this._overviewActive &&
            this._windowActor.visible &&
            (!this._metaWindow.minimized || animating);
        const inputVisible = visualVisible && !animating &&
            !this._metaWindow.minimized;

        this._visualRoot.visible = visualVisible;
        this._inputRoot.visible = inputVisible;

        if (!visualVisible) {
            this._clearInputState();
        } else {
            this.raise();
            if (inputVisible) {
                this._syncInputInteractivity();
                this._syncHover();
            } else {
                this._clearInputState();
            }
        }

        this._updateEffect();
    }

    setOverviewActive(active) {
        if (this._overviewActive === active)
            return;
        this._overviewActive = active;
        this.syncVisibility();
    }

    raise() {
        if (this._destroyed || !this._visualRoot)
            return;

        const parent = this._visualRoot.get_parent();
        if (!parent)
            return;

        try {
            if (parent === global.windowGroup) {
                parent.set_child_above_sibling(
                    this._visualRoot, this._windowActor);
            } else {
                parent.set_child_above_sibling(this._visualRoot, null);
            }
        } catch {
            // The window actor may already be unmanaging.
        }
    }

    destroy() {
        if (this._destroyed)
            return;

        this._destroyed = true;

        if (this._animationPollSource) {
            GLib.source_remove(this._animationPollSource);
            this._animationPollSource = 0;
        }

        if (this._geometryRetrySource) {
            GLib.source_remove(this._geometryRetrySource);
            this._geometryRetrySource = 0;
        }

        for (const [object, id] of this._connections) {
            try {
                object.disconnect(id);
            } catch {
                // The object may already be destroyed.
            }
        }
        this._connections = [];

        this._detachEffect();

        for (const actor of [this._visualRoot, this._inputRoot]) {
            try {
                actor.destroy();
            } catch {
                // The actor may already be destroyed by the shell.
            }
        }
        this._buttons = [];
        this._icons = [];
        this._inputButtons = [];
        this._dragActors = [];

        if (this.onDestroyed)
            this.onDestroyed();
    }
}

export class OpenCodeTitlebarController {
    enable(settings) {
        this._settings = settings;
        this._overlays = new Map();
        this._connections = [];
        this._settingsConnections = [];
        this._restackSource = 0;
        this._scanSource = 0;
        this._overviewActive = Main.overview.visible;

        try {
            this._interfaceSettings =
                new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        } catch {
            this._interfaceSettings = null;
        }

        this._stSettings = St.Settings.get();
        this._themeInfo = resolveThemeInfo(this._interfaceSettings);

        if (this._interfaceSettings) {
            this._connect(this._interfaceSettings, 'changed::gtk-theme',
                () => this._reloadTheme());
            this._connect(this._interfaceSettings, 'changed::color-scheme',
                () => this._reloadTheme());
        }
        if (this._stSettings) {
            this._connect(this._stSettings, 'notify::color-scheme',
                () => this._reloadTheme());
        }

        this._connect(global.display, 'window-created',
            (_display, window) => {
                this._trackWindow(window);
                // Wayland application ids and compositor actors may still be
                // in flight when window-created fires; rescan shortly after.
                this._queueTrackScan(250);
            });
        this._connect(global.display, 'restacked', () => {
            this._trackExistingWindows();
            this._queueRestack();
            this._updateAllVisibility();
        });
        this._connect(global.display, 'notify::focus-window', () => {
            this._trackExistingWindows();
            this._updateAllVisibility();
        });
        this._connect(global.window_manager, 'size-changed',
            () => this._updateAllVisibility());
        this._connect(global.window_manager, 'map',
            (_manager, actor) => this._trackWindow(actor.metaWindow));
        this._connect(global.workspace_manager, 'active-workspace-changed',
            () => this._updateAllVisibility());

        this._connect(Main.overview, 'showing', () => {
            this._overviewActive = true;
            this._updateOverviewState();
        });
        this._connect(Main.overview, 'hidden', () => {
            this._overviewActive = false;
            this._updateOverviewState();
        });

        this._settingsConnections.push(
            this._settings.connect('changed::opencode-enabled',
                () => this._rebuildOverlays()),
            this._settings.connect('changed::opencode-window-classes',
                () => this._rebuildOverlays())
        );

        this._trackExistingWindows();
        this._queueTrackScan(500);
        this._updateOverviewState();
    }

    disable() {
        if (this._restackSource) {
            GLib.source_remove(this._restackSource);
            this._restackSource = 0;
        }
        if (this._scanSource) {
            GLib.source_remove(this._scanSource);
            this._scanSource = 0;
        }

        for (const overlay of [...this._overlays.values()])
            overlay.destroy();
        this._overlays.clear();

        for (const [object, id] of this._connections) {
            try {
                object.disconnect(id);
            } catch {
                // The object may already be gone.
            }
        }
        this._connections = [];

        for (const id of this._settingsConnections) {
            try {
                this._settings.disconnect(id);
            } catch {
                // The settings object may already be gone.
            }
        }
        this._settingsConnections = [];

        this._settings = null;
        this._interfaceSettings = null;
        this._stSettings = null;
        this._themeInfo = null;
        this._overviewActive = false;
    }

    _connect(object, signal, callback) {
        const id = object.connect(signal, callback);
        this._connections.push([object, id]);
        return id;
    }

    _reloadTheme() {
        const next = resolveThemeInfo(this._interfaceSettings);
        this._themeInfo = next;
        for (const overlay of this._overlays.values())
            overlay.updateTheme(next);
    }

    _queueTrackScan(delayMs) {
        if (this._scanSource)
            return;

        this._scanSource = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, delayMs, () => {
                this._scanSource = 0;
                this._trackExistingWindows();
                this._updateAllVisibility();
                return GLib.SOURCE_REMOVE;
            });
    }

    _trackExistingWindows() {
        for (const actor of global.get_window_actors()) {
            if (actor.metaWindow)
                this._trackWindow(actor.metaWindow);
        }
    }

    _trackWindow(metaWindow) {
        if (!metaWindow || this._overlays.has(metaWindow))
            return;

        if (!this._isTargetWindow(metaWindow))
            return;

        try {
            const overlay = new OpenCodeTitlebarOverlay(
                metaWindow, this._themeInfo, this._overviewActive);
            overlay.onDestroyed = () => {
                if (this._overlays.get(metaWindow) === overlay)
                    this._overlays.delete(metaWindow);
            };
            this._overlays.set(metaWindow, overlay);
            let rect = '';
            try {
                const r = metaWindow.get_frame_rect();
                rect = ` frame=${r.x},${r.y} ${r.width}x${r.height}`;
            } catch {
                // Geometry is only used for the diagnostic log.
            }
            console.log(`${LOG_PREFIX} attached to ${metaWindow.get_wm_class?.() ?? 'unknown'}${rect}`);
            this._queueRestack();
        } catch (error) {
            console.error(`${LOG_PREFIX} 无法创建覆盖层: ${error}`);
        }
    }

    _isTargetWindow(metaWindow) {
        if (!this._settings?.get_boolean('opencode-enabled'))
            return false;

        try {
            const type = metaWindow.get_window_type();
            if (type !== Meta.WindowType.NORMAL &&
                type !== Meta.WindowType.DIALOG &&
                type !== Meta.WindowType.MODAL_DIALOG)
                return false;
        } catch {
            // Some window types may not be available on older Meta versions.
        }

        const configured = (this._settings?.get_string('opencode-window-classes') ?? '')
            .split(',')
            .map(value => value.trim().toLowerCase())
            .filter(value => value.length > 0);

        const names = [];
        const getters = [
            'get_wm_class',
            'get_wm_class_instance',
            'get_gtk_application_id',
            'get_sandboxed_app_id',
        ];

        for (const getter of getters) {
            try {
                const name = metaWindow[getter]?.();
                if (name)
                    names.push(String(name).toLowerCase());
            } catch {
                // Some getters are not available on every window.
            }
        }

        if (configured.length === 0) {
            return names.some(name =>
                name.includes('opencode') || name.includes('ai.opencode'));
        }

        return configured.some(expected =>
            names.some(name => name === expected));
    }

    _queueRestack() {
        if (this._restackSource)
            return;

        this._restackSource = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._restackSource = 0;
            this._restackAll();
            return GLib.SOURCE_REMOVE;
        });
    }

    _restackAll() {
        const windows = [...this._overlays.keys()];
        if (windows.length === 0)
            return;

        try {
            const sorted = global.display.sort_windows_by_stacking(windows);
            for (const window of sorted) {
                const overlay = this._overlays.get(window);
                if (overlay) {
                    overlay.raise();
                    overlay.syncVisibility();
                }
            }
        } catch {
            for (const overlay of this._overlays.values()) {
                overlay.raise();
                overlay.syncVisibility();
            }
        }
    }

    _updateAllVisibility() {
        for (const overlay of this._overlays.values())
            overlay.syncVisibility();
    }

    _updateOverviewState() {
        for (const overlay of this._overlays.values())
            overlay.setOverviewActive(this._overviewActive);
        this._queueRestack();
    }

    _rebuildOverlays() {
        for (const overlay of [...this._overlays.values()])
            overlay.destroy();
        this._overlays.clear();
        this._trackExistingWindows();
    }
}
