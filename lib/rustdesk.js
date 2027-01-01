import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import St from 'gi://St';

const LOG_PREFIX = '[whitesur-titlebar]';

// RustDesk (Flutter + GTK 3, usually native Wayland) draws its own frameless
// titlebar. The window has a 1px border around a 27px titlebar followed by a
// 1px divider; when maximized the flat titlebar is one row shorter (26px).
// The rightmost three 27x27 cells are minimize, maximize and close, with an
// optional Settings gear immediately to their left. Only the three
// window-control cells are masked. The window contents have a 12px rounded
// top-right corner and the 1px border stays visible.
const TITLEBAR_TOP = 1;
const TITLEBAR_HEIGHT = 27;
const TITLEBAR_HEIGHT_MAXIMIZED = TITLEBAR_HEIGHT - 1;
// Three 27px native window controls cover the rightmost 81px of RustDesk's
// titlebar. Keep the 1px outer border on the right edge untouched.
const NATIVE_CELL_WIDTH = 27;
const MASK_WIDTH = 81;
const MASK_RIGHT_INSET = 1;
// The titlebar background has a 12px outer radius; because the mask is
// inset by the 1px border on the top and right, its corner radius is 11px.
const WINDOW_CORNER_RADIUS = 12;
const MASK_CORNER_RADIUS = WINDOW_CORNER_RADIUS -
    Math.max(TITLEBAR_TOP, MASK_RIGHT_INSET);

// WhiteSur traffic lights, matching the QQ / OpenCode / Eudic / Feishu
// overlays: 16px dots in 24px hit cells (8px gaps). The dots are vertically
// centered; keep the same inset on the right edge.
const DOT_SIZE = 16;
const BUTTON_SIZE = 24;
const ICON_INSET = BUTTON_SIZE - DOT_SIZE;

const BUTTONS = [
    {styleClass: 'rd-wsl-close', action: 'close'},
    {styleClass: 'rd-wsl-min', action: 'minimize'},
    {styleClass: 'rd-wsl-max', action: 'maximize'},
];

// Right-side layout follows GNOME / WhiteSur: minimize, maximize, close.
const BUTTON_ORDER = ['minimize', 'maximize', 'close'];

// During a horizontal resize the compositor updates the surface a frame
// before our overlay, so temporarily extend the cover leftwards to avoid
// exposing the native controls.
const RESIZE_EXTRA_LEFT = 240;

const GRAB_OP_UNCONSTRAINED =
    Meta.GrabOp.MOVING_UNCONSTRAINED & ~Meta.GrabOp.MOVING;

const SAMPLE_DELAY_MS = 50;
const SAMPLE_MIN_INTERVAL_MS = 200;
const SAMPLE_RETRY_MS = 200;
// Sample a plain patch of the titlebar between the 1px border and the logo.
const SAMPLE_WIDTH = 2;
const SAMPLE_HEIGHT = 4;
const SAMPLE_LEFT = 2;
const SAMPLE_TOP = 16;
const ANIMATION_HOLD_MS = 500;
const SIZE_CHANGE_HOLD_US = 1_000_000;

// RustDesk's Flutter windows can reserve a transparent client-side shadow
// margin inside the frame rect (the remote session windows do; the main
// window does not). Detect where the window starts painting by scanning the
// alpha channel of a small strip away from the rounded top-left corner and
// from the top-right area used by the mask. Only fully transparent pixels
// count as margin: the main window's outer 1px border is translucent
// (alpha around 50) and must still be treated as visible content, while the
// remote windows' 5px margin is completely transparent.
const INSET_DETECT_DELAY_MS = 80;
const INSET_RETRY_MS = 200;
const INSET_MAX_RETRIES = 20;
const INSET_SETTLE_US = 300_000;
const INSET_SCAN_SIZE = 64;
// The top strip must also reach past the titlebar so its height can be
// measured, even on remote windows with a large transparent margin.
const INSET_SCAN_TOP_HEIGHT = 96;
const INSET_SCAN_TOP_OFFSET = 24;
const INSET_SCAN_RIGHT_WIDTH = 48;
const INSET_SCAN_RIGHT_HEIGHT = 64;
// Start the right-edge scan below the top-right mask (which ends at most
// INSET_MAX + TITLEBAR_TOP + TITLEBAR_HEIGHT px below the frame top) so the
// overlay itself is never mistaken for window content.
const INSET_SCAN_RIGHT_Y_OFFSET = 72;
const INSET_TRANSPARENT_ALPHA = 16;
const INSET_MAX = 40;
const MAX_MASK_ROOT_WIDTH = MASK_WIDTH + MASK_RIGHT_INSET;
const INSET_CACHE_LIMIT = 16;

// Measure the flat titlebar height by finding the first row below the
// titlebar whose colour is uniform across the scan columns and differs from
// the sampled titlebar background. That row is the 1px divider (or the first
// content row when there is no divider). Rows containing text or icons are
// not uniform enough to match.
const TITLEBAR_SCAN_MIN_HEIGHT = 20;
const TITLEBAR_SCAN_MAX_HEIGHT = TITLEBAR_HEIGHT;
const TITLEBAR_SCAN_COLOR_TOLERANCE = 6;
const TITLEBAR_SCAN_UNIFORMITY = 0.85;

function colorLuminance(color) {
    return 0.2126 * color[0] + 0.7152 * color[1] + 0.0722 * color[2];
}

function colorDistance(a, b) {
    return Math.max(
        Math.abs(a[0] - b[0]),
        Math.abs(a[1] - b[1]),
        Math.abs(a[2] - b[2]));
}

