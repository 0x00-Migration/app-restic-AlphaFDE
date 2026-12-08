# Restic 备份（Dopame OS 应用）

把 restic 命令行备份工具封装成 Dopame OS 图形应用：初始化本地仓库、备份目录并实时显示进度、浏览快照与文件树、恢复单个文件，另提供快照对比、保留策略预演、完整性检查和备份计划四项增强功能。

![备份完成后的主界面](docs/screenshots/01-backup-overview.png)

- 应用 ID：`restic-backup`，入口 `index.html`，后端 `server.ts`。
- 后端不监听 TCP 端口，页面通过同源 `fetch('/api/...')` 访问；restic 以子进程运行，密码只经 `RESTIC_PASSWORD` 环境变量传递。
- 仓库注册表与任务记录保存在应用数据目录；页面“记住密码”写入 `acde:fs` 私有目录（页面侧），界面不回显明文。

## 外部程序打包

| 项目 | 内容 |
| --- | --- |
| 程序 | restic |
| 版本 | 0.20.0（stable） |
| 来源 | <https://github.com/restic/restic/releases/tag/v0.20.0> |
| 许可证 | BSD-2-Clause |
| 随包路径 | `vendor/restic/darwin-arm64/restic`、`vendor/restic/linux-amd64/restic` |
| 校验 | 下载时对照官方 `SHA256SUMS` 校验（`scripts/fetch-tools.mjs`） |
| 当前 SHA-256 | darwin-arm64 `9263cc41641f056b32a09ac133974bed8359d3310d2f42f9e9e46b19760d80bf`；linux-amd64 `c109579d3a1a4d26094bef5400ac5645fceb1043414c05f51b8fb48272001c72` |
| 版本记录 | `vendor/restic/VERSION`（版本、来源、许可证、获取方式） |
| 更新 | `bun scripts/fetch-tools.mjs --version <新版本>`，然后重新 `acdev build` |

后端用 `import.meta.dir` 定位随包二进制，按 `darwin-arm64`、`darwin-amd64`、`linux-arm64`、`linux-amd64` 选择目录，以绝对路径执行，不读取系统 PATH。`acde.config.jsonc` 的 `backend.files: ["vendor/restic"]` 会把二进制复制进构建产物（已确认出现在 `.acde/backend/vendor/restic/`）。脚本可获取四个平台的官方二进制；仓库当前只提交 macOS arm64 与 Linux amd64 两份，以控制仓库体积。

## 安全模型

- 仓库密码通过 `RESTIC_PASSWORD` 环境变量传给 restic，不出现在命令行参数、任务日志或错误信息中。
- “记住密码”默认勾选，密码写入应用的 `acde:fs` 私有存储；后端只在单次请求中接收密码，不落盘。
- 后端无 TCP 端口，只有应用页面能访问 `/api/*`。
- 凭据管理对话框只列出引用名称与备注，不显示明文；动作 `init_repo` 的 `passwordRef` 即这里的引用名称。

## 核心功能与验证步骤

以下结果来自 `acdev dev --headless` 会话中的实际操作（仓库示例为 `/tmp/restic-demo/repo`，源目录为 `/tmp/restic-demo/source`）。

### 1. 初始化备份仓库

1. 点击侧栏“新建”，填写仓库目录（必须是空目录，不存在会自动创建）、仓库名称、密码与确认密码，保持“记住密码”勾选。
2. 点击“初始化仓库”。界面显示“初始化成功，仓库 ID：7190eae0960e275d77b3774eb8ca813b228838bb367ee25e349b22023aa8b9e7”，侧栏出现仓库“项目文档备份”，状态栏显示“已保存到本机凭据”。

后端校验目录为空后执行 `restic init --json`，解析 `message_type: "initialized"` 的仓库 ID；密码少于 6 位或目录非空会以中文错误说明原因。对应动作：`init_repo`。

### 2. 备份目录并显示实时进度

1. 在“备份”页填写源目录 `/tmp/restic-demo/source`，标签 `文档,每日`。
2. 点击“开始备份”。进度条、文件数、字节数、当前文件与百分比随 `restic backup --json` 的 `status` 行实时更新；完成后显示“备份完成，快照 ID：78d97ccf7bd29ba942ca3e0183a538b4ddad53e08ea35fb86358b8973f9fffe7（5 个文件，333 B）”。

