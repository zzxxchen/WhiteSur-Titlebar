# WhiteSur Titlebar

A standalone GNOME Shell extension that adds WhiteSur-style traffic-light window controls to QQ, OpenCode, Eudic, and Feishu, without modifying those applications or injecting code.

一个 GNOME Shell 扩展：为 QQ、OpenCode、Eudic 和飞书（Feishu）窗口绘制 WhiteSur 风格交通灯按钮，不修改应用、不注入任何代码。

- **QQ**：可在设置里选择把按钮放在左侧或右侧（默认左侧）。左侧按关闭、最小化、最大化/还原排列，右侧按最小化、最大化、关闭排列；另一侧 QQ 原生的标题栏按钮用同色遮罩盖住。
- **OpenCode**：保留 OpenCode（Rune 桌面端）原有标题栏背景和左侧内容，只遮罩右侧原生窗口按钮并叠放交通灯。OpenCode 的交通灯固定显示在右侧，不受 QQ 的位置设置影响。
- **Eudic**：只对 Eudic 的主窗口“欧路词典”和设置窗口“设置中心”生效；主窗口遮罩右侧原生账号按钮及最小化/最大化/关闭按钮，设置窗口只遮罩右侧原生关闭按钮，保留应用图标、标题和左侧导航等内容；交通灯固定显示在右侧，不受 QQ 的位置设置影响。
- **飞书（Feishu）**：保留飞书顶部标题栏的背景、头像和加号，遮罩右侧历史/最近按钮以及最右侧的最小化/最大化/关闭三个原生按钮并叠放交通灯。交通灯固定显示在右侧，不受 QQ 的位置设置影响。

![WhiteSur Titlebar](screenshot.png)

## 环境

- Ubuntu 26.04 / GNOME Shell 50
- QQ Linux 版（窗口类名默认匹配 `QQ`、`linuxqq`）
- OpenCode 桌面端（Rune 标题栏，标题栏高度 44px，右侧原生按钮簇宽 115px；窗口类名默认匹配 `ai.opencode.desktop`、`opencode`）
- Eudic（QtWebEngine 桌面端，标题栏高度 34px，右侧账号按钮及三个原生窗口控制按钮共宽 184px；窗口类名默认匹配 `eudic`，仅匹配标题“欧路词典”和“设置中心”）
- 飞书桌面端（标题栏高度 28px，右侧历史/最近按钮及最小化/最大化/关闭三个原生按钮共约 150px；窗口类名默认匹配 `bytedance-feishu`）
- 仅测试了 Wayland 会话；X11 理论上也可用

## 安装

- 仓库：https://github.com/zzxxchen/WhiteSur-Titlebar
- UUID：`whitesur-titlebar@zzxxchen.github.io`
- 设置 schema：`org.gnome.shell.extensions.whitesur-titlebar`

```bash
git clone https://github.com/zzxxchen/WhiteSur-Titlebar.git
cd WhiteSur-Titlebar
./install.sh
```

安装脚本会把扩展复制到用户扩展目录、编译 GSettings schema，并把 UUID 加入 `enabled-extensions`。

当前正在运行的 GNOME Shell 不会热加载新安装的扩展，所以**必须注销并重新登录一次**。重新登录后扩展会自动启用，不需要再手动打开开关。

### 从旧版 QQ / OpenCode 扩展升级

首次安装这个统一版本时，`install.sh` 会：

1. 从旧 QQ 设置路径 `/org/gnome/shell/extensions/qq-whitesur-lights/` 迁移 QQ 窗口类名和交通灯位置到新路径。
2. 从旧 OpenCode 设置路径 `/org/gnome/shell/extensions/opencode-whitesur-lights/` 迁移 OpenCode 窗口类名到 `opencode-window-classes`。
3. 禁用并移除旧的 QQ / OpenCode 扩展 UUID，启用新的 `whitesur-titlebar@zzxxchen.github.io`。
4. 保留旧 dconf 数据作为备份，不删除旧设置路径。

## 原理

### QQ

扩展通过 `Meta.Window.get_frame_rect()` 获取 QQ 窗口位置。红绿灯视觉层作为 QQ X11 surface actor 的子 actor，用 `Clutter.AlignConstraint` 对齐到 surface 的左边缘或右边缘；覆盖原生按钮的遮罩对齐到另一侧。surface 的尺寸和纹理一起变化，所以上下缩放不会闪；透明输入层仍放在 `Main.uiGroup` 中，负责拦截交通灯点击、窗口拖动和原生按钮的 hover/点击。设置中的 `controls-position`（左侧/右侧）改变后会立即重建所有 QQ 窗口的覆盖层。