class RustDeskTitlebarOverlay {
    constructor(metaWindow, overviewActive) {
        this._metaWindow = metaWindow;
        this._windowActor = metaWindow.get_compositor_private();
        this._overviewActive = overviewActive;
        this._destroyed = false;
        this._closing = false;
        this._resizing = false;
        this._resizeResetSource = 0;
        this._connections = [];
        this._surfaceActor = null;
        this._surfaceSizeId = 0;
        this._surfacePositionIds = [];
        this._surfaceOffsetX = 0;
        this._surfaceOffsetY = 0;
        this._actorOffsetX = 0;
        this._actorOffsetY = 0;
        this._contentInset = {
            left: 0,
            top: 0,
            right: 0,
            height: TITLEBAR_HEIGHT,
        };
        this._insetCache = new Map();
        this._lastRestoredInset = null;
        this._contentInsetPending = false;
        this._insetDetectSource = 0;
        this._insetRetryKey = '';
        this._insetRetryCount = 0;
        this._insetUnsupported = false;
        this._grabbing = false;
        this._lastSizeChangeAt = 0;
        this._layoutMaximizable = true;
        this._sampling = false;
        this._samplePending = 0;
        this._sampleMissed = false;
        this._sampleGeneration = 0;
        this._samplingVisible = false;
        this._lastSampleStart = 0;
        this._animationHold = false;
        this._animationHoldUntil = 0;
        this._animationPollSource = 0;
        this._sizeChangePending = false;
        this._sizeChangePendingUntil = 0;
        this._maskColor = null;
        this._systemDark = false;
        this._isDark = false;

        this.onDestroyed = null;

        if (!this._windowActor)
            throw new Error('RustDesk window has no compositor actor');

        this._visualContainer = new St.Widget({
            reactive: false,
            can_focus: false,
            x_expand: false,
            y_expand: false,
        });
        this._connect(this._visualContainer, 'destroy', () => this.destroy());

        // Titlebar-colored strip that covers the native right-side controls
        // and carries the WhiteSur traffic lights.
        this._mask = new St.Widget({
            style_class: 'rd-wsl-strip',
            reactive: false,
            can_focus: false,
            x_expand: false,
            y_expand: false,
        });
        this._visualContainer.add_child(this._mask);

        this._icons = [];
        this._buttons = BUTTONS.map(({styleClass}) => {
            const button = new St.Widget({
                style_class: `rd-wsl-button ${styleClass}`,
                reactive: false,
                can_focus: false,
                x_expand: false,
                y_expand: false,
            });
            const icon = new St.Widget({
                style_class: 'rd-wsl-icon',
                reactive: false,
                can_focus: false,
                x_expand: false,
                y_expand: false,
            });
            button.add_child(icon);
            this._mask.add_child(button);
            this._icons.push(icon);
            return button;
        });

        // Transparent input layer in uiGroup, above the window group, to
        // block the native controls and drive our buttons and window drag.
        this._inputActor = new St.Widget({
            style_class: 'rd-wsl-input',
            reactive: false,
            can_focus: false,
            x_expand: false,
            y_expand: false,
        });
        this._connect(this._inputActor, 'destroy', () => this.destroy());

        this._dragActor = new St.Widget({
            reactive: true,
            can_focus: false,
            x_expand: false,
            y_expand: false,
        });
        this._connect(this._dragActor, 'button-press-event',
            (_actor, event) => this._onInputPress(event));
        this._inputActor.add_child(this._dragActor);

        this._inputButtons = BUTTONS.map(({action}, index) => {
            const button = new St.Button({
                style_class: 'rd-wsl-input-button',
                reactive: true,
                can_focus: true,
                track_hover: true,
                x_expand: false,
                y_expand: false,
            });

            button.connect('notify::hover', () => this._syncHover());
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
            this._inputActor.add_child(button);
            return button;
        });

        Main.uiGroup.add_child(this._inputActor);
        this._attachToSurface();

        this._connect(this._metaWindow, 'position-changed',
            () => this._syncGeometry());
        this._connect(this._metaWindow, 'size-changed', () => {
            this._syncGeometry();
            this.syncVisibility();
            this._markSizeChange();
        });
        this._connect(this._metaWindow, 'workspace-changed',
            () => this.syncVisibility());
        this._connect(this._metaWindow, 'notify::minimized', () => {
            this.syncVisibility();
            this._beginAnimationHold();
        });
        this._connect(this._metaWindow, 'notify::mapped', () => {
            this.syncVisibility();
            this._scheduleSample(this._maskColor ? SAMPLE_DELAY_MS : 0);
        });
        this._connect(this._metaWindow, 'notify::appears-focused', () => {
            this._syncButtonState();
            this.syncVisibility();
            this._scheduleSample(this._maskColor ? SAMPLE_DELAY_MS : 0);
        });
        this._connect(this._metaWindow, 'notify::maximized-horizontally',
            () => this._onMaximizeStateChanged());
        this._connect(this._metaWindow, 'notify::maximized-vertically',
            () => this._onMaximizeStateChanged());
        this._connect(this._metaWindow, 'notify::fullscreen',
            () => {
                this._applyMaskStyle();
                this.syncVisibility();
            });

        this._connect(this._windowActor, 'notify::visible',
            () => this.syncVisibility());
        this._connect(this._windowActor, 'notify::size',
            () => this._syncGeometry());
        this._connect(this._windowActor, 'notify::position',
            () => this._syncGeometry());
        this._connect(this._windowActor, 'notify::first-child',
            () => this._attachToSurface());
        this._connect(this._windowActor, 'damaged',
            () => this._onWindowDamaged());
        this._connect(this._windowActor, 'destroy',
            () => this.destroy());
        this._connect(global.window_manager, 'destroy',
            (_manager, actor) => this._onWindowDestroying(actor));
        this._connect(global.window_manager, 'minimize',
            (_manager, actor) => this._onMinimize(actor));
        this._connect(global.window_manager, 'unminimize',
            (_manager, actor) => this._onUnminimize(actor));
        this._connect(global.window_manager, 'size-change',
            (_manager, actor, whichChange) =>
                this._onSizeChange(actor, whichChange));
        this._connect(global.window_manager, 'size-changed',
            (_manager, actor) => this._onSizeChanged(actor));

        this._connect(global.display, 'grab-op-begin',
            (_display, window, op) => this._onGrabOp(window, op, true));
        this._connect(global.display, 'grab-op-end',
            (_display, window, op) => this._onGrabOp(window, op, false));

        this._updateTheme();
        this._syncButtonState();
        this._syncGeometry();
        this.syncVisibility();
        this.raise();
        this._scheduleSample(0);
    }

    _connect(object, signal, callback) {
        const id = object.connect(signal, callback);
        this._connections.push([object, id]);
        return id;
    }

    _attachToSurface() {
        if (this._destroyed || this._closing)
            return;

        const {parent} = this._getSurfaceActorInfo();
        if (!parent)
            return;

        if (this._surfaceSizeId && this._surfaceActor) {
            try {
                this._surfaceActor.disconnect(this._surfaceSizeId);
            } catch {
                // The old surface may already be gone.
            }
            this._surfaceSizeId = 0;
        }
        if (this._surfaceActor) {
            for (const id of this._surfacePositionIds) {
                try {
                    this._surfaceActor.disconnect(id);
                } catch {
                    // The old surface may already be gone.
                }
            }
        }
        this._surfacePositionIds = [];

        const currentParent = this._visualContainer.get_parent();
        if (currentParent !== parent) {
            if (currentParent) {
                try {
                    currentParent.remove_child(this._visualContainer);
                } catch {
                    // The old parent may already be unmanaging.
                }
            }
            try {
                parent.add_child(this._visualContainer);
            } catch {
                return;
            }
        }

        this._surfaceActor = parent;
        this._sampleGeneration++;
        this._surfaceSizeId = parent.connect(
            'notify::size', () => this._syncGeometry());
        // The Wayland surface container is not necessarily positioned at the
        // window actor's origin. Track its local offset so the overlay is
        // aligned with the frame rect in every window state.
        for (const signal of ['notify::x', 'notify::y', 'notify::position']) {
            try {
                this._surfacePositionIds.push(
                    parent.connect(signal, () => this._syncGeometry()));
            } catch {
                // Not every actor exposes every position signal.
            }
        }
        this._syncGeometry();
        this.raise();
    }

