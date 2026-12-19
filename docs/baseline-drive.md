# 估值基准报告从 Google Drive 按需读取

实现记录 · 2026-12-17

过去需要先把报告复制到 `stocks/`。现在管理员把符合命名规则的基准 JSON 发布到指定云盘目录，Shi 在咨询需要时自动查找并验证。原有手工报告仍然有效。**如果云端和本地都没有合格报告，咨询继续使用 WeStock 资料，保留基线缺口。**

## 1. 为什么由内层 Pi 触发

外层终端收到「雷赛智能贵不贵」时，尚未确认证券代码。内层 Pi 完成标的核定后，已经知道本轮是查价还是决策、哪些股票是主标的、是否受历史时点限制。把触发点放在这里，能避免下载同名股票、对照标的或无关场景的报告。钉钉和飞书也能复用这条路径。

| 层次 | 职责与代码入口 |
| --- | --- |
| 入口 | [Pi 终端](../.pi/extensions/shi-cli.ts)、[单次 CLI](../src/main.ts)、[飞书和钉钉](../src/im/handler.ts) 都传入 `baseline: "auto"` |
| 咨询宿主 | [consult.ts](../src/agent/consult.ts) 创建本轮读取器并注入扩展。直接使用 SDK 时可传 `"auto"`、自定义读取器，或省略参数保持独立模式 |
| 内层扩展 | [extension.ts](../src/agent/extension.ts) 通过 [PublishedBaselineReader](../src/agent/evidence.ts) 的 `readPublished(code, asOf, signal)` 读取已发布摘要 |
| TypeScript 读取器 | [baseline-drive.ts](../src/agent/baseline-drive.ts) 负责代码匹配、择新、并发、超时和缓存。[baseline.ts](../src/agent/baseline.ts) 统一校验本地与云端内容并生成摘要 |
| Python 适配器 | [download_valuation_reports.py](../scripts/download_valuation_reports.py) 处理 OAuth、列目录和下载。保留原有交互查询、手工下载和 rclone 模式 |

## 2. 一次咨询的调用顺序

以「雷赛智能现在贵不贵」为例。首次咨询时即使没有 `stocks/002979.SZ/`，也能进入云盘查询。

```mermaid
sequenceDiagram
    participant PI as 内层 Pi
    participant EX as extension.ts
    participant BL as 基线读取器
    participant PY as Python 脚本
    participant GD as Google Drive
    participant WS as WeStock
    PI->>EX: tunmeng_plan 核定 sz002979 和决策场景
    par 估值基线
        EX->>BL: readPublished 传入代码和本轮北京时间日期
        BL->>BL: 校验手工报告及磁盘缓存
        opt 允许联网且需要查询
            opt 索引缺失或过期
                BL->>PY: --baseline-index
                PY->>GD: 分页查询指定目录
                GD-->>PY: 文件元数据
                PY-->>BL: JSON 索引
            end
            BL->>BL: 按完整证券代码筛选并排序
            opt 存在需要下载的候选
                BL->>PY: --baseline-file ID
                PY->>GD: 复查归属和大小，下载单份 JSON
                GD-->>PY: 报告内容
                PY-->>BL: 原始 JSON
                BL->>BL: 校验通过后原子写入缓存
            end
        end
        BL-->>EX: 合格摘要或基线缺口
    and 市场资料
        EX->>WS: 按场景查询报价与基本面
        WS-->>EX: 本轮市场证据
    end
    EX-->>PI: 基线 B 行、市场 E 行及资料缺口
    PI->>EX: tunmeng_submit 提交带引用的答复
    EX->>EX: 校验事实、时点、币种和引用
```

- **普通决策**由 `planBaseline()` 读取已核定的主标的。单独列在 `benchmarks` 的参照证券不会触发下载。明确要求事后回看的决策可使用本轮可用资料。
- **经营假设复核**若需根据报告的触发条件选择财报查询，会先等基线结果，再确定取证范围。
- **现金流追问**由 `tryFollowup()` 在启动模型前尝试读取上轮唯一已确认标的。缺少可用核验条件时回到常规咨询。
- **跳过读取**的场景包括纯查价、单纯走势解读、指定日行情、严格冻结判断和直接回看已保存的依据。港美股等非 A 股只查本地。

## 3. TypeScript 怎样调用 Python

[进程执行器](../src/core/exec.ts) 使用 Node.js `spawn()` 直接运行原脚本。自动流程走 Google Drive API，命令和文件 ID 由宿主提供。模型没有新增云盘、Shell 或文件读取工具。

| 脚本参数 | 标准输出 | 调用时机 |
| --- | --- | --- |
| `--baseline-index` | JSON 数组，每项含 `id`、`name`、`modified`、`md5` | 进程首次需要索引或索引到期 |
| `--baseline-file <ID>` | 单份基准 JSON 的原始内容 | 选出需要核验的候选后 |

索引只收录指定目录下直接存放、符合命名规则且大小在 1 字节至 1 MiB 的基准 JSON。下载前再次确认文件仍在该目录中、未进回收站且类型和大小合格。咨询流程不下载 Markdown。两个接口均禁止交互登录，允许刷新已有令牌。非零退出码由宿主处理，脚本诊断、授权信息和报告全文不会传给模型。

