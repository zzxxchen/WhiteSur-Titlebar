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
// 1px divider; the rightmost three 27x27 cells are minimize, maximize and
// close, with an optional Settings gear immediately to their left. Only the
// three window-control cells are masked. The window contents have a 12px
// rounded top-right corner and the 1px border stays visible.
const TITLEBAR_TOP = 1;
const TITLEBAR_HEIGHT = 27;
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

function colorLuminance(color) {
    return 0.2126 * color[0] + 0.7152 * color[1] + 0.0722 * color[2];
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
        this._actorOffsetX = 0;
        this._actorOffsetY = 0;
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
            if (!this._isHorizontalResize(op))
                return;

            this._cancelResizeReset();
            this._resizing = true;
            this._syncGeometry();
            return;
        }

        this._clearInputState();

        if (!this._resizing)
            return;

        this._cancelResizeReset();
        this._resizeResetSource = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, 150, () => {
                this._resizeResetSource = 0;
                this._resizing = false;
                this._syncGeometry();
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
        this._layoutMaximizable = this._probeCanMaximize();
        const ordered = this._orderedButtonIndices();
        const nativeWidth = Math.max(NATIVE_CELL_WIDTH,
            Math.min(MASK_WIDTH, ordered.length * NATIVE_CELL_WIDTH));
        const width = Math.min(nativeWidth,
            Math.max(1, Math.round(rect.width) - MASK_RIGHT_INSET));
        const height = Math.min(TITLEBAR_HEIGHT,
            Math.max(1, Math.round(rect.height) - TITLEBAR_TOP));
        const extraLeft = this._resizing
            ? Math.min(RESIZE_EXTRA_LEFT, Math.max(0,
                rect.width - width - MASK_RIGHT_INSET))
            : 0;
        const maskWidth = width + extraLeft;
        const rootWidth = maskWidth + MASK_RIGHT_INSET;
        const rightMargin = Math.round((height - DOT_SIZE) / 2);

        // A native Wayland surface container's local origin matches the
        // window frame's top-left corner, so position the visual layer
        // directly from the frame size. On X11 (or the window-actor
        // fallback) subtract the actor/frame offset instead.
        const parent = this._visualContainer.get_parent();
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

        this._visualContainer.set_width(Math.max(1, rootWidth));
        this._visualContainer.set_height(height);
        this._visualContainer.set_position(
            Math.round(rect.width - rootWidth - this._actorOffsetX),
            Math.round(TITLEBAR_TOP - this._actorOffsetY));
        this._mask.set_size(Math.max(1, maskWidth), height);
        this._mask.set_position(0, 0);

        this._inputActor.set_size(Math.max(1, rootWidth), height);
        this._inputActor.set_position(
            Math.round(rect.x + rect.width - rootWidth),
            rect.y + TITLEBAR_TOP);

        const buttonY = Math.max(0,
            Math.round((height - BUTTON_SIZE) / 2));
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
        // Sample an empty patch of the flat titlebar between the 1px window
        // border and the app logo. This keeps the mask matched to RustDesk's
        // actual light/dark theme without screenshots.
        if (rect.width < SAMPLE_LEFT + SAMPLE_WIDTH + 8 ||
            rect.height < SAMPLE_TOP + SAMPLE_HEIGHT + 8)
            return;

        const sampleX = rect.x + SAMPLE_LEFT;
        const sampleY = rect.y + SAMPLE_TOP;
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