    _getSurfaceActorInfo() {
        try {
            const children = this._windowActor.get_children?.() ?? [];
            const surfaceChild = children.find(child =>
                child !== this._visualContainer &&
                /Surface/.test(child.constructor?.name ?? '')) ??
                children.find(child => child !== this._visualContainer);
            if (!surfaceChild)
                return {parent: this._windowActor};

            // Native Wayland windows wrap the real surface in a container
            // actor. Put the overlay inside that container so window effects
            // such as the minimize animation transform it together with the
            // window contents. Window actors on X11 are used directly.
            const innerChildren = surfaceChild.get_children?.() ?? [];
            const innerSurface = innerChildren.find(child =>
                child !== this._visualContainer &&
                /SurfaceActor/.test(child.constructor?.name ?? ''));
            if (innerSurface)
                return {parent: surfaceChild};

            return {parent: this._windowActor};
        } catch {
            // Fall back to the window actor while the actor tree is being
            // constructed or torn down.
        }
        return {parent: this._windowActor};
    }

    _setClass(name, enabled) {
        if (this._destroyed || !this._mask)
            return;

        if (enabled)
            this._mask.add_style_class_name(name);
        else
            this._mask.remove_style_class_name(name);
    }

    _applyMaskStyle() {
        if (this._destroyed || !this._mask)
            return;

        // RustDesk clips its window contents to a 12px radius at the
        // top-right corner unless it is maximized or fullscreen.
        const rounded = !this._isFullyMaximized() && !this._isFullscreen();
        const radius = rounded
            ? `border-radius: 0 ${MASK_CORNER_RADIUS}px 0 0;`
            : 'border-radius: 0;';

        if (this._maskColor) {
            const [r, g, b] = this._maskColor.map(value =>
                Math.round(value * 255));
            this._mask.set_style(
                `background-color: rgb(${r}, ${g}, ${b}); ${radius}`);
        } else {
            this._mask.set_style(radius);
        }
    }

    _updateTheme() {
        if (this._destroyed)
            return;

        const settings = St.Settings.get();
        this._systemDark = Boolean(settings &&
            settings.color_scheme === St.SystemColorScheme.PREFER_DARK);
        this._updateDarkClass();
        this._applyMaskStyle();
    }

    _updateDarkClass() {
        if (this._destroyed)
            return;

        const dark = this._maskColor
            ? colorLuminance(this._maskColor) < 0.5
            : this._systemDark;
        if (this._isDark === dark &&
            this._mask?.has_style_class_name('rd-wsl-dark') === dark)
            return;
        this._isDark = dark;
        this._setClass('rd-wsl-dark', dark);
    }

    _syncButtonState() {
        if (this._destroyed)
            return;

        this._setClass('rd-wsl-inactive', !this._metaWindow.appears_focused);
        this._setClass('rd-wsl-maximized',
            this._metaWindow.maximizedHorizontally &&
            this._metaWindow.maximizedVertically);
    }

    _orderedButtonIndices() {
        return BUTTON_ORDER
            .filter(action =>
                action !== 'maximize' || this._layoutMaximizable)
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

    _pointerOverInput(index) {
        if (this._destroyed)
            return false;

        const button = this._inputButtons[index];
        if (!this._inputActor.visible || !button.visible || !button.reactive)
            return false;

        let x, y, width, height;
        try {
            [x, y] = button.get_transformed_position();
            [width, height] = button.get_transformed_size();
        } catch {
            return false;
        }

        if (width <= 0 || height <= 0)
            return false;

        const [pointerX, pointerY] = global.get_pointer();
        return pointerX >= x && pointerX < x + width &&
            pointerY >= y && pointerY < y + height;
    }

    _syncHover() {
        if (this._destroyed)
            return;

        const hovered = this._inputButtons.findIndex((button, index) =>
            button.hover && this._pointerOverInput(index));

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

    _cancelResizeReset() {
        if (!this._resizeResetSource)
            return;

        try {
            GLib.source_remove(this._resizeResetSource);
        } catch {
            // The source may already have fired.
        }
        this._resizeResetSource = 0;
    }

    _isHorizontalResize(op) {
        op &= ~GRAB_OP_UNCONSTRAINED;

        switch (op) {
        case Meta.GrabOp.RESIZING_E:
        case Meta.GrabOp.RESIZING_W:
        case Meta.GrabOp.RESIZING_NE:
        case Meta.GrabOp.RESIZING_NW:
        case Meta.GrabOp.RESIZING_SE:
        case Meta.GrabOp.RESIZING_SW:
            return true;
        default:
            return false;
        }
    }

    _onGrabOp(window, op, begin) {
        if (this._destroyed || window !== this._metaWindow)
            return;

        if (begin) {
            this._grabbing = true;
            this._cancelInsetDetection();
            if (!this._isHorizontalResize(op))
                return;

            this._cancelResizeReset();
            this._resizing = true;
            this._syncGeometry();
            return;
        }

        this._grabbing = false;
        this._insetRetryKey = '';
        this._insetRetryCount = 0;
        this._clearInputState();

        if (!this._resizing) {
            this._queueInsetDetection(INSET_DETECT_DELAY_MS);
            return;
        }

        this._cancelResizeReset();
        this._resizeResetSource = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, 150, () => {
                this._resizeResetSource = 0;
                this._resizing = false;
                this._syncGeometry();
                this._queueInsetDetection(INSET_DETECT_DELAY_MS);
                return GLib.SOURCE_REMOVE;
            });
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

    _markSizeChange() {
        this._lastSizeChangeAt = GLib.get_monotonic_time();
        this._sizeChangePending = true;
        this._sizeChangePendingUntil = Math.max(
            this._sizeChangePendingUntil,
            GLib.get_monotonic_time() + SIZE_CHANGE_HOLD_US);
        this._beginAnimationHold();
    }

    _onMaximizeStateChanged() {
        if (this._destroyed)
            return;
        this._syncButtonState();
        this._syncGeometry();
        this._markSizeChange();
    }

    _isFullyMaximized() {
        try {
            return this._metaWindow.maximizedHorizontally &&
                this._metaWindow.maximizedVertically;
        } catch {
            return false;
        }
    }

    _isFullscreen() {
        try {
            return this._metaWindow.is_fullscreen();
        } catch {
            return false;
        }
    }

    _probeCanMaximize() {
        try {
            // Fullscreen temporarily disables maximize capability in Mutter;
            // keep the regular layout while the overlay is hidden.
            if (this._isFullscreen() || this._isFullyMaximized())
                return true;
            if (!(this._metaWindow.can_maximize?.() ?? true))
                return false;
            return !this._isConnectionManagerWindow();
        } catch {
            return true;
        }
    }

    _isConnectionManagerWindow() {
        try {
            const rect = this._metaWindow.get_frame_rect();
            const width = Math.round(rect.width);
            const height = Math.round(rect.height);
            // RustDesk's connection manager (and its waiting view) is
            // 490px high and 300px wide with the chat closed or 700px wide
            // with it open. Flutter draws only minimize and close there.
            // The GTK window itself remains WM-maximizable, so the size is
            // what distinguishes it from the regular main window.
            return height === 490 && (width === 300 || width === 700);
        } catch {
            return false;
        }
    }

    _refreshLayoutCapability() {
        if (this._destroyed)
            return;
        const maximizable = this._probeCanMaximize();
        if (maximizable === this._layoutMaximizable)
            return;
        this._layoutMaximizable = maximizable;
        this._syncGeometry();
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
        this._markSizeChange();
    }

    _onSizeChanged(actor) {
        if (this._destroyed || !actor ||
            actor.metaWindow !== this._metaWindow)
            return;
        if (this._sizeChangePending)
            this._ensureAnimationPoll();
    }

    _beginAnimationHold() {
        if (this._destroyed)
            return;
        this._animationHold = true;
        this._animationHoldUntil = Math.max(
            this._animationHoldUntil,
            GLib.get_monotonic_time() + ANIMATION_HOLD_MS * 1000);
        this._sampleGeneration++;
        if (this._samplePending) {
            try {
                GLib.source_remove(this._samplePending);
            } catch {
                // The source may already have fired.
            }
            this._samplePending = 0;
        }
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
                this._animationHoldUntil = 0;
                this._scheduleSample(SAMPLE_DELAY_MS);
                this._insetRetryKey = '';
                this._insetRetryCount = 0;
                this._syncGeometry();
                this._queueInsetDetection(INSET_DETECT_DELAY_MS);
                return GLib.SOURCE_REMOVE;
            });
    }