任务记录会列出每次备份的状态、开始时间与结果快照；快照 ID 同时写入仓库状态。对应动作：`backup_directory`（返回 `jobId`，由 `/api/jobs` 或 `list_snapshots` 观察完成情况）。

### 3. 快照列表与文件树浏览

1. 打开“快照”页，表格展示时间、主机、标签、文件数、大小、快照 ID 与“浏览”按钮；示例仓库有两个快照（4 文件 / 317 B、5 文件 / 333 B）。
2. 点击“浏览”进入文件树；面包屑可逐级导航，目录在前、文件在后，文件右侧有“恢复”按钮。文件树由 `restic ls --json <snapshot> [path]` 生成。

![快照列表](docs/screenshots/02-snapshots.png)

![快照文件树](docs/screenshots/03-snapshot-tree.png)

### 4. 恢复单个文件

1. 在文件树中点击“会议记录.md”的“恢复”，目标目录填 `/tmp/restic-demo/restore`。
2. 点击“开始恢复”。界面显示“恢复完成。”、恢复路径 `/tmp/restic-demo/restore/tmp/restic-demo/source/notes/会议记录.md` 与大小 `46 B（46 字节）`；restic 按 `restore --include <file> --target <dir>` 保留快照内原路径结构。

![恢复文件对话框](docs/screenshots/04-restore-dialog.png)

![恢复结果](docs/screenshots/05-restore-result.png)

对应动作：`restore_file`，返回 `restoredPath` 与实际字节数。

## 总管可操作性

- 所有可交互元素使用真实语义元素：`button`、`input`、`select`、`checkbox`、`ul/li`、`table`、`dialog`。
- 每个控件都有可见标签或 `aria-label`；导航按钮、仓库按钮、恢复/删除按钮均能用 role + 中文名称定位。
- 对话框是原生 `<dialog>`，带标题、说明、取消与确认按钮（初始化、目录选择、凭据管理、恢复文件、确认删除）。
- 加载、进行中、成功、失败状态均以文字呈现；进度条为 `role="progressbar"`，带 `aria-valuenow` 与可见百分比。
- 错误信息说明原因与下一步（如密码错误、目录非空、仓库被锁定、权限不足），并放在 `role="alert"` 元素中。
- `e2e/restic.e2e.ts` 与 `e2e/responsive.e2e.ts` 全部用 role + name 操作，覆盖四个核心功能、四个动作、四个新功能以及 390×844 移动视口。

## Actions

四个动作定义在 `acde.config.jsonc`，由页面通过 `acde:actions` 的 `handle()` 注册。动作需要应用处于运行状态（`acdev dev` 或已安装运行）。

| 名称 | 用途 | 参数 |
| --- | --- | --- |
| `init_repo` | 在空目录初始化仓库，返回 restic 仓库 ID 与应用仓库 ID | `{path, passwordRef}` |
| `backup_directory` | 启动备份任务，返回 `jobId` | `{repo, source, tags?}` |
| `list_snapshots` | 列出快照（时间、主机、标签、路径、摘要） | `{repo}` |
| `restore_file` | 恢复单个文件，返回恢复路径与字节数 | `{repo, snapshot, file, target}` |

`repo` 可填应用内仓库 ID（如 `repo-55528b304c`）或仓库路径。`init_repo` 的密码从 `passwordRef` 对应的凭据读取，需先在“凭据管理”中保存。

实测（`acdev action`，本机会话没有系统代理，因此返回 `approved: false`）：

```sh
acdev action restic-backup list_snapshots '{"repo":"repo-55528b304c"}'
```

```json
{
  "ok": true,
  "output": [
    {
      "id": "78d97ccf7bd29ba942ca3e0183a538b4ddad53e08ea35fb86358b8973f9fffe7",
      "shortId": "78d97ccf",
      "time": "2026-12-08T09:06:40.889283+08:00",
      "host": "Alpha.local",
      "tags": ["文档", "每日"],
      "paths": ["/tmp/restic-demo/source"],
      "summary": {
        "totalFilesProcessed": 5,
        "totalBytesProcessed": 333,
        "filesNew": 1,
        "dataAdded": 4282,
        "backupStart": "2026-12-08T09:06:40.889283+08:00",
        "backupEnd": "2026-12-08T09:06:41.530163+08:00"
      }
    }
  ]
}
```

