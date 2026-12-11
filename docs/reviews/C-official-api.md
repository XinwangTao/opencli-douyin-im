# 抖音官方 API 能否读私信 / 群消息

> 核实时间：2026-12-11。判定一句话：**官方没有「读取历史消息」的能力**，只有「发送/撤回 + webhook 实时推送 + 群管理」三类。

## 一、结论（a / b / c）

- **a) 私信（1v1）读取：不支持。** 私信侧 OpenAPI 只有发送、查询已授权用户、撤回；读取只有 webhook 事件推送（`im.direct_message`），**没有会话列表、没有历史消息查询接口**。[能力矩阵（原文已抓取）](https://developer.open-douyin.com/docs/resource/zh-CN/mini-app/develop/tutorial/open-capabilities/management/private-domain/private-and-group-message)
- **b) 群聊 / 粉丝群 读取：不支持。** 群侧 API 全是管理类：查询群信息、建群、群公告与进群问候语、入群申请审核、建群额度、群消息**发送/撤回**。`/im/group/fans/list/` 是「粉丝群列表」，不是消息列表。[同上](https://developer.open-douyin.com/docs/resource/zh-CN/mini-app/develop/tutorial/open-capabilities/management/private-domain/private-and-group-message)
- **c) 只能被动推送 + 主动发送，不能主动拉取。** webhook 只投递**订阅之后**产生的新事件，平台不提供历史回补。[群消息 Webhook](https://developer.open-douyin.com/docs/resource/zh-CN/mini-app/develop/server/instant-message/group-chat/group-message/group.fans.webhook)
- **最关键的判断：拉取「某个 PCB 群的完整历史消息」——任何官方路径都做不到。** 而且即使走 webhook，前提是该粉丝群由**你自己的**小程序/企业号创建；你只是普通成员的外部群，连 webhook 都没有。

## 二、能力清单（小程序私信群聊能力全表，原文核对）

| 能力 | 类型 | scope / 接口 | 权限前提 |
| --- | --- | --- | --- |
| 发送私信 | OpenAPI | `im.direct_message` | 小程序 + 关联抖音号申请「小程序发送私信」 |
| 查询授权主动私信用户 | OpenAPI | `im.direct_message` | 同上 |
| 私信撤回 | OpenAPI | `im.recall_message` | 同上 |
| 接收私信 / 进会话页 | Webhook | `im.direct_message` | 订阅事件 + 同上能力 |
| 查询群信息 / 建群 / 群公告 / 入群审核 / 建群额度 | OpenAPI | `im.group_fans.create_list` | 申请「粉丝群管理」 |
| 群消息发送 / 撤回 | OpenAPI | `im.group_message` / `im.recall_message` | 申请「小程序发送群消息」 |
| 群消息接收 | Webhook | `im.group_message` | 订阅群消息事件 |
| 引导卡片模板 CRUD / 图片上传 | OpenAPI | `im.microapp_card` / `tool.image.upload` | — |

> 全表无「读取 / 列表 / 历史 / 会话」类条目。出处同上链接。

企业号（dop）侧同样是写多读无：`发私信给用户`（scope `enterprise.im`，需申请权限 + 用户授权，**暂不支持群聊**）与 `接收私信事件`（webhook）。[发私信](https://open.douyin.com/platform/resource/docs/openapi/enterprise-open-ability/message-management-enterprise/message-to-user/)｜[接收事件](https://open.douyin.com/platform/resource/docs/openapi/enterprise-open-ability/message-management-enterprise/accept-message-event/)

## 三、门槛与限制

1. **主体决定有没有资格（最重要）。** 2025-04-13 公告：移动应用 / 网站应用的私信群聊能力**停止新增开通，并回收存量权限**——这类主体已彻底无路。[公告 300](https://developer.open-douyin.com/announcement/300)（仅得搜索摘要，见「未验证」）
2. 现存两类可行主体：**小程序**（私信群聊能力仍在）、**企业号/蓝V**（`enterprise.im`）。
3. **都要申请，不是默认开放**：开发者后台 → 设置 → 关联设置 → 抖音号管理，为小程序经营者申请对应能力，审核通过才有 scope。
4. **主动私信受限**：只能代替已绑定的「企业机构账号」发送，且对象必须先完成主动私信授权（button 组件），有发送条数上限。
5. **群聊受限**：只能管自己创建的粉丝群，建群有额度（`/im/group/count/`）；别人建的群无任何权限。
6. **webhook 天然无历史**：订阅生效前的消息不存在补推机制。

## 四、官方 SDK 覆盖情况（实测）

- 官方 Node SDK `@open-dy/open_api_sdk` v1.1.3：全量枚举 `/im/` 共 **15 个端点**，均为 send/recall/群管理/授权/卡片，**无一条读取消息**（`/im/send/msg/`、`/im/send/msg/group/`、`/im/recall/msg/`、`/im/group/fans/list/` 等）。[npm](https://www.npmjs.com/package/@open-dy/open_api_sdk)（包未声明 repository/author，「官方」依据 `@open-dy` scope 与全量 API 覆盖推断）
- 第三方：npm `douyin-sdk`、`@unservice/douyin-sdk`；PyPI **无** `douyin-open-api`（404）。GitHub 上的 douyin-mcp / douyin.ts 多依赖网页协议逆向——**不建议**，违反协议且有封号风险。
- 结论：换 SDK 不解决问题，缺的是平台能力本身，不是封装。

## 五、合规替代方案（按代价排序）

| 方案 | 能拿到什么 | 代价 |
| --- | --- | --- |
| 客服工作台（飞鸽）内人工查看 | 私信会话可见（是否支持批量导出**未验证**） | 纯人工，无法结构化 |
| 走 webhook 从今天起自建入库 | 订阅后的新消息，可按需结构化 | 拿不到历史；需服务端与公网回调 |
| 把群成员引到自有渠道（表单/小程序/企微） | 从源头采集全量 | 需运营动作，转化有损耗，历史仍缺 |
| 服务商（ISV）代运营后台 | 仍是同一套发送/webhook 权限 | 花钱，且读不到群历史 |
| 官方数据合作 / BD | 理论唯一全量路径 | 门槛极高，周期长 |

## 六、未验证 / 限制说明

- 公告 300 与 `open.douyin.com` 企业号文档：原文页 `ECONNRESET`（`developer`/`open` 域在本机不可直连），结论依据搜索引擎索引摘要，措辞已按摘要引用。
- 「移动/网站应用已回收」是对该公告的直读，未逐个存量应用核实。
- 客服工作台导出能力未验证。