标题栏颜色按窗口类型写死：主窗口、设置面板/轻量窗口、登录窗口、图片查看器分别使用不同的固定颜色。按钮在左侧时，左侧遮罩使用与标题栏相同的背景色并加宽到 256px，连 QQ 左上角的头像、昵称和“编辑个性签名”一起盖住，右侧遮罩固定覆盖窗口最右侧 150px 并盖住 QQ 原生按钮；按钮在右侧时，右侧遮罩同时承载按钮并盖住原生按钮。设置窗口左侧边栏使用透明遮罩以匹配其白色/深色边栏背景。“关于 QQ”窗口两侧遮罩完全透明，让 QQ 自己的紫色渐变背景直接透出，并且只保留关闭和最小化按钮，两个圆点沿用普通窗口的 24px 间距；按钮在左侧时，QQ 原生最小化和关闭图标露出的位置分别用从标题栏采样的同色小块盖住，遮罩其余部分仍然透明。设置面板通过 `Meta.Window.get_min_size()`（QQ 设置窗口没有最小尺寸限制，主窗口最小 820×580）和窗口标题识别；登录窗口通过 640×424 尺寸识别；“关于 QQ”窗口通过标题“关于”（兼容 `关于QQ`、`About QQ`）识别；图片查看器通过标题“图片查看器”（兼容 `Image Viewer`）识别，始终使用暗色遮罩。登录窗口不做压暗采样；“关于 QQ”窗口只采样原生最小化/关闭图标上方的背景色，不做压暗判断；其他窗口只读取 QQ 窗口自身标题栏的一小块纹理，用来判断 QQ 是否把它压暗，不截屏。

QQ 的进程、文件、签名和内存都看不到这个扩展。

### OpenCode

- **仅遮罩原生按钮**：Rune 在标题栏最右侧绘制 115px 宽的原生按钮簇。扩展给 OpenCode 窗口的 surface actor 添加一个 `Shell.GLSLEffect` 着色器，只在按钮簇内部用 OpenCode 自己的标题栏背景色（暗色主题 `#080808`、亮色主题 `#fafafa`）覆盖原生按钮的圆形底色和图标，并保持表面 alpha。标题栏其余部分——包括标签页、菜单、文字、窗口最外圈 1px 边框高光和圆角——保持 OpenCode 原始绘制，不再整条重着色形成横向标题栏。窗口最大化、全屏或平铺时，遮罩继续跟随窗口自身的矩形边缘。
- **交通灯覆盖层**：把视觉覆盖层放进目标窗口的 surface 容器 actor（Wayland 为 `MetaSurfaceContainerActorWayland`，位于真实 surface actor 之上）中，绘制三个 16px 的 WhiteSur 圆点，命中区域 24px，间距 8px，距离右边缘 14px，垂直居中于 44px 标题栏。右侧顺序按 GNOME/WhiteSur 为最小化、最大化/还原、关闭。覆盖层因此继承窗口 actor 的移动、缩放、透明度和变形动画。
- **输入层**：在 `Main.uiGroup` 中放置透明输入层，拦截被遮住的原生按钮区域；按钮负责点击、悬停和按下状态，空白区域可拖动窗口。输入层只覆盖目标窗口且会被更高层窗口遮挡的区域，不会抢走其他窗口的输入。
- **标题栏背景色**：读取当前 GTK 主题与 `color-scheme` 判断明暗，选择 OpenCode 默认标题栏背景色（暗色 `#080808`、亮色 `#fafafa`）作为原生按钮区域的遮罩色；切换主题明暗后会自动刷新所有 OpenCode 窗口。
- **窗口状态**：跟随窗口移动/缩放、工作区切换、最小化、最大化、全屏、总览、聚焦/失焦和窗口销毁；最小化/还原以及最大化/取消最大化动画期间交通灯覆盖层保持可见并随窗口动画一起移动，只暂时禁用并隐藏输入层，动画结束后恢复按钮交互。窗口刚创建时尺寸和 surface paint volume 可能仍为 0，扩展会监听 surface 的尺寸/映射变化并在几何有效后立即刷新着色器，避免首次打开时漏掉右侧原生按钮遮罩。禁用扩展时会移除着色器、覆盖层和输入层，并断开全部信号。

OpenCode 的进程、文件和内存都看不到这个扩展；扩展也不截屏、不保存图像、不发送任何数据。

### Eudic