```sh
acdev action restic-backup backup_directory '{"repo":"repo-55528b304c","source":"/tmp/restic-demo/source","tags":["动作"]}'
```

```json
{
  "ok": true,
  "output": {
    "jobId": "job-mxe2wwc2-3192fa",
    "repoId": "repo-55528b304c",
    "state": "running",
    "source": "/tmp/restic-demo/source"
  }
}
```

任务完成后快照为 `9969370f…`（5 个文件，333 B），可由 `list_snapshots` 再次确认。

```sh
acdev action restic-backup restore_file '{"repo":"repo-55528b304c","snapshot":"9969370faf847c2b6accf684b70e700ce07011ab723b3dbfd32e2c41c2d11566","file":"/tmp/restic-demo/source/README.md","target":"/tmp/restic-demo/action-restore"}'
```

```json
{
  "ok": true,
  "output": {
    "restoredPath": "/tmp/restic-demo/action-restore/tmp/restic-demo/source/README.md",
    "bytes": 52,
    "snapshot": "9969370faf847c2b6accf684b70e700ce07011ab723b3dbfd32e2c41c2d11566",
    "file": "/tmp/restic-demo/source/README.md",
    "target": "/tmp/restic-demo/action-restore"
  }
}
```

```sh
acdev action restic-backup init_repo '{"path":"/tmp/restic-demo/action-repo","passwordRef":"/tmp/restic-demo/action-repo"}'
```

```json
{
  "ok": true,
  "output": {
    "repoId": "58849b325eb48146ec1836ed90e26627a1df960aac1d8e08e4f748e101dcc128",
    "appRepoId": "repo-94d176e0ce",
    "path": "/private/tmp/restic-demo/action-repo",
    "label": "action-repo"
  }
}
```

## 新增功能

### 快照对比（`restic diff --json`）

进入“快照对比”，选择快照 A（较早 `eff49c71`）与快照 B（较新 `78d97ccf`），点击“比较快照”。结果给出新增/删除/修改数量、新增与删除数据量，以及逐文件变化表。实测：1 个新增（`发布.md`）、0 个删除、2 个修改（`README.md`、`会议记录.md`），新增数据 4.18 KB、删除数据 3.72 KB。

![快照对比](docs/screenshots/06-snapshot-diff.png)

### 保留策略预演与确认删除

进入“保留策略”，填写每日/每周/每月保留数（示例 1/0/0），点击“预演保留策略”，后端执行 `restic forget --dry-run --json`，界面列出将被删除的快照、原因（`超出保留策略`）与保留数量；确认后点击“执行删除（N 个快照）”，在确认对话框中再次确认才真正执行 `restic forget`。实测预演“将删除 1 个快照，保留 1 个”；端到端测试实际删除后界面提示“保留策略已执行，删除 1 个快照”。

![保留策略预演](docs/screenshots/07-retention-preview.png)

### 仓库完整性检查（`restic check --read-data-subset=5%`）

进入“完整性检查”，选择读取比例（5% / 10% / 25%），点击“开始检查”。检查作为后台任务运行，进度来自 restic 写到 stdout 的百分比行；成功后显示“检查完成：未发现错误。”，任务日志保留完整输出（含 `no errors were found`）。实测 5% 检查读取 2 个快照、1 个数据包，耗时不到 1 秒。

![完整性检查](docs/screenshots/08-integrity-check.png)

### 备份计划与未备份提醒

进入“备份计划”，勾选“启用定时备份”，选择每日/每周与执行时间（示例每日 09:00），填写源目录与提醒阈值（示例 1 天），点击“保存计划”。状态区显示最近备份、距今天数、提醒阈值与“下次计划 每日 09:00（应用打开时检查）”；“立即执行计划备份”可手动触发一次。页面每 30 秒检查计划，并在超过阈值时在“备份”页显示“备份提醒 / N 天未备份”。端到端测试把页面时钟拨到 2030-01-01，确认提醒出现。

