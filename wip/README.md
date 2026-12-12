# wip/ — 未启用的适配器

## comment-reply.js

抖音视频评论的**回复**功能源码，**未启用**，不在安装/卸载清单里。

为什么没启用：

- 用户决定评论只做只读；
- 提交路径**从未真发验证过**（只验到 dry-run + 输入可用）。

关键技术结论（重做前必读）：

- 评论区编辑器是 **Draft.js**（不是群消息那种 Slate）。
- `execCommand('insertText')` **会双写**（模型 + native 各插一次），残留裸文本节点后 Draft 不再重渲染 —— **禁用**。
- 只能用 CDP `Input.insertText`（`page.insertText()` / `opencli browser type`）。
- 提交键无 `disabled`：空态 `display:none` + 0×0；非空 `display:block` + 36×36 + class `jfGCpJo0`。
- 评论项无 id 属性，cid 靠「昵称 + 正文」反查 DOM。

想启用：文件移回 `src/douyin/` → 加进 `scripts/_common.ps1` 的两个清单 → 真发验证一次。