- **窗口匹配**：只处理窗口类名匹配（默认 `eudic`）且标题完全为“欧路词典”或“设置中心”的主窗口和设置窗口；菜单、弹出菜单、提示框、工具栏等临时窗口，以及标题为 `eudic` 的弹出窗口都会被排除。
- **仅遮罩右侧原生按钮**：Eudic 自绘的标题栏高 34px。主窗口右侧原生账号按钮及最小化、最大化、关闭按钮各宽 46px，共 184px；扩展把同色遮罩贴合在窗口 X11 surface actor 的右上角，覆盖最右侧 184×34px 的区域，屏蔽账号按钮并保留应用图标、标题、前进/后退、左侧导航以及标题栏其余内容。设置窗口是固定尺寸对话框，原生标题栏只有右侧 30px 的关闭按钮，没有最小化/最大化，因此扩展只遮罩右侧 38×34px 区域并只显示关闭圆点。标题栏底色通过读取 Eudic 窗口自身标题栏的一小块空白区域确定（暗色通常为 `#313133`，亮色对应 Eudic 当前主题），不使用整屏截图，也不保存图像。
- **交通灯覆盖层**：在与 QQ 相同的 34px 标题栏内绘制 16px WhiteSur 圆点，命中区域 24px，间距 8px，垂直居中，圆点距右边缘与距上边缘相同（均为 9px）；主窗口右侧顺序为最小化、最大化/还原、关闭，设置窗口只保留关闭。遮罩和按钮作为 surface actor 的子 actor，随窗口移动、缩放和最小化/还原/最大化动画一起变化。
- **输入层**：在 `Main.uiGroup` 中放置透明输入层，拦截被遮住的 184px 原生按钮区域；按钮负责点击、悬停和按下状态，空白区域可拖动窗口，并只对高于当前窗口的遮挡区域停用输入。窗口最大化、全屏、工作区切换、总览、聚焦/失焦、横向缩放和关闭动画均有处理。

Eudic 的进程、文件和内存都看不到这个扩展；扩展也不截屏、不保存图像、不发送任何数据。

### 飞书（Feishu）

- **窗口匹配**：按窗口类名匹配，默认 `bytedance-feishu`；只处理普通窗口和对话框，排除菜单、提示框、工具栏等临时窗口。默认不会匹配 `bytedance-feishu-stable` 等辅助窗口；留空时匹配类名中包含 `feishu` 或 `lark` 的窗口。
- **遮罩右侧历史/最近按钮和原生窗口按钮**：飞书自绘标题栏高 28px，右侧历史/最近按钮以及最小化、最大化、关闭三个原生按钮（各宽 34px）位于最右侧约 150px 的区域。扩展把同色遮罩贴合在窗口 X11 surface actor 的右上角，覆盖最右侧 150×28px 的区域；头像、加号以及其他标题栏左侧内容保持不变。标题栏底色通过读取飞书窗口自身标题栏中一块空白区域的像素确定（亮色通常为 `#ecedee`，深色模式通常为 `#0a0a0a`，未采样前回退到 `#1f2022`），不使用整屏截图，也不保存图像；切换飞书或系统深色模式后会重新采样，并自动切换深色交通灯图标样式。最大化/取消最大化和最小化/还原动画期间会暂缓采样，动画结束后重新采样，避免过渡帧导致遮罩颜色错误。
- **交通灯覆盖层**：在 28px 高的标题栏内绘制 16px WhiteSur 圆点，命中区域 24px，间距 8px，垂直居中，圆点距右边缘与距上边缘相同（均为 6px）；右侧顺序为最小化、最大化/还原、关闭。遮罩和按钮作为 surface actor 的子 actor，随窗口移动、缩放和最小化/还原/最大化动画一起变化。
- **输入层**：在 `Main.uiGroup` 中放置透明输入层，拦截被遮住的 150px 区域；按钮负责点击、悬停和按下状态，空白区域可拖动窗口，并只对高于当前窗口的遮挡区域停用输入。窗口最大化、全屏、工作区切换、总览、聚焦/失焦、横向缩放和关闭动画均有处理。

飞书的进程、文件和内存都看不到这个扩展；扩展也不截屏、不保存图像、不发送任何数据。

## 设置

在“扩展”应用的设置页中包含“窗口匹配”和“按钮位置”两个标签页：

- **窗口匹配**：分别配置 QQ、OpenCode、Eudic 和飞书。
  - 可单独开关是否启用 QQ / OpenCode / Eudic / 飞书的 WhiteSur 标题栏按钮。
  - QQ 窗口类名为 `window-classes`，默认 `QQ,linuxqq`，多个类名用英文逗号分隔，不区分大小写。
  - OpenCode 窗口类名为 `opencode-window-classes`，默认 `ai.opencode.desktop,opencode`，多个类名用英文逗号分隔，不区分大小写；留空则匹配包含 `opencode` 或 `ai.opencode` 的窗口。
  - Eudic 窗口类名为 `eudic-window-classes`，默认 `eudic`，多个类名用英文逗号分隔，不区分大小写；留空则匹配包含 `eudic` 的窗口。Eudic 仅在标题为“欧路词典”或“设置中心”的窗口中生效。
  - 飞书窗口类名为 `feishu-window-classes`，默认 `bytedance-feishu`，多个类名用英文逗号分隔，不区分大小写；留空则匹配包含 `feishu` 或 `lark` 的窗口。
  - 修改窗口类名或开关后立即重建对应应用的覆盖层。