## 4. 怎样选出最终版本

```text
stocks/
  002979.SZ/
    VALUATION_BASELINE-雷赛智能-002979.SZ-2026-12-15.json       手工发布
    drive/
      VALUATION_BASELINE-雷赛智能-002979.SZ-2026-12-16.json     自动缓存
```

1. 每轮扫描本地两个位置，合并 `002979.SZ` 和 `sz002979` 等价目录中的候选。按估值日倒序校验，同日优先手工版。已有本轮当日有效手工版时直接使用。
2. 对已启用云盘的沪深京 A 股，按完整证券代码和交易所筛选索引。按估值日、云端修改时间倒序尝试。跳过未来日期，遇到早于本地有效版本的候选即停止。
3. 同日手工版优先。自动缓存与云端同日文件的 MD5 相同时复用本地内容，发生变化则重新下载。云盘提供 MD5 时还会核对下载内容。
4. 统一检查文件名与正文的代码和估值日、`asOf` 日期前缀、版本、币种、情景区间及核验项等。日期须满足 `date ≤ imported ≤ 本轮北京时间日期`。下载日期不替代报告的发布日期。
5. 合格后用 [saveText()](../src/core/storage.ts) 先写临时文件，再原子替换自动缓存。扩展将摘要索引成 `B1.1` 等证据行。是否进入最终答复还取决于模型选用和[引用校验](../src/agent/structured-reply.ts)。

**索引与报告分开缓存。** 索引保存在各进程内存中，默认 10 分钟后按需刷新。单次 CLI 每次启动新进程。报告保存在磁盘上，重启后仍可使用。停用联网或删除云端文件不会自动撤下本地副本。需要撤回报告时还应检查手工目录和自动缓存。

## 5. 缺失、失败与审计

在 `_workspace/archive/<run-id>/audit.jsonl` 查找 `baseline_read`。其中 `source` 表示读取来源，可能为 `manual`、`cache`、`drive` 或 `none`。`status` 记录处理结果，`durationMs` 记录耗时。排查时应一起查看这些字段。

| 场景 | 处理结果 | 常见状态 |
| --- | --- | --- |
| 云端无匹配报告，本地有合格版本 | 沿用手工版或磁盘缓存 | `current` |
| 两边都没有适用报告 | 不建空目录，不生成估值区间，继续市场取证 | `missing` |
| 最新报告损坏、错股、尚未发布或已移走 | 在预算内继续尝试上一版，再回退本地 | `invalid` 或 `unavailable`，若成功下载旧版则为 `updated` |
| 云盘关闭、无令牌、非 A 股或当日手工版已满足要求 | 仅使用本地读取结果 | `local_only` |
| 授权刷新失败、网络错误或超时 | 有本地版本则沿用，否则保留缺口 | `unavailable` 或 `timeout` |
| 下载和校验成功 | 返回摘要，写入自动缓存。写盘失败时本轮仍可使用 | `updated` 或 `cache_error` |
| 调用方中途取消 | 结束该调用方的等待，保留其他调用方仍需要的请求 | `cancelled` |

同进程合并相同的在途请求，最多并发 4 个云盘子进程。单股云盘读取共用 8 秒预算。未被取消的索引请求失败后退避 30 秒。正常索引中缺少某只股票时，新上传的报告会在索引到期后的下一次相关咨询中被发现。

## 6. 部署与回归

首次授权、Python 依赖和配置见 [README](../README.md#首次连接-google-drive) 与 [配置示例](../config.example.json)。已有有效的 `scripts/token.json` 时默认启用。部署新代码或修改配置后重启相关进程。仅新增报告无需重启。

| 配置项 | 默认行为 |
| --- | --- |
| `baseline.drive` | 设为 `false` 关闭联网，保留本地读取 |
| `baseline.python` | 使用 `python`，可指定解释器绝对路径 |
| `baseline.folder_id` | 优先使用配置值，其次为 `GDRIVE_FOLDER_ID`，最后使用脚本原目录 |
| `baseline.refresh_minutes` | 默认 10 分钟，设为 0 每次检查索引 |

在项目根目录运行以下命令。`doctor` 对云盘只检查配置与令牌文件是否存在，`--list` 会实际连接云盘，首次使用可能打开授权页面。

```powershell
npm run doctor
python scripts/download_valuation_reports.py --list
npm run check
python -B -m unittest discover -s test -p "test_*.py" -v
```

本次实现验证通过 79 项 Node.js 测试、TypeScript 类型检查和 3 项 Python 测试。专项用例见 [云盘读取与回退](../test/baseline-drive.test.ts)、[基线校验](../test/baseline.test.ts) 和 [Python 适配器](../test/test_download_valuation_reports.py)。

实际云盘验证时索引包含 370 份基准 JSON，覆盖 367 只股票。使用临时目录验证雷赛智能和美格智能的下载，并用雷赛智能跑通 `tunmeng_plan` 到 `tunmeng_submit` 的证据校验。一次实测首次读取约 4.4 秒，同进程再次读取约 1 毫秒。该次验证使用离线行情替身，未测试真实聊天平台投递。
