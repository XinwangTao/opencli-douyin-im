# 贡献指南

欢迎任何能让这套适配器更稳、更可读的改动。

## 欢迎什么

- **新命令**：抖音网页端还有没覆盖的只读数据（例如粉丝列表、作品列表）。
- **DOM 修复**：平台改版后选择器失效——这是最常见的 issue，带上 `OPENCLI_DY_DEBUG=1` 的输出。
- **文档**：用法、踩坑、实测结论（本仓库最值钱的部分就是 `docs/DOM-NOTES.md` 里的事实记录）。
- **工具**：`tools/` 下的摘要 / 存档 / 基准脚本。

不接受：写入类批量操作、绕过风控、抓取他人数据。

## 目录约定（重要）

- `src\` 是**源头**。所有适配器改动只改这里。
- `~\.opencli\clis\douyin\` 是 `scripts\install.ps1` 铺出来的**部署副本**。别直接改它——下次安装会被覆盖，且改动不会进版本库。
- 从部署副本反向同步：`pwsh scripts\sync-back.ps1`。

## 开发流程

```powershell
# 1. 改 src\douyin\ 下的文件
# 2. 铺到覆盖层
pwsh scripts\install.ps1
# 3. 跑验收（8 步，串行；-Group 必填，-AwemeId 不给则该步 SKIP）
pwsh scripts\verify.ps1 -Group "<你的群名>" [-AwemeId <视频ID>]
# 4. 自测：用你自己的账号跑一遍真实命令
opencli douyin inbox --limit 5
```

## 提交前检查清单

- [ ] `node --check src\douyin\<改动文件>.js` 通过
- [ ] `opencli adapter check douyin` 通过
- [ ] `pwsh scripts\verify.ps1 -Group "<你的群名>"` 全 PASS（或全 PASS+SKIP）（`RTY` 列出现过重试要在 PR 里说明）
- [ ] 新命令必须有 `access:read`，除非它明确是写命令
- [ ] 没有提交真实姓名 / 账号 / 群名 / 视频 ID / 登录凭据
- [ ] 没有新增运行时依赖

## 风格

- 中文注释，短句，说清「为什么」而不是「做了什么」。
- 不引新依赖：适配器跑在 opencli 的浏览器上下文里，能用的只有内置能力。
- 失败要诚实：拿不满返回 `truncated=true`，不要伪造或补零。

## 报告问题

- 普通 bug / 功能请求：开 issue，用 `.github\ISSUE_TEMPLATE\` 里的模板。
- 安全问题：走 [SECURITY.md](SECURITY.md)，**不要**开 public issue。
