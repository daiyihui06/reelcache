# Reelcache · 可视化剪辑流水线

把"一口气跑完的剪辑脚本"拆成**看得见每一步**的流水线：每个阶段一张卡片，能看输入、参数、实时日志和产物预览；对哪一步不满意就只重跑这一步和它的下游，其余阶段直接命中内容寻址缓存。

本机网页只监听 `127.0.0.1`，只用 Python 标准库 + 现有 `ffmpeg` / `edge-tts`，无常驻数据库、不联网（TTS 合成除外）、不需要 Node 构建。

![首页](docs/screenshots/home.png)

| 配音合成（可试听 + 可改旁白） | 字幕对齐（可逐条编辑 + 人工锁定） |
| --- | --- |
| ![配音合成](docs/screenshots/tts.png) | ![字幕对齐](docs/screenshots/subtitle.png) |
| **单段渲染（可预览 + 时长/倍率/策略明细）** | **拼接成片（版本管理 + 回滚）** |
| ![单段渲染](docs/screenshots/render.png) | ![拼接成片](docs/screenshots/assemble.png) |

---

## 1. 流水线结构

采用「段级 4 步 + 全局 1 步」：每段录屏（`seg1..seg6`）独立走前 4 步，最后一步统一拼接。

```mermaid
flowchart LR
  subgraph S["每段独立（seg1 … seg6）"]
    A["1 素材分段<br/>ingest"] --> D["4 单段渲染<br/>render_clip"]
    B["2 配音合成<br/>tts"] --> C["3 字幕对齐<br/>subtitle"] --> D
  end
  D --> E["5 拼接成片<br/>assemble"]
```

| # | 阶段 | 输入 | 关键参数 | 产物 |
| --- | --- | --- | --- | --- |
| 1 | `ingest` 素材分段 | 原始录屏 | 素材路径 | `meta.json`（时长/分辨率/帧率/内容哈希） |
| 2 | `tts` 配音合成 | 旁白文本（无文件输入） | 旁白文本、音色、语速、段落停顿 | `voice.mp3`、`words.json`（词级时间戳） |
| 3 | `subtitle` 字幕对齐 | 词级时间戳 | 每条字数、提前/延后、间隔、最短时长 | `subtitles/<段>.json`（可编辑）、`.srt` |
| 4 | `render_clip` 单段渲染 | 录屏 + 配音 + 字幕 | 裁剪起止、速度、配音延后、**时长策略**、字幕样式、配音音量 | `clip.mp4`（带字幕/配音 1080p30）、`subs.ass` |
| 5 | `assemble` 拼接成片 | 各段 `clip.mp4` + 片头片尾图（+ BGM） | 段顺序、片头片尾、BGM、响度、文件名 | `out/versions/<版本>/final.mp4`（版本化保存） |

### 显式「时长策略」

画面（裁剪 + 变速后）短于配音结束时，**不允许隐式决定**，必须按下述策略之一处理，策略与是否生效会写进日志和阶段信息：

| 值 | 含义 |
| --- | --- |
| `extend_video`（默认） | 定格最后一帧，把画面拉长到配音结束 |
| `speed_match` | 自动放慢画面到与配音同长；需要低于 `min_auto_factor` 时退回 `extend_video` 并警告 |
| `truncate_voice` | 把配音截到画面结束（日志明确警告截掉多少秒） |
| `pad_silence` | 不拉长画面，配音随画面结束 |

画面比配音长时总是自动补静音（自然行为，无需选择）。

---

## 2. 快速开始

**环境要求**：Python 3.10+；`ffmpeg` / `ffprobe` 在 `PATH` 中；配音需要 `pip install edge-tts` 且能访问网络。Windows / macOS / Linux 均可，Windows 下会自动复制系统微软雅黑字体到工程 `assets/fonts/` 供字幕烧录（其他系统请自备中文字体并保证 libass 能找到）。

```bash
# 1) 进入仓库
cd reelcache

# 2) （可选）没有真实录屏时生成 6 段占位素材 + 片头片尾占位图
python scripts/make_demo_media.py

# 3) 启动本机审阅台（自动打开浏览器；仅监听 127.0.0.1）
python run.py --project projects/demo
# → http://127.0.0.1:8765/
```

Windows 也可以直接双击 `start.bat`。

- 首次打开：点击右上角 **「运行全部过期」**，按拓扑顺序生成全部阶段产物与第一版成片。
- 仓库**不包含**真实录屏、片头片尾图、缓存与成片（见 `.gitignore`）；`projects/demo/sources/` 与 `assets/` 需要自行放入素材（`make_demo_media.py` 可生成可跑通全流程的占位素材）。本仓库的 README 截图来自放入真实录屏后的运行结果。
- 端口默认 `8765`，被占用会自动尝试后续端口；也可 `python run.py --project projects/demo --port 9000 --no-browser`。