    _windowAnimationActive() {
        const now = GLib.get_monotonic_time();
        if (this._sizeChangePending) {
            if (now < this._sizeChangePendingUntil)
                return true;
            this._sizeChangePending = false;
        }
        if (this._animationHold && now < this._animationHoldUntil)
            return true;

        return this._actorTransitionActive();
    }

    _actorTransitionActive() {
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

    _onWindowDestroying(actor) {
        if (this._destroyed || this._closing || actor !== this._windowActor)
            return;

        this._closing = true;

        // Keep the overlay on the closing window actor while the last frame
        // fades out.
        try {
            const parent = this._visualContainer.get_parent();
            if (parent && parent !== this._windowActor) {
                parent.remove_child(this._visualContainer);
                this._windowActor.add_child(this._visualContainer);
                this._syncGeometry();
            }
        } catch {
            // The surface or window actor may already be unmanaging.
        }
        this._clearInputState();
        this._inputActor.visible = false;
        this.raise();
    }

    _syncGeometry() {
        if (this._destroyed)
            return;

        const rect = this._metaWindow.get_frame_rect();
        const key = this._insetKey(rect);
        const inset = this._insetCache.get(key) ??
            this._defaultContentInset(key);
        this._layoutMaximizable = this._probeCanMaximize();
        const ordered = this._orderedButtonIndices();
        const rectWidth = Math.round(rect.width);
        const rectHeight = Math.round(rect.height);
        const leftInset = Math.max(0, Math.round(inset.left));
        const topInset = Math.max(0, Math.round(inset.top));
        const rightInset = Math.min(rectWidth,
            Math.max(0, Math.round(inset.right)));
        const titlebarHeight = Math.max(1,
            Math.round(inset.height ?? TITLEBAR_HEIGHT));
        this._contentInset = {
            left: leftInset,
            top: topInset,
            right: rightInset,
            height: titlebarHeight,
        };
        const nativeWidth = Math.max(NATIVE_CELL_WIDTH,
            Math.min(MASK_WIDTH, ordered.length * NATIVE_CELL_WIDTH));
        const width = Math.min(nativeWidth,
            Math.max(1, rectWidth - rightInset - MASK_RIGHT_INSET));
        const height = Math.min(titlebarHeight,
            Math.max(1, rectHeight - topInset - TITLEBAR_TOP));
        const extraLeft = this._resizing
            ? Math.min(RESIZE_EXTRA_LEFT, Math.max(0,
                rectWidth - rightInset - width - MASK_RIGHT_INSET))
            : 0;
        const maskWidth = width + extraLeft;
        const rootWidth = maskWidth + MASK_RIGHT_INSET;
        // Keep the controls at the same frame-relative position when the
        // measured titlebar is one row shorter in the maximized state: the
        // native controls do not move, so neither should the overlay cells.
        const rightMargin = Math.round((TITLEBAR_HEIGHT - DOT_SIZE) / 2);

        // Align the overlay with the frame rect in the coordinate space of
        // whichever actor currently parents it.
        const parent = this._visualContainer.get_parent();
        if (!this._animationHold && rect.width > 0 && rect.height > 0) {
            const actorX = Number(this._windowActor.x);
            const actorY = Number(this._windowActor.y);
            if (Number.isFinite(actorX) && Number.isFinite(actorY)) {
                this._actorOffsetX = actorX - rect.x;
                this._actorOffsetY = actorY - rect.y;
            }
        }

        // Native Wayland windows keep the overlay inside a surface container.
        // That container's local origin is not guaranteed to match the window
        // actor origin (Mutter recenters it, and the offset can change after
        // a maximize/restore). Account for its local position explicitly;
        // otherwise the overlay ends up shifted up/right on restored windows.
        if (parent && parent !== this._windowActor) {
            const surfaceX = Number(parent.x);
            const surfaceY = Number(parent.y);
            if (Number.isFinite(surfaceX) && Number.isFinite(surfaceY)) {
                this._surfaceOffsetX = surfaceX;
                this._surfaceOffsetY = surfaceY;
            }
        } else {
            this._surfaceOffsetX = 0;
            this._surfaceOffsetY = 0;
        }

        const visualX = Math.round(rect.width - rightInset - rootWidth -
            this._actorOffsetX - this._surfaceOffsetX);
        const visualY = Math.round(topInset + TITLEBAR_TOP -
            this._actorOffsetY - this._surfaceOffsetY);
        this._visualContainer.set_width(Math.max(1, rootWidth));
        this._visualContainer.set_height(height);
        this._visualContainer.set_position(visualX, visualY);
        this._mask.set_size(Math.max(1, maskWidth), height);
        this._mask.set_position(0, 0);

        this._inputActor.set_size(Math.max(1, rootWidth), height);
        this._inputActor.set_position(
            Math.round(rect.x + rect.width - rightInset - rootWidth),
            rect.y + topInset + TITLEBAR_TOP);

        const buttonY = Math.max(0,
            Math.round((TITLEBAR_HEIGHT - BUTTON_SIZE) / 2));
        const iconY = Math.max(0,
            Math.round((BUTTON_SIZE - DOT_SIZE) / 2));
        const groupWidth = BUTTON_SIZE * ordered.length;
        const groupStart = Math.max(0,
            maskWidth - rightMargin - groupWidth);

        const shown = new Set(ordered);
        this._buttons.forEach((button, index) => {
            button.visible = shown.has(index);
            this._inputButtons[index].visible = shown.has(index);
        });

        ordered.forEach((index, slot) => {
            const cellX = groupStart + slot * BUTTON_SIZE;
            const button = this._buttons[index];
            button.set_position(cellX, buttonY);
            button.set_size(BUTTON_SIZE, BUTTON_SIZE);

            const icon = this._icons[index];
            icon.set_position(ICON_INSET, iconY);
            icon.set_size(DOT_SIZE, DOT_SIZE);

            const input = this._inputButtons[index];
            input.set_position(cellX, buttonY);
            input.set_size(BUTTON_SIZE, BUTTON_SIZE);
        });

        // The close hit target extends to the right window edge (including
        // the 1px border inset) so the hidden native close control cannot
        // receive pointer events there.
        const closeIndex = BUTTONS.findIndex(button => button.action === 'close');
        if (closeIndex >= 0) {
            const closeInput = this._inputButtons[closeIndex];
            const closeX = closeInput.x;
            const inputWidth = rootWidth;
            closeInput.set_size(
                Math.max(1, Math.min(inputWidth - closeX,
                    BUTTON_SIZE + rightMargin + MASK_RIGHT_INSET)),
                BUTTON_SIZE);
        }

        this._dragActor.set_position(0, 0);
        this._dragActor.set_size(Math.max(1, rootWidth), height);

        this._applyMaskStyle();
        this._syncInputInteractivity();
        this._syncHover();
        this._scheduleInsetDetection(rect, INSET_DETECT_DELAY_MS);
    }

    _insetKey(rect) {
        return `${Math.round(rect.width)}x${Math.round(rect.height)}:` +
            `${this._isFullyMaximized() ? 1 : 0}`;
    }

    _defaultContentInset(key) {
        // A maximized window has no transparent shadow margin. RustDesk's
        // titlebar is also one row shorter once maximized. Use this as an
        // immediate prediction while the real values are still being probed.
        if (key.endsWith(':1')) {
            return {
                left: 0,
                top: 0,
                right: 0,
                height: TITLEBAR_HEIGHT_MAXIMIZED,
            };
        }
        // Restoring reuses the pre-maximize geometry; if the window was
        // resized to a size not seen before, reuse the last restored margins
        // until the probe confirms them.
        if (this._lastRestoredInset)
            return this._lastRestoredInset;
        return {left: 0, top: 0, right: 0, height: TITLEBAR_HEIGHT};
    }

    _rememberInset(key, inset) {
        this._insetCache.delete(key);
        this._insetCache.set(key, inset);
        while (this._insetCache.size > INSET_CACHE_LIMIT) {
            const oldest = this._insetCache.keys().next().value;
            this._insetCache.delete(oldest);
        }
        if (key.endsWith(':0'))
            this._lastRestoredInset = inset;
    }

    _cancelInsetDetection() {
        if (!this._insetDetectSource)
            return;
        try {
            GLib.source_remove(this._insetDetectSource);
        } catch {
            // The source may already have fired.
        }
        this._insetDetectSource = 0;
    }

    _queueInsetDetection(delayMs = INSET_DETECT_DELAY_MS) {
        if (this._destroyed)
            return;
        this._scheduleInsetDetection(
            this._metaWindow.get_frame_rect(), delayMs);
    }

    _scheduleInsetDetection(rect, delayMs) {
        if (this._destroyed || this._closing || this._insetUnsupported)
            return;
        if (!rect ||
            rect.width < MAX_MASK_ROOT_WIDTH + INSET_SCAN_RIGHT_WIDTH ||
            rect.height < INSET_SCAN_RIGHT_Y_OFFSET +
                INSET_SCAN_RIGHT_HEIGHT + 4)
            return;
        if (this._grabbing || this._resizing)
            return;
        const key = this._insetKey(rect);
        if (this._insetCache.has(key))
            return;
        if (this._contentInsetPending || this._insetDetectSource)
            return;
        if (key !== this._insetRetryKey) {
            this._insetRetryKey = key;
            this._insetRetryCount = 0;
        }
        if (this._insetRetryCount >= INSET_MAX_RETRIES)
            return;
        this._insetDetectSource = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, Math.max(0, Math.round(delayMs)), () => {
                this._insetDetectSource = 0;
                if (this._destroyed || this._closing)
                    return GLib.SOURCE_REMOVE;
                const current = this._metaWindow.get_frame_rect();
                if (this._insetKey(current) !== key)
                    return GLib.SOURCE_REMOVE;
                this._detectContentInset(current).catch(() => {});
                return GLib.SOURCE_REMOVE;
            });
    }