![备份计划](docs/screenshots/09-schedule.png)

### 凭据管理

“凭据管理”对话框列出引用名称与备注，支持新增与删除；密码只写入 `acde:fs` 私有存储，列表中不显示明文。`init_repo` 动作通过引用名称读取对应密码。

![凭据管理](docs/screenshots/10-credentials.png)

## 响应式与主题

桌面 1440×900 与移动 390×844 均验证 `scrollWidth <= innerWidth` 且没有元素超出视口；移动截图由 `e2e/responsive.e2e.ts` 生成（写入系统临时目录，避免触发 dev 重载）。

| 移动端备份页 | 移动端备份结果 |
| --- | --- |
| ![移动端备份页](docs/screenshots/11-mobile-backup-390.png) | ![移动端备份结果](docs/screenshots/12-mobile-backup-result-390.png) |

| 移动端快照列表 | 桌面 1440 快照列表 |
| --- | --- |
| ![移动端快照列表](docs/screenshots/13-mobile-snapshots-390.png) | ![桌面快照列表](docs/screenshots/14-desktop-snapshots-1440.png) |

应用通过 `prefers-color-scheme` 同时支持浅色与深色主题；`acdev appearance --dark` 切换后的效果：

![深色主题](docs/screenshots/15-dark-snapshot-tree.png)

## 开发、构建与测试

```sh
export PATH="$HOME/.acdev/bin:$PATH"
bun install
acdev doctor
acdev dev --headless      # 启动会话，acdev webs / inspect / act / shot 可操作
acdev check
acdev build
acdev test
```

实测输出：

```text
$ acdev check
ok: restic-backup, app (acde.config.jsonc)
ok: macos (desktop, standalone): every required capability is there

$ acdev build
acdev: built app restic-backup into .acde (339 ms)

$ acdev test
acdev test: 4 tests in 2 files: 4 passed, 0 failed
```

测试文件：

- `e2e/restic.e2e.ts`：初始化、备份、浏览、恢复；四个动作；快照对比、保留策略（实际删除）、完整性检查、备份计划与 2030 年提醒。
- `e2e/responsive.e2e.ts`：390×844 下完成初始化与备份，校验无横向溢出，再切到 1440×900 与深色模式。

重新获取二进制：

```sh
bun scripts/fetch-tools.mjs            # 默认 0.20.0，下载四个平台并校验 SHA256SUMS
bun scripts/fetch-tools.mjs --version 0.21.0
```

## 目录结构

```text
acde.config.jsonc        应用配置、能力与四个动作
index.html               页面骨架、导航与五个对话框
server.ts                后端：restic 子进程、仓库注册表、任务与 /api 路由
src/main.js              界面渲染、轮询、计划调度与交互
src/actions.js           acde:actions 的四个处理器
src/credentials.js       acde:fs 私有凭据存取（含会话内缓存）
src/api.js               /api 请求封装与错误信息
src/format.js            字节、时间、时长格式化
src/styles.css           浅色/深色主题与响应式布局
vendor/restic/           随包二进制与 VERSION
scripts/fetch-tools.mjs  下载、校验并解压 restic
e2e/                     端到端测试
docs/screenshots/        README 引用的截图
```

## 已知限制

- 备份计划由页面在应用窗口打开时调度，关闭应用后不会后台执行；没有系统级守护进程。
- 仓库仅支持本地文件系统路径；未提供 SFTP、S3、REST 等远端后端配置界面。
- 恢复功能面向单个文件（`restore --include`），不提供整快照恢复或多选恢复。
- 随包二进制只覆盖 macOS arm64 与 Linux amd64；其他平台需运行 `bun scripts/fetch-tools.mjs` 获取（脚本支持 darwin-amd64 与 linux-arm64）。
- 密码保存在应用私有文件中，未接入系统钥匙串；同一用户的其他应用无法读取，但本机同一用户可访问该应用数据目录。
- 仓库被其他 restic 进程锁定时会提示锁定错误，界面不提供强制解锁按钮。
- 快照只通过保留策略删除，不提供逐条手动删除。
