# Antigravity插件（Antigravity-Plugins）

适用于 **Google Antigravity Desktop**（Windows，已适配 `v2.40.0`）的两款零依赖轻量级原生风格增强插件，采用独立标记块无损叠加写入 `app.asar`，完全兼容社区简体中文汉化补丁，无需后台常驻守护进程，也不修改桌面快捷方式。

---

## 包含插件

### 1. `quota-bar/` — 底部额度与上下文极简圆环状态条
- **位置**：紧贴对话框底部「权限（自动）」按钮左侧同一行。
- **显示内容**：`5h ⭕ xx% · 总 ⭕ xx% · ⭕ xx%`（5 小时剩余额度 · 每周总额度剩余 · 当前对话上下文占用）。
- **配色规则**（仅圆环带色彩，文字保持原生灰白）：
  - **额度（`5h` / `总`）**：`> 40%` 微信绿 `#07C160`、`16% ~ 40%` 珊瑚橙 `#FC8D59`、`≤ 15%` 朱红 `#D73027`。
  - **上下文占用**：`< 70%` 深钢蓝 `#4575B4`、`70% ~ 84%` 珊瑚橙 `#FC8D59`、`≥ 85%` 朱红 `#D73027`。
- **交互**：鼠标悬停查看模型名、5h/周重置倒计时与上下文 Token 详情；单击直接联动打开/收起官方原生「上下文窗口 + 用量」弹框并刷新数据。

### 2. `sidebar-groups/` — 侧边栏自定义分组插件（Codex 风格）
- **新建分组**：在原生「自定义侧边栏」菜单底部追加 `+ 新建分组` 选项（也可通过右键对话或分组 `⋯` 菜单新建）。
- **折叠文件夹视图**：在原生对话滚动区正上方渲染与原生字体/配色一致的可折叠分组区块，支持拖拽对话移入、在分组间拖动、**拖回下方空闲区移出分组**、**拖动分组标题排序**、右键或悬停 `⋯` 重命名/删除分组。
- **官方全量对话同步**：直连 Antigravity 官方 `product.v1.ConversationService/ListConversations` 接口，精准同步全部历史对话标题、相对时间与实时运行态。
- **保留原生状态**：空闲的已分组对话收纳在对应分组区块内；正在执行中的对话继续保留在原生执行状态区，并附带所属分组小标签（分组区块内同步显示绿色呼吸状态点）。
- **本地持久化**：分组配置保存在 `~/.gemini/config/agy-sidebar-groups.json`，重启或更新客户端不丢失。

---

## 安装与卸载（Windows）

本仓库无需额外安装 Node.js，可直接调用 Antigravity 自带的 `agy-node.cmd`（或系统 `node`）：

```powershell
# 一键安装全部两个插件
& "$env:APPDATA\Antigravity\bin\agy-node.cmd" install-all.cjs

# 一键卸载全部两个插件（保留原版及简体中文补丁）
& "$env:APPDATA\Antigravity\bin\agy-node.cmd" uninstall-all.cjs
```

也可单独安装、检查或卸载某一个插件：

```powershell
# 底部额度与上下文条
& "$env:APPDATA\Antigravity\bin\agy-node.cmd" quota-bar\setup.cjs
& "$env:APPDATA\Antigravity\bin\agy-node.cmd" quota-bar\setup.cjs --check
& "$env:APPDATA\Antigravity\bin\agy-node.cmd" quota-bar\setup.cjs --uninstall

# 侧边栏分组
& "$env:APPDATA\Antigravity\bin\agy-node.cmd" sidebar-groups\setup.cjs
& "$env:APPDATA\Antigravity\bin\agy-node.cmd" sidebar-groups\setup.cjs --check
& "$env:APPDATA\Antigravity\bin\agy-node.cmd" sidebar-groups\setup.cjs --uninstall
```

安装或卸载后，重启一次 Antigravity 生效。