> 预览视频/音频走 `/files/<相对路径>?v=<内容哈希>`，支持 HTTP Range（可拖动进度条）；URL 带内容哈希，避免浏览器缓存旧产物。

---

## 3. 核心机制

### 3.1 内容寻址缓存

每个（阶段, 分段）产物的缓存键：

```
key = sha256( 阶段实现哈希 + 显式参数 + 上游阶段键 + 上游产物内容哈希 + 环境指纹 )
```

- **阶段实现哈希**：`pipeline/stages/<id>.py` 文件内容 + 注册表里的 `version`（改代码自动失效，或手动 bump version）。
- **环境指纹**：`ffmpeg -version` 首行、Python 版本、`edge-tts` 版本、字幕字体文件指纹（大小 + mtime）。
- 数值参数在哈希前做规范化（`1` 与 `1.0` 等价、浮点保留 6 位），避免 JSON 往返造成键漂移。
- 产物存放在 `cache/<stage>/<seg>/<key前16位>/`，**先写 `.tmp-<key>-<pid>/` 临时目录，成功后 `os.replace` 原子替换**，不会留下半成品或脏缓存。
- 同一 `key` 已存在时直接复用，界面标「缓存命中」并不重跑。

### 3.2 过期传播

- 改某段参数 → 该阶段 key 变化 → 依赖它的下游 key 全部变化 → 卡片显示 **已过期**；上游与其他分段不受影响。
- 改字幕文件（编辑字幕条）→ 字幕阶段本身仍是「完成」，但下游 `render_clip` 与 `assemble` 因上游产物哈希变化立即 **已过期**。
- 「只重跑这一步」只执行当前阶段；「从这一步往后重跑」只执行当前阶段 + 已过期的下游；右上角「运行全部过期」按拓扑顺序补齐所有过期/未运行/失败项。已是最新的阶段只记录「缓存命中」，不重算。

### 3.3 人工字幕锁定（`user_override`）

- `subtitles/<段>.json` 是工程文件（可 Git 管理），每条字幕含 `start / end / text / locked`。
- 在页面改动任一字幕条的文本或时间并保存 → 该条 **自动标记 `locked=true`**（人工锁定）。
- 后续重跑「字幕对齐」（包括上游配音变化、强制「按配音重新对齐」）时：锁定条原样保留，未锁定条按新词级时间戳重算；与锁定条时间重叠的新字幕会被跳过并写入日志。
- 取消勾选「锁定」并保存即可解锁，下次重新对齐时按配音重算。

### 3.4 版本管理

- 每次 `assemble` 参数或上游变化时生成新版本：`out/versions/<版本>/final.mp4` + `meta.json`（含当次完整参数快照与改动摘要）。
- 改动摘要对比"当前成片版本"与本次参数，例如「段2 · 单段渲染 · 字幕字号」「段2 · 配音合成 · 旁白文本」。
- 顶部播放器可切换预览任意历史版本；「设为当前」即回滚（后续再导出可恢复）。参数完全一致时重新拼接直接复用已有版本（缓存命中），不会堆积重复版本。

### 3.5 失败处理

- 阶段失败时卡片变红，显示**报错原文**、失败阶段/分段与输入清单；日志落盘 `logs/items/<stage>__<seg>.log`。
- 旧产物目录不动、不被覆盖：失败项记录 `lastOk` 引用，页面仍可预览上一次成功的产物并标注「产物为上次结果」。

---

## 4. 工程目录（声明式，可被 Git 管理）

```
reelcache/
├── run.py                      # 本机审阅台 HTTP 服务（标准库，仅 127.0.0.1）
├── start.bat                   # Windows 一键启动
├── pipeline/
│   ├── registry.py             # 阶段注册表：阶段列表/依赖/参数表单描述（页面按它渲染）
│   ├── engine.py               # 缓存键计算 / 过期判定 / 工程状态（服务与执行器共用）
│   ├── executor.py             # 子进程执行器：拓扑执行、原子落盘、日志与任务状态文件
│   ├── util.py                 # 哈希、规范化、原子写入、ffmpeg 封装、字体指纹
│   └── stages/                 # 每阶段一个独立模块：ingest / tts / subtitle / render_clip / assemble
├── web/                        # 原生 JS/CSS 审阅台（无构建步骤）
├── scripts/make_demo_media.py  # 生成占位素材（可选）
├── tests/test_units.py         # 单元测试（14 项）
└── projects/demo/              # 演示工程
    ├── params.json             # 所有显式参数（可提交 Git）
    ├── manifest.json           # 每阶段已执行 key、产物元数据、版本列表（可提交 Git）
    ├── subtitles/              # 可编辑字幕（JSON + SRT，可提交 Git）
    ├── sources/                # 录屏素材（.gitignore）
    ├── assets/                 # 片头片尾图/BGM/字体（.gitignore）
    ├── cache/<stage>/<seg>/    # 内容寻址缓存（.gitignore）
    ├── out/versions/<版本>/    # 成片版本（.gitignore）
    ├── logs/                   # jobs/<job>.log、items/<stage>__<seg>.log（.gitignore）
    └── jobs/current.json       # 当前任务状态（执行器写，HTTP 只读）
```