    _retryInsetDetection(rect, key) {
        this._contentInsetPending = false;
        if (key !== this._insetRetryKey) {
            this._insetRetryKey = key;
            this._insetRetryCount = 0;
        }
        this._insetRetryCount++;
        if (this._insetRetryCount < INSET_MAX_RETRIES)
            this._scheduleInsetDetection(rect, INSET_RETRY_MS);
    }

    async _captureInsetPixels(clip) {
        let stream = null;
        try {
            const content = this._windowActor.paint_to_content(clip);
            if (!content)
                return null;
            const texture = content.get_texture();
            if (!texture)
                return null;
            stream = Gio.MemoryOutputStream.new_resizable();
            return await Shell.Screenshot.composite_to_stream(
                texture, 0, 0, -1, -1, 1, null, 0, 0, 1, stream);
        } finally {
            if (stream) {
                try {
                    stream.close(null);
                } catch {
                    // The stream may already be closed.
                }
            }
        }
    }

    _scanInsetAlpha(pixbuf, clip, rect, mode) {
        const pixels = pixbuf.get_pixels();
        const pwidth = pixbuf.get_width();
        const pheight = pixbuf.get_height();
        const stride = pixbuf.get_rowstride();
        const channels = pixbuf.get_n_channels();
        if (pwidth <= 0 || pheight <= 0)
            return null;
        if (channels < 4)
            return {unsupported: true};
        const scaleX = pwidth / clip.width;
        const scaleY = pheight / clip.height;
        const visible = (x, y) =>
            pixels[y * stride + x * channels + 3] > INSET_TRANSPARENT_ALPHA;

        if (mode === 'top') {
            // Scan columns clear of the rounded corner and of the mask at
            // the top-right, then rows clear of the corner and the bottom
            // border, to find the first visible content pixel in each axis.
            let firstRow = -1;
            const colStart = Math.max(0,
                Math.round(INSET_SCAN_TOP_OFFSET * scaleX));
            const colEnd = Math.max(colStart + 1,
                pwidth - Math.round(8 * scaleX));
            for (let x = colStart; x < colEnd; x++) {
                for (let y = 0; y < pheight; y++) {
                    if (!visible(x, y))
                        continue;
                    if (firstRow < 0 || y < firstRow)
                        firstRow = y;
                    break;
                }
            }
            let firstCol = -1;
            const rowStart = Math.max(0,
                Math.round(INSET_SCAN_TOP_OFFSET * scaleY));
            // Keep the left-edge scan inside the same 64px-tall vertical
            // window as before; the taller top strip is only for measuring
            // the titlebar height below it.
            const rowEnd = Math.max(rowStart + 1,
                Math.min(pheight, Math.round(INSET_SCAN_SIZE * scaleY)) -
                    Math.round(8 * scaleY));
            for (let y = rowStart; y < rowEnd; y++) {
                for (let x = 0; x < pwidth; x++) {
                    if (!visible(x, y))
                        continue;
                    if (firstCol < 0 || x < firstCol)
                        firstCol = x;
                    break;
                }
            }
            if (firstRow < 0 || firstCol < 0)
                return null;
            const flatStart = firstRow +
                Math.max(1, Math.round(TITLEBAR_TOP * scaleY));
            const height = this._scanTitlebarHeight(pixels, pheight, stride,
                channels, scaleY, colStart, colEnd, flatStart);
            return {
                top: Math.round((clip.y + firstRow / scaleY) - rect.y),
                left: Math.round((clip.x + firstCol / scaleX) - rect.x),
                height,
            };
        }

        let contentRight = -Infinity;
        for (let y = 0; y < pheight; y++) {
            for (let x = pwidth - 1; x >= 0; x--) {
                if (!visible(x, y))
                    continue;
                const right = clip.x + (x + 1) / scaleX;
                if (right > contentRight)
                    contentRight = right;
                break;
            }
        }
        if (!Number.isFinite(contentRight))
            return null;
        return {right: Math.round((rect.x + rect.width) - contentRight)};
    }

