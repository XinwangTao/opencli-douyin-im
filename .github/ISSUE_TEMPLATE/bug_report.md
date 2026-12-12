---
name: Bug 报告
about: 某条命令报错、返回空、或结果不对
title: "[bug] "
labels: bug
assignees: ''
---

## 环境

- 操作系统：
- opencli 版本（`opencli --version`）：
- Node 版本（`node --version`）：
- PowerShell 版本（`pwsh --version`）：

## 出问题的命令

```powershell
# 原样粘贴你跑的命令
```

## 期望什么

## 实际什么

## 调试输出

请先加上 `OPENCLI_DY_DEBUG=1` 再跑一遍，把输出贴进来（**贴之前删掉真实姓名 / 群名 / 视频 ID / 昵称**）：

```powershell
$env:OPENCLI_DY_DEBUG = 1
opencli douyin ...
```

```
（调试输出）
```

## 补充

- [ ] 已经 `pwsh scripts\install.ps1` 重新铺过覆盖层
- [ ] 已经串行跑（6 条命令不能并发）
- [ ] 已经试过 `opencli douyin inbox --window foreground` 拉回前台