---

## 5. 模块接口（为以后改进留口）

### 5.1 阶段模块统一接口

每个阶段是 `pipeline/stages/<id>.py`，只暴露一个函数：

```python
def run(ctx, params: dict, inputs: dict) -> dict:
    """params: 本阶段显式参数（来自 params.json）
       inputs: 上游产物绝对路径（由 engine.stage_input_paths 解析）
       产物写入 ctx.workdir（由执行器原子移动到 cache/… 或工程目录）
       返回 {"meta": {...}}（确定性元数据，会写入 manifest 供页面展示）"""
```

`ctx`（`StageContext`）提供：`ctx.project`（Project）、`ctx.segment`、`ctx.stage`、`ctx.workdir`、`ctx.log(msg)`、`ctx.rel(path)`。

执行约定：
- 缓存阶段（`ingest` / `tts` / `render_clip`）的 `ctx.workdir` 内容整体成为产物，执行器追加 `result.json` 后原子替换到 `cache/<stage>/<seg>/<key16>/`。
- `subtitle` 阶段的 `ctx.workdir` 里写 `subtitles.json` / `subtitles.srt`，执行器原子替换到 `subtitles/<seg>.json|.srt`。
- `assemble` 阶段写 `final.mp4`，执行器创建 `out/versions/<版本>/` 并更新 manifest 的版本列表与 `latest`。

### 5.2 阶段注册表（`pipeline/registry.py`）

每个阶段登记：`id / index / name / scope(segment|global) / depends / version / description / params(表单 schema) / outputs`。页面**完全按注册表渲染**（阶段卡片、分段 chips、参数表单、输入/产物区都由 `stages[]` 数据驱动），不写死阶段列表；`params.json` 里 `render_clip` 使用短键 `render`（`params_key`）。

**新增阶段**：写 `pipeline/stages/<new>.py` 实现 `run(ctx, params, inputs)` → 在 `STAGE_ORDER` 与 `STAGES` 注册 → 在 `engine.compute_states()` 加该阶段的 key 计算与输入解析（`stage_input_paths`）→ 在 `engine.downstream_items()` / `executor.downstream_items()` 补上下游关系 → 在 `web/app.js` 的 `sectionArtifacts()` 加产物预览（可选，不加则显示为无预览）。其他阶段无需改动。

**替换引擎**（如换 TTS/字幕样式）：只改对应 `stages/<id>.py`（必要时 bump `version`），其余模块不动。

### 5.3 params.json 结构（节选）

```json
{
  "meta": { "title": "NFT 数字藏品平台演示", "resolution": "1920x1080", "fps": 30 },
  "segments": {
    "seg2": {
      "label": "段2 创作者铸造+管理员审核上架",
      "ingest":   { "source": "sources/seg2.mp4" },
      "tts":      { "text": "……", "voice": "zh-CN-YunyangNeural", "rate": "+0%", "paragraph_gap": 0.3 },
      "subtitle": { "max_chars": 26, "lead": 0.1, "tail": 0.3, "gap": 0.02, "min_duration": 0.4 },
      "render":   { "trim_start": 0, "trim_end": 0, "speed": 1.4, "voice_delay": 0.4,
                    "tail_after_voice": 0.8, "duration_policy": "extend_video",
                    "min_auto_factor": 0.5, "voice_volume_db": 0,
                    "font_size": 46, "margin_v": 58, "outline": 3.5, "shadow": 1.5 }
    }
  },
  "assemble": {
    "segment_order": ["seg1", "seg2", "seg3", "seg4", "seg5", "seg6"],
    "intro": { "enabled": true, "image": "assets/intro.png", "duration": 5.0, "fade": 0.6 },
    "outro": { "enabled": true, "image": "assets/outro.png", "duration": 4.0, "fade": 0.6 },
    "bgm": { "enabled": false, "path": "", "volume_db": -24 },
    "loudness": { "enabled": false, "target_lufs": -16 },
    "output_name": "NFT数字藏品平台演示-成片.mp4"
  }
}
```