    _medianColor(pixels, stride, channels, colStart, colEnd,
        rowStart, rowEnd) {
        if (colEnd <= colStart || rowEnd <= rowStart)
            return null;
        const samples = [[], [], []];
        for (let y = rowStart; y < rowEnd; y++) {
            for (let x = colStart; x < colEnd; x++) {
                const offset = y * stride + x * channels;
                samples[0].push(pixels[offset]);
                samples[1].push(pixels[offset + 1]);
                samples[2].push(pixels[offset + 2]);
            }
        }
        return samples.map(channel => {
            channel.sort((a, b) => a - b);
            return channel[Math.floor(channel.length / 2)];
        });
    }

    _scanTitlebarHeight(pixels, pheight, stride, channels, scaleY,
        colStart, colEnd, flatStart) {
        const colCount = colEnd - colStart;
        const sampleStart = flatStart + Math.round(3 * scaleY);
        const sampleEnd = Math.min(pheight,
            flatStart + Math.round(9 * scaleY));
        const rowEnd = Math.min(pheight,
            flatStart + Math.round((TITLEBAR_SCAN_MAX_HEIGHT + 1) * scaleY));
        if (colCount < 8 || sampleEnd - sampleStart < 2 ||
            rowEnd <= flatStart)
            return null;

        const background = this._medianColor(pixels, stride, channels,
            colStart, colEnd, sampleStart, sampleEnd);
        if (!background)
            return null;

        for (let y = flatStart + Math.round(scaleY); y < rowEnd; y++) {
            const rowColor = this._medianColor(pixels, stride, channels,
                colStart, colEnd, y, y + 1);
            if (!rowColor ||
                colorDistance(rowColor, background) <=
                    TITLEBAR_SCAN_COLOR_TOLERANCE)
                continue;
            let matching = 0;
            for (let x = colStart; x < colEnd; x++) {
                const offset = y * stride + x * channels;
                if (colorDistance(
                    [pixels[offset], pixels[offset + 1],
                        pixels[offset + 2]], rowColor) <=
                    TITLEBAR_SCAN_COLOR_TOLERANCE)
                    matching++;
            }
            if (matching / colCount < TITLEBAR_SCAN_UNIFORMITY)
                continue;
            const height = Math.round((y - flatStart) / scaleY);
            if (height < TITLEBAR_SCAN_MIN_HEIGHT ||
                height > TITLEBAR_SCAN_MAX_HEIGHT)
                continue;
            return height;
        }
        return null;
    }