- **按钮位置**：`controls-position` 选择 QQ 的交通灯按钮在 `left` / `right`，默认 `left`。OpenCode、Eudic 和飞书固定显示在右侧，不受此设置影响。

QQ、OpenCode、Eudic 和飞书的设置键彼此独立；QQ 的按钮位置设置不会改变 OpenCode、Eudic 或飞书固定右侧的按钮布局。

## 卸载

```bash
cd WhiteSur-Titlebar
./uninstall.sh
```

## 限制

- 只适用于 GNOME Shell 50
- 它是窗口覆盖层，不是 QQ、OpenCode、Eudic 或飞书插件
- QQ 如果改变标题栏布局，可能需要更新扩展
- QQ 右侧遮罩固定覆盖窗口最右侧 150px，而原生最小化/最大化/关闭按钮约占 108px；落在该区域内的其他标题栏按钮（例如窄栏/经典模式切换，具体取决于 QQ 版本和布局）也会被遮住。区域左侧的天气/小程序等内容不会被这张遮罩隐藏
- QQ 交通灯放在左侧时会覆盖 QQ 标题栏左上角原本的文字/头像内容
- QQ 交通灯放在右侧时沿用 QQ 右侧原生按钮区域，不会覆盖左侧内容
- 已在 GNOME Shell 50.1 + QQ 3.2.31 的登录窗口上验证；登录窗口和主窗口使用同一套窗口控制区域
- OpenCode 依赖 Rune 当前 Linux 标题栏布局：顶部 44px、右侧原生按钮簇 115px
- OpenCode 只按默认暗/亮标题栏背景色（`#080808` / `#fafafa`）填充按钮遮罩；如果 OpenCode 使用自定义主题覆盖了标题栏背景 token，遮罩区域可能与周围标题栏存在轻微色差，或者使用 36px 紧凑系统 headerbar、窄/底部标题栏布局时按钮位置可能不匹配
- OpenCode 启动/加载画面或 playground 的标题栏背景可能比正式主界面略亮（如 `#121314` / `#161616`），此时按钮遮罩区域可能短暂显出背景色差；主界面加载完成后遮罩色与标题栏背景一致
- OpenCode 右侧 115px 原本是 Rune 原生按钮区域，转换后由交通灯占用
- OpenCode 着色器挂在窗口内层 surface actor 上，交通灯视觉覆盖层则位于外层 surface 容器 actor 中，因此窗口管理器的整体变形/缩放/透明度动画（如最小化/还原的 magic-lamp 变形和最大化/还原的尺寸过渡）会同时作用在已遮罩的标题栏与交通灯之上；当前开发环境为 Wayland，同时兼容 X11 surface actor
- Eudic 依赖当前 Qt 自绘标题栏布局：顶部 34px、主窗口右侧账号按钮及三个原生按钮共 184px、设置窗口右侧关闭按钮 30px。如果 Eudic 更新改变标题栏高度、按钮宽度或顺序，遮罩和交通灯位置可能需要同步调整
- Eudic 只处理标题为“欧路词典”和“设置中心”的窗口；其他标题（包括 `eudic` 弹出窗口）不会附加覆盖层
- 飞书依赖当前自绘标题栏布局：顶部 28px、右侧历史/最近按钮及最小化/最大化/关闭三个原生按钮共约 150px。如果飞书更新改变标题栏高度、按钮宽度或顺序，遮罩和交通灯位置可能需要同步调整
- 飞书默认只按 `bytedance-feishu` 匹配主窗口，`bytedance-feishu-stable` 等辅助窗口不会被默认附加覆盖层

## 许可证与署名

扩展代码和 SVG 素材均使用 MIT License，见 [LICENSE](LICENSE) 和 [NOTICE](NOTICE)。

SVG 交通灯素材来自 [vinceliuice/WhiteSur-gtk-theme](https://github.com/vinceliuice/WhiteSur-gtk-theme)（MIT License）。QQ 是腾讯的商标，本扩展与腾讯无隶属关系。OpenCode 是其各自所有者的开源项目，本扩展与 OpenCode 项目无隶属关系。Eudic 是其各自所有者的商标/产品，本扩展与 Eudic 无隶属关系。飞书（Feishu）和 Lark 是其各自所有者的商标，本扩展与字节跳动无隶属关系。