字段中文说明、取值范围与帮助文案都在 `registry.py` 的 `params` schema 中，页面参数表由其自动生成。

### 5.4 HTTP 接口（仅 127.0.0.1）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/state` | 全量状态：阶段注册表、参数、每阶段状态/键/产物/输入/报错、版本列表、当前任务 |
| POST | `/api/params` | 保存 `params`（自动重新计算过期状态并重渲染） |
| POST | `/api/run` | `{"action":"all"｜"stage"｜"downstream","stage":"tts","segment":"seg2","force":false}` 启动子进程任务；`force=true` 用于字幕「按配音重新对齐」 |
| GET | `/api/job` | 当前任务状态 + 任务日志尾部 |
| GET | `/api/itemlog?stage=&segment=` | 某阶段/分段最近一次运行日志（只读落盘文件） |
| GET / PUT | `/api/subtitles?segment=` | 读取 / 保存字幕条（保存时改动条自动锁定，并同步写 SRT） |
| POST | `/api/versions/restore` | `{"id":"v…"}` 把某历史版本设为当前 |
| GET | `/files/<相对路径>?v=<哈希>` | 预览/下载产物，支持 Range；`&download=1` 触发下载 |

执行器（`python -m pipeline.executor --project <工程> --action all|stage|downstream [--stage ... --segment ... --force]`）以子进程运行，HTTP 服务**不参与执行**，只读 `jobs/current.json`、`logs/`、`manifest.json` 与产物文件。

---

## 6. 测试与验收记录

```bash
python -m unittest discover -s tests -v      # 14 项单元测试：参数规范化哈希、字幕对齐、改动摘要、注册表、时间格式
```

端到端验收（真实 `ffmpeg 9.0.2` + `edge-tts 7.4.2` + 本地真实录屏，Web 服务 + 子进程执行器）：

| 验收项 | 结果 |
| --- | --- |
| 页面展示 5 个阶段（段级 4 + 全局 1）及每步状态/产物；可试听配音、查看字幕条、预览单段成片 | 通过 |
| 改 seg2 旁白文本：仅 `tts/subtitle/render_clip/assemble` 过期；`ingest` 与其他分段不受影响；重跑后字幕同步、新版本摘要「段2 · 配音合成 · 旁白文本」；`ingest:seg2` updatedAt 不变且标「缓存命中」 | 通过 |
| 改 seg2 字幕字号 46→56：仅 `render_clip:seg2` 与 `assemble` 过期；`tts/subtitle/ingest/其他分段` 未重跑；新版本摘要「段2 · 单段渲染 · 字幕字号」 | 通过 |
| 字幕编辑：改动条自动 `locked=true`；「按配音重新对齐」保留锁定条、其余重算；恢复原字幕后回滚到初始版本 | 通过 |
| 失败路径：非法裁剪区间 → 任务失败、阶段红字报错原文、`lastOk` 旧产物仍可访问、日志落盘；恢复参数后缓存命中恢复 | 通过 |
| 版本回滚：历史版本设为当前 → `latest` 切换、状态提示历史版本；恢复回当前版本成功 | 通过 |
| 单元测试 | 14/14 通过 |
| `npm`/构建 | 不需要构建（原生 JS/CSS + Python 标准库） |

> 说明：验收时使用真实录屏素材在本机运行；仓库本身不包含这些大素材与运行产物，克隆后可用 `scripts/make_demo_media.py` 的占位素材体验全流程。未做真实"断网/断 ffmpeg"故障注入之外的压力测试；本机单用户单任务（同时只允许一个执行器），未做多任务队列。

---

## 7. 明确不做

- 时间轴拖拽剪辑、特效/滤镜/转场、多轨道
- 实时预览（改完重跑该步再看）
- 联网服务或账号体系（仅本机 `127.0.0.1`；只 `edge-tts` 合成需要出网）
- 版本树 / 可视化 diff 编辑器（只保留版本列表 + 改动摘要 + 回滚）

## 8. 依赖与致谢

- [FFmpeg](https://ffmpeg.org/)：缩放补边、定格补尾、字幕烧录（libass）、混音、拼接、响度归一化
- [edge-tts](https://github.com/rany2/edge-tts)：微软 Edge 在线语音合成（含词级时间戳）
- Python 标准库 `http.server` / `subprocess` / `hashlib` / `json`
- 演示数据来自 NFT 数字藏品平台演示视频（6 段真实录屏 + 旁白稿 + 片头片尾）

## 9. 许可

MIT License（见 [LICENSE](LICENSE)），欢迎提 Issue / PR，约定见 [CONTRIBUTING.md](CONTRIBUTING.md)。