    async _detectContentInset(rect) {
        if (this._destroyed || this._closing || this._insetUnsupported ||
            this._contentInsetPending)
            return;
        const key = this._insetKey(rect);
        if (this._insetCache.has(key))
            return;
        // Hidden windows and active grabs are re-armed by the visibility
        // transition or grab-end handlers, so do not spend retries on them.
        if (this._metaWindow.minimized || !this._windowActor.visible ||
            this._grabbing || this._resizing)
            return;
        if (this._actorTransitionActive() ||
            GLib.get_monotonic_time() - this._lastSizeChangeAt <
                INSET_SETTLE_US) {
            this._retryInsetDetection(rect, key);
            return;
        }

        const actorX = Number(this._windowActor.x);
        const actorY = Number(this._windowActor.y);
        const actorW = Math.round(Number(this._windowActor.width));
        const actorH = Math.round(Number(this._windowActor.height));
        if (![actorX, actorY, actorW, actorH].every(Number.isFinite)) {
            this._retryInsetDetection(rect, key);
            return;
        }
        if (Math.abs(actorX - rect.x) > 2 || Math.abs(actorY - rect.y) > 2 ||
            Math.abs(actorW - rect.width) > 2 ||
            Math.abs(actorH - rect.height) > 2) {
            this._retryInsetDetection(rect, key);
            return;
        }

        const topWidth = Math.min(INSET_SCAN_SIZE,
            actorW - MAX_MASK_ROOT_WIDTH - 8);
        const topHeight = Math.min(INSET_SCAN_TOP_HEIGHT, actorH);
        if (topWidth < 32 || topHeight < 56) {
            this._retryInsetDetection(rect, key);
            return;
        }
        const rightWidth = Math.min(INSET_SCAN_RIGHT_WIDTH, actorW);
        const rightHeight = Math.min(INSET_SCAN_RIGHT_HEIGHT, actorH);
        const topClip = new Mtk.Rectangle({
            x: Math.round(actorX),
            y: Math.round(actorY),
            width: topWidth,
            height: topHeight,
        });
        const rightClip = new Mtk.Rectangle({
            x: Math.round(actorX) + actorW - rightWidth,
            y: Math.round(actorY) +
                Math.min(Math.max(0, actorH - rightHeight),
                    INSET_SCAN_RIGHT_Y_OFFSET),
            width: rightWidth,
            height: rightHeight,
        });

        this._contentInsetPending = true;
        try {
            const topPixbuf = await this._captureInsetPixels(topClip);
            if (this._destroyed || this._closing)
                return;
            if (!topPixbuf) {
                this._retryInsetDetection(rect, key);
                return;
            }
            const topScan = this._scanInsetAlpha(
                topPixbuf, topClip, rect, 'top');
            if (!topScan) {
                this._retryInsetDetection(rect, key);
                return;
            }
            if (topScan.unsupported) {
                this._insetUnsupported = true;
                return;
            }

            const rightPixbuf = await this._captureInsetPixels(rightClip);
            if (this._destroyed || this._closing)
                return;
            if (!rightPixbuf) {
                this._retryInsetDetection(rect, key);
                return;
            }
            const rightScan = this._scanInsetAlpha(
                rightPixbuf, rightClip, rect, 'right');
            if (!rightScan) {
                this._retryInsetDetection(rect, key);
                return;
            }
            if (rightScan.unsupported) {
                this._insetUnsupported = true;
                return;
            }

            if (this._grabbing || this._resizing ||
                this._actorTransitionActive()) {
                this._retryInsetDetection(rect, key);
                return;
            }
            const currentRect = this._metaWindow.get_frame_rect();
            const currentKey = this._insetKey(currentRect);
            if (currentKey !== key) {
                this._retryInsetDetection(currentRect, currentKey);
                return;
            }

            const {left, top} = topScan;
            const {right} = rightScan;
            if (![left, top, right].every(Number.isFinite) ||
                left < 0 || top < 0 || right < 0 ||
                left > INSET_MAX || top > INSET_MAX ||
                right > INSET_MAX) {
                this._retryInsetDetection(rect, key);
                return;
            }

            const height = Number.isFinite(topScan.height) ?
                topScan.height :
                (key.endsWith(':1') ?
                    TITLEBAR_HEIGHT_MAXIMIZED : TITLEBAR_HEIGHT);
            const changed = left !== this._contentInset.left ||
                top !== this._contentInset.top ||
                right !== this._contentInset.right ||
                height !== this._contentInset.height;
            this._rememberInset(key, {left, top, right, height});
            this._insetRetryKey = key;
            this._insetRetryCount = 0;
            this._syncGeometry();
            if (changed || !this._maskColor)
                this._scheduleSample(SAMPLE_DELAY_MS);
        } catch {
            this._retryInsetDetection(rect, key);
        } finally {
            this._contentInsetPending = false;
        }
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
        if (this._destroyed || !this._inputActor || !this._dragActor)
            return;

        let windows;
        try {
            windows = this._getHigherWindows();
        } catch {
            windows = [];
        }

        const inputVisible = this._inputActor.visible;
        const inputRootX = this._inputActor.x;
        const inputRootY = this._inputActor.y;
        const targets = [...this._inputButtons, this._dragActor];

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
        if (this._destroyed || !this._visualContainer || !this._inputActor)
            return;

        this._refreshLayoutCapability();

        const onActiveWorkspace = this._metaWindow.is_on_all_workspaces() ||
            this._metaWindow.located_on_workspace(
                global.workspace_manager.get_active_workspace());

        let fullscreen = false;
        try {
            fullscreen = this._metaWindow.is_fullscreen();
        } catch {
            // Treat as non-fullscreen.
        }

        const rect = this._metaWindow.get_frame_rect();
        // Do not show the overlay while the window has no real geometry yet
        // (e.g. a freshly created 0x0 window before its first frame).
        const hasGeometry = rect.width >= MASK_WIDTH &&
            rect.height >= TITLEBAR_TOP + TITLEBAR_HEIGHT;
        // The mask stays hidden until a real titlebar color has been sampled.
        // Never fall back to the default light color: on a dark RustDesk
        // window that would flash a white strip before the content paints.
        const hasMask = Boolean(this._maskColor);
        const visualVisible = this._closing ||
            (onActiveWorkspace &&
             !fullscreen &&
             hasGeometry &&
             this._windowActor.visible &&
             !this._overviewActive);
        const samplingVisible = visualVisible &&
            !this._closing &&
            !this._metaWindow.minimized;
        if (this._samplingVisible !== samplingVisible) {
            this._sampleGeneration++;
            this._samplingVisible = samplingVisible;
            if (samplingVisible) {
                this._insetRetryKey = '';
                this._insetRetryCount = 0;
                this._queueInsetDetection(INSET_DETECT_DELAY_MS);
            }
        }
        const inputVisible = visualVisible &&
            hasMask &&
            !this._closing &&
            !this._metaWindow.minimized &&
            !this._overviewActive;

        this._visualContainer.visible = visualVisible;
        this._mask.visible = visualVisible && hasMask;
        this._inputActor.visible = inputVisible;

        if (samplingVisible && !this._maskColor)
            this._scheduleSample(0);

        if (!inputVisible) {
            this._clearInputState();
        } else {
            this._syncInputInteractivity();
            this._syncHover();
        }

        if (visualVisible)
            this.raise();
    }

    setOverviewActive(active) {
        if (this._overviewActive === active)
            return;
        this._overviewActive = active;
        this.syncVisibility();
    }

    updateTheme() {
        if (this._destroyed)
            return;
        this._updateTheme();
        this._scheduleSample(SAMPLE_DELAY_MS);
    }

    raise() {
        if (this._destroyed || !this._visualContainer)
            return;

        const parent = this._visualContainer.get_parent();
        if (!parent)
            return;

        try {
            parent.set_child_above_sibling(this._visualContainer, null);
        } catch {
            // The surface or window actor may already be unmanaging.
        }
    }

    _onWindowDamaged() {
        if (this._destroyed || this._closing)
            return;

        this._refreshLayoutCapability();
        this._queueInsetDetection(INSET_DETECT_DELAY_MS);

        if (this._sampling) {
            this._sampleMissed = true;
            return;
        }

        const elapsed = GLib.get_monotonic_time() / 1000 -
            this._lastSampleStart;
        const wait = this._maskColor
            ? Math.max(SAMPLE_DELAY_MS, SAMPLE_MIN_INTERVAL_MS - elapsed)
            : 0;
        this._scheduleSample(wait);
    }

