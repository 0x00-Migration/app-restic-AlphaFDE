# Restic 备份（Dopame OS 应用）

把 restic 命令行备份工具封装成 Dopame OS 图形应用：在应用内初始化本地备份仓库、备份目录并实时查看进度、浏览快照文件树、恢复单个文件，并提供快照对比、保留策略预演、仓库完整性检查、备份计划四项增强功能。

> 当前状态：开发中的早期骨架（已提交 checkpoint）。功能清单与验证结果将在完成实现后更新，README 最终版本与实际行为一致。

## 外部程序打包

| 项目 | 内容 |
| --- | --- |
| 程序 | restic |
| 版本 | 0.20.0（stable） |
| 来源 | <https://github.com/restic/restic/releases/tag/v0.20.0> |
| 许可证 | BSD-2-Clause |
| 存放路径 | `vendor/restic/darwin-arm64/restic`、`vendor/restic/linux-amd64/restic` |
| 校验 | 下载时按官方 `SHA256SUMS` 校验，见 `scripts/fetch-tools.mjs` |
| 更新 | `bun scripts/fetch-tools.mjs --version <新版本>`，然后重新构建 |

后端通过 `import.meta.dir` 定位随包二进制并用绝对路径调用，不依赖系统 PATH。其他平台（darwin-amd64、linux-arm64）可用同一脚本获取；脚本列出的四个平台都会下载并校验。

## 核心功能

1. 初始化仓库：选择空目录、输入仓库密码，调用 `restic init`，成功后显示仓库 ID。
2. 备份目录：选择源目录与仓库，执行 `restic backup --json`，实时解析文件数、字节数、当前文件和百分比，完成后显示快照 ID。
3. 快照浏览：列出快照（时间、主机、标签、文件数、大小），点进快照用 `restic ls --json` 浏览目录树。
4. 恢复文件：选择快照内文件与目标目录，执行 `restic restore --include`，完成后显示恢复路径和大小。

（验证步骤在实现完成后补充实测结果。）

## 总管可操作的 UI

所有可交互元素使用真实语义元素（`button`、`input`、`select`、`dialog`、`ul/li`、`table`），带可见文字或 `aria-label`，可用 role+name 定位。

## Actions

| 名称 | 用途 | 参数 |
| --- | --- | --- |
| `init_repo` | 初始化仓库 | `{path, passwordRef}` |
| `backup_directory` | 启动备份任务 | `{repo, source, tags?}` |
| `list_snapshots` | 列出快照 | `{repo}` |
| `restore_file` | 恢复单个文件 | `{repo, snapshot, file, target}` |

调用示例（实现完成后补充实测输出）：

```sh
acdev action restic-backup list_snapshots '{"repo":"repo-xxxxxxxx"}'
```

## 新功能

1. 快照差异对比（`restic diff --json`）
2. 保留策略预演（`restic forget --dry-run`，确认后执行）
3. 仓库完整性检查（`restic check --read-data-subset=5%`）
4. 备份计划与提醒（每日/每周计划、超过 N 天未备份提醒）

## 开发

```sh
export PATH="$HOME/.acdev/bin:$PATH"
bun install
bun scripts/fetch-tools.mjs   # 可选：重新获取 restic
acdev doctor
acdev dev --headless
acdev check
acdev build
acdev test
```

## 已知限制

- 目前随包二进制覆盖 macOS arm64 与 Linux amd64；其他平台运行 `bun scripts/fetch-tools.mjs` 获取。
- 备份计划依赖应用窗口打开时由页面侧调度（尚未实现）。