    _scheduleSample(delayMs) {
        if (this._destroyed || this._closing || this._samplePending)
            return;

        this._samplePending = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, Math.max(0, Math.round(delayMs)), () => {
                this._samplePending = 0;
                if (this._windowAnimationActive()) {
                    this._beginAnimationHold();
                    return GLib.SOURCE_REMOVE;
                }
                this._lastSampleStart = GLib.get_monotonic_time() / 1000;
                this._sampleTitlebar().finally(() => {
                    if (this._destroyed || this._closing || this._maskColor)
                        return;
                    if (!this._samplingVisible || this._animationHold ||
                        this._sizeChangePending)
                        return;
                    // The window may still be drawing its first frame, so keep
                    // sampling while it is visible but never show a fallback
                    // color in the meantime.
                    this._scheduleSample(SAMPLE_RETRY_MS);
                });
                return GLib.SOURCE_REMOVE;
            });
    }

    async _sampleTitlebar() {
        if (this._destroyed || this._closing || this._sampling)
            return;
        if (this._windowAnimationActive()) {
            this._beginAnimationHold();
            return;
        }
        if (this._metaWindow.minimized ||
            !this._windowActor.visible ||
            !this._visualContainer.visible)
            return;

        const rect = this._metaWindow.get_frame_rect();
        const leftInset = Math.max(0,
            Math.round(this._contentInset.left));
        const topInset = Math.max(0,
            Math.round(this._contentInset.top));
        // Sample an empty patch of the flat titlebar between the 1px window
        // border and the app logo. This keeps the mask matched to RustDesk's
        // actual light/dark theme without screenshots.
        if (rect.width < leftInset + SAMPLE_LEFT + SAMPLE_WIDTH + 8 ||
            rect.height < topInset + SAMPLE_TOP + SAMPLE_HEIGHT + 8)
            return;

        const sampleX = rect.x + leftInset + SAMPLE_LEFT;
        const sampleY = rect.y + topInset + SAMPLE_TOP;
        this._sampling = true;
        const generation = this._sampleGeneration;
        let stream = null;

        try {
            const sample = new Mtk.Rectangle({
                x: sampleX,
                y: sampleY,
                width: SAMPLE_WIDTH,
                height: SAMPLE_HEIGHT,
            });
            const content = this._windowActor.paint_to_content(sample);
            if (!content)
                return;

            const texture = content.get_texture();
            if (!texture)
                return;

            stream = Gio.MemoryOutputStream.new_resizable();
            const pixbuf = await Shell.Screenshot.composite_to_stream(
                texture, 0, 0, -1, -1, 1,
                null, 0, 0, 1, stream);

            if (this._destroyed || !pixbuf || !this._mask)
                return;
            if (this._metaWindow.minimized ||
                !this._windowActor.visible ||
                !this._visualContainer.visible)
                return;
            if (generation !== this._sampleGeneration) {
                this._sampleMissed = true;
                return;
            }

            const pixels = pixbuf.get_pixels();
            const width = pixbuf.get_width();
            const height = pixbuf.get_height();
            const stride = pixbuf.get_rowstride();
            const channels = pixbuf.get_n_channels();
            if (width <= 0 || height <= 0)
                return;

            const reds = [];
            const greens = [];
            const blues = [];
            for (let y = 0; y < height; y++) {
                for (let x = 0; x < width; x++) {
                    const offset = y * stride + x * channels;
                    if (channels === 4 && pixels[offset + 3] < 128)
                        continue;
                    reds.push(pixels[offset]);
                    greens.push(pixels[offset + 1]);
                    blues.push(pixels[offset + 2]);
                }
            }
            if (reds.length === 0)
                return;

            const median = values => {
                values.sort((a, b) => a - b);
                return values[Math.floor(values.length / 2)];
            };
            const color = [
                median(reds) / 255,
                median(greens) / 255,
                median(blues) / 255,
            ];
            // Ignore only essentially black reads from an unpainted frame.
            // RustDesk's dark-mode titlebar can also be very dark, which
            // must still be accepted as a real sampled color.
            if (Math.max(color[0], color[1], color[2]) < 0.01)
                return;

            this._maskColor = color;
            this._updateDarkClass();
            this._applyMaskStyle();
            this.syncVisibility();
        } catch {
            // The actor may be between frames, moving, or unmanaging.
        } finally {
            if (stream) {
                try {
                    stream.close(null);
                } catch {
                    // The stream may already be closed.
                }
            }
            this._sampling = false;

            if (this._sampleMissed) {
                this._sampleMissed = false;
                this._scheduleSample(SAMPLE_DELAY_MS);
            }
        }
    }

    destroy() {
        if (this._destroyed)
            return;

        this._destroyed = true;
        this._cancelResizeReset();
        this._cancelInsetDetection();

        if (this._animationPollSource) {
            try {
                GLib.source_remove(this._animationPollSource);
            } catch {
                // The source may already have been removed.
            }
            this._animationPollSource = 0;
        }

        if (this._samplePending) {
            try {
                GLib.source_remove(this._samplePending);
            } catch {
                // The source may already have been removed.
            }
            this._samplePending = 0;
        }

        for (const [object, id] of this._connections) {
            try {
                object.disconnect(id);
            } catch {
                // The object may already be destroyed.
            }
        }
        this._connections = [];

        if (this._surfaceSizeId && this._surfaceActor) {
            try {
                this._surfaceActor.disconnect(this._surfaceSizeId);
            } catch {
                // The surface may already be gone.
            }
            this._surfaceSizeId = 0;
        }
        if (this._surfaceActor) {
            for (const id of this._surfacePositionIds) {
                try {
                    this._surfaceActor.disconnect(id);
                } catch {
                    // The surface may already be gone.
                }
            }
        }
        this._surfacePositionIds = [];

        for (const actor of [this._visualContainer, this._inputActor]) {
            try {
                actor.destroy();
            } catch {
                // The surface or shell may already be destroying it.
            }
        }
        this._buttons = [];
        this._icons = [];
        this._inputButtons = [];

        if (this.onDestroyed)
            this.onDestroyed();
    }
}

export class RustDeskTitlebarController {
    enable(settings) {
        // The local titlebar-color sample uses the same async API as QQ.
        Gio._promisify(Shell.Screenshot, 'composite_to_stream');

        this._settings = settings;
        this._overlays = new Map();
        this._connections = [];
        this._settingsConnections = [];
        this._restackSource = 0;
        this._scanSource = 0;
        this._overviewActive = Main.overview.visible;

        this._stSettings = St.Settings.get();
        if (this._stSettings) {
            this._themeConnection = this._stSettings.connect(
                'notify::color-scheme', () => {
                    for (const overlay of this._overlays.values())
                        overlay.updateTheme();
                });
        }

        this._connect(global.display, 'window-created',
            (_display, window) => {
                this._trackWindow(window);
                // X11 window class/title may still be in flight when
                // window-created fires; rescan shortly after.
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
            this._settings.connect('changed::rustdesk-enabled',
                () => this._rebuildOverlays()),
            this._settings.connect('changed::rustdesk-window-classes',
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

        if (this._themeConnection && this._stSettings) {
            try {
                this._stSettings.disconnect(this._themeConnection);
            } catch {
                // The settings object may already be gone.
            }
            this._themeConnection = 0;
        }
        this._stSettings = null;

        for (const id of this._settingsConnections) {
            try {
                this._settings.disconnect(id);
            } catch {
                // The settings object may already be gone.
            }
        }
        this._settingsConnections = [];

        this._settings = null;
        this._overviewActive = false;
    }

    _connect(object, signal, callback) {
        const id = object.connect(signal, callback);
        this._connections.push([object, id]);
        return id;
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
        if (!this._settings?.get_boolean('rustdesk-enabled'))
            return;

        if (!this._isAllowedWindowType(metaWindow) ||
            !this._matchesWindowClass(metaWindow))
            return;

        try {
            const overlay = new RustDeskTitlebarOverlay(
                metaWindow, this._overviewActive);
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
            console.log(
                `${LOG_PREFIX} rustdesk attached to ` +
                `${metaWindow.get_wm_class?.() ?? 'unknown'}${rect}`);
            this._queueRestack();
        } catch (error) {
            console.error(`${LOG_PREFIX} 无法创建 RustDesk 覆盖层: ${error}`);
        }
    }

    _isAllowedWindowType(metaWindow) {
        try {
            const type = metaWindow.get_window_type();
            // Whitelist only real RustDesk application windows. Popup menus,
            // tooltips, toolbars, dialogs and other transient X11 windows
            // are excluded because they may use different titlebar layouts.
            return type === Meta.WindowType.NORMAL;
        } catch {
            // Some window types may not be available on older Meta versions.
            return true;
        }
    }

    _matchesWindowClass(metaWindow) {
        const configured = (this._settings?.get_string(
            'rustdesk-window-classes') ?? '')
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

        if (configured.length === 0)
            return names.some(name =>
                name.includes('rustdesk') || name.includes('flutter_hbb'));

        return configured.some(expected =>
            names.some(name => name === expected));
    }

    _queueRestack() {
        if (this._restackSource)
            return;

        this._restackSource = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE,
            () => {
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
