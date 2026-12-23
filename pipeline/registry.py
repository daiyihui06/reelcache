# -*- coding: utf-8 -*-
"""阶段注册表：流水线的阶段列表、依赖关系、参数表单描述全部集中在这里。

页面完全按本文件渲染，新增/替换阶段只需改注册表 + 新增一个 stages/<id>.py。
每个阶段模块统一接口：
    run(ctx, params: dict, inputs: dict) -> {"meta": {...}}    # 产物写进 ctx.workdir
"""

STAGE_ORDER = ["ingest", "tts", "subtitle", "render_clip", "assemble"]

VOICE_OPTIONS = [
    {"value": "zh-CN-YunyangNeural", "label": "云扬 · 男声（沉稳播音）"},
    {"value": "zh-CN-YunxiNeural", "label": "云希 · 男声（年轻）"},
    {"value": "zh-CN-YunjianNeural", "label": "云健 · 男声（解说）"},
    {"value": "zh-CN-XiaoxiaoNeural", "label": "晓晓 · 女声（亲切）"},
    {"value": "zh-CN-XiaoyiNeural", "label": "晓伊 · 女声（活泼）"},
]

DURATION_POLICIES = [
    {"value": "extend_video", "label": "定格补尾：画面定格拉长到配音结束"},
    {"value": "speed_match", "label": "变速匹配：自动放慢画面到与配音同长（有下限保护）"},
    {"value": "truncate_voice", "label": "截断配音：配音截到画面结束（会截掉旁白）"},
    {"value": "pad_silence", "label": "补静默：不拉长画面，配音随画面结束"},
]

STAGES = {
    "ingest": {
        "id": "ingest",
        "index": 1,
        "name": "素材分段",
        "scope": "segment",
        "depends": [],
        "version": 1,
        "description": "登记每个分段的原始录屏：探测时长、分辨率、帧率并计算内容哈希，作为裁剪变速的输入。",
        "engine": "无重编码，纯探测（秒级）",
        "params": [
            {
                "key": "source",
                "label": "录屏素材路径（相对项目目录）",
                "type": "text",
                "help": "例如 sources/seg1.mp4。换素材后本段与下游自动标记过期；素材未落盘会直接报错。",
            },
        ],
        "outputs": [{"name": "meta.json", "label": "素材指纹与媒体信息"}],
    },
    "tts": {
        "id": "tts",
        "index": 2,
        "name": "配音合成",
        "scope": "segment",
        "depends": [],
        "version": 1,
        "description": "用 edge-tts 把旁白文本合成为配音，保留词级时间戳供字幕对齐。多段文本（每行一段）之间插入固定停顿。",
        "engine": "edge-tts（联网合成，可缓存）",
        "params": [
            {
                "key": "text",
                "label": "旁白文本",
                "type": "textarea",
                "rows": 5,
                "help": "每行视为一个段落，段落之间自动插入停顿；修改后本段及下游（字幕/渲染/拼接）变为已过期，其他分段不受影响。",
            },
            {
                "key": "voice",
                "label": "音色",
                "type": "select",
                "options": VOICE_OPTIONS,
                "help": "edge-tts 中文音色。换音色会重新合成。",
            },
            {
                "key": "rate",
                "label": "语速",
                "type": "text",
                "help": "相对正常语速的偏移，例如 +0%、+10%、-5%。格式错误会由边缘服务或解析器报错。",
            },
            {
                "key": "paragraph_gap",
                "label": "段落停顿（秒）",
                "type": "number",
                "min": 0,
                "max": 5,
                "step": 0.1,
                "help": "仅当文本有多段时生效。",
            },
        ],
        "outputs": [{"name": "voice.mp3", "label": "配音音频"}, {"name": "words.json", "label": "词级时间戳"}],
    },
    "subtitle": {
        "id": "subtitle",
        "index": 3,
        "name": "字幕对齐",
        "scope": "segment",
        "depends": ["tts"],
        "version": 1,
        "description": "根据配音的词级时间戳把旁白切成字幕条，输出可编辑的 JSON 与 SRT。人工改过的字幕条会被锁定，重跑时保留不覆盖。",
        "engine": "纯 Python 对齐（毫秒级）",
        "params": [
            {"key": "max_chars", "label": "每条字幕最多字数", "type": "number", "min": 8, "max": 60, "step": 1,
             "help": "优先按句号/问号/分号断句，长句再按逗号切分，避免单条字幕过长。"},
            {"key": "lead", "label": "提前出现（秒）", "type": "number", "min": 0, "max": 1, "step": 0.01,
             "help": "字幕比配音提前出现的时间。"},
            {"key": "tail", "label": "延后消失（秒）", "type": "number", "min": 0, "max": 1.5, "step": 0.01,
             "help": "字幕比配音延后消失的时间，相邻字幕不重叠。"},
            {"key": "gap", "label": "相邻字幕最小间隔（秒）", "type": "number", "min": 0, "max": 0.5, "step": 0.01},
            {"key": "min_duration", "label": "最短显示时长（秒）", "type": "number", "min": 0.1, "max": 3, "step": 0.05},
        ],
        "outputs": [{"name": "subtitles/<段>.json", "label": "可编辑字幕（含锁定标记）"},
                    {"name": "subtitles/<段>.srt", "label": "SRT 字幕（可下载）"}],
    },
    "render_clip": {
        "id": "render_clip",
        "params_key": "render",
        "index": 4,
        "name": "单段渲染",
        "scope": "segment",
        "depends": ["ingest", "subtitle"],
        "version": 1,
        "description": "按裁剪起止与速度处理录屏，烧录字幕、混入配音，输出带字幕的单段成片（1920×1080 / 30fps / H.264 + AAC）。",
        "engine": "ffmpeg（重编码，约 10–30 秒/段）",
        "params": [
            {"key": "trim_start", "label": "裁剪起点（秒）", "type": "number", "min": 0, "max": 3600, "step": 0.1,
             "help": "从录屏第几秒开始取，0 表示从开头。"},
            {"key": "trim_end", "label": "裁剪终点（秒）", "type": "number", "min": 0, "max": 3600, "step": 0.1,
             "help": "取到第几秒，0 表示到录屏结尾。必须大于裁剪起点（否则报错并保留旧产物）。"},
            {"key": "speed", "label": "画面速度倍率", "type": "number", "min": 0.25, "max": 4, "step": 0.05,
             "help": "1.0 为原速；>1 加速（压缩等待画面），<1 放慢。只影响画面，配音与字幕时间轴不变。"},
            {"key": "voice_delay", "label": "配音延后开始（秒）", "type": "number", "min": 0, "max": 10, "step": 0.1,
             "help": "每段画面开头留白多久再起配音，字幕同步顺延。"},
            {"key": "tail_after_voice", "label": "配音结束后保留画面（秒）", "type": "number", "min": 0, "max": 10, "step": 0.1,
             "help": "目标时长至少 = 配音延后 + 配音时长 + 该值。"},
            {"key": "duration_policy", "label": "时长策略（画面短于配音时）", "type": "select", "options": DURATION_POLICIES,
             "help": "画面（裁剪+变速后）比配音短时的显式处理方式；画面更长时总是自动补静音。策略实际生效情况会写入日志与本段信息。"},
            {"key": "min_auto_factor", "label": "变速匹配最低倍率", "type": "number", "min": 0.25, "max": 1, "step": 0.05,
             "help": "仅「变速匹配」策略生效：需要放慢到低于该倍率时，自动退回「定格补尾」并给出警告。"},
            {"key": "voice_volume_db", "label": "配音音量（dB）", "type": "number", "min": -30, "max": 12, "step": 0.5},
            {"key": "font_size", "label": "字幕字号", "type": "number", "min": 24, "max": 96, "step": 1,
             "help": "ASS 样式字号（PlayRes 1920×1080）。只改它时只有本阶段与拼接会过期。"},
            {"key": "margin_v", "label": "字幕距底部（像素）", "type": "number", "min": 0, "max": 400, "step": 2},
            {"key": "outline", "label": "描边粗细", "type": "number", "min": 0, "max": 8, "step": 0.5},
            {"key": "shadow", "label": "阴影深度", "type": "number", "min": 0, "max": 6, "step": 0.5},
        ],
        "outputs": [{"name": "clip.mp4", "label": "单段成片（带字幕与配音）"}, {"name": "subs.ass", "label": "字幕样式文件"}],
    },
    "assemble": {
        "id": "assemble",
        "index": 5,
        "name": "拼接成片",
        "scope": "global",
        "depends": ["render_clip"],
        "version": 1,
        "description": "按分段顺序拼接片头、各段成片与片尾，可选背景音乐与响度归一化，导出新版本（旧版保留可回放对比）。",
        "engine": "ffmpeg（流复制拼接，秒级；含 BGM/响度时重编码音频）",
        "params": [
            {"key": "segment_order", "label": "分段顺序", "type": "order",
             "help": "调整片头之后各分段的播放顺序，上下移动即可。"},
            {"key": "intro.enabled", "label": "启用片头", "type": "checkbox"},
            {"key": "intro.image", "label": "片头图片（相对项目目录）", "type": "text",
             "help": "例如 assets/intro.png，任意比例会缩放补边到 1920×1080。"},
            {"key": "intro.duration", "label": "片头时长（秒）", "type": "number", "min": 0, "max": 30, "step": 0.5},
            {"key": "intro.fade", "label": "片头淡入淡出（秒）", "type": "number", "min": 0, "max": 3, "step": 0.1},
            {"key": "outro.enabled", "label": "启用片尾", "type": "checkbox"},
            {"key": "outro.image", "label": "片尾图片（相对项目目录）", "type": "text"},
            {"key": "outro.duration", "label": "片尾时长（秒）", "type": "number", "min": 0, "max": 30, "step": 0.5},
            {"key": "outro.fade", "label": "片尾淡入淡出（秒）", "type": "number", "min": 0, "max": 3, "step": 0.1},
            {"key": "bgm.enabled", "label": "启用背景音乐", "type": "checkbox"},
            {"key": "bgm.path", "label": "背景音乐文件（相对项目目录）", "type": "text",
             "help": "例如 assets/bgm.mp3；不足全片时长会自动循环，按设定音量混入。"},
            {"key": "bgm.volume_db", "label": "背景音乐音量（dB）", "type": "number", "min": -60, "max": 0, "step": 1},
            {"key": "loudness.enabled", "label": "启用响度归一化（loudnorm）", "type": "checkbox"},
            {"key": "loudness.target_lufs", "label": "目标响度（LUFS）", "type": "number", "min": -30, "max": -8, "step": 0.5},
            {"key": "output_name", "label": "成片文件名", "type": "text",
             "help": "导出到 out/versions/<版本>/ 下的文件名，可用于下载。"},
        ],
        "outputs": [{"name": "out/versions/<版本>/final.mp4", "label": "成片（版本化保存）"}],
    },
}


def stage_list():
    """给前端渲染用的阶段列表（含依赖与参数表单描述）。"""
    out = []
    for sid in STAGE_ORDER:
        s = STAGES[sid]
        out.append({
            "id": s["id"],
            "paramsKey": s.get("params_key", s["id"]),
            "index": s["index"],
            "name": s["name"],
            "scope": s["scope"],
            "depends": s["depends"],
            "description": s["description"],
            "engine": s["engine"],
            "params": s["params"],
            "outputs": s["outputs"],
        })
    return out


def param_label(stage_id, key):
    for f in STAGES.get(stage_id, {}).get("params", []):
        if f["key"] == key:
            return f["label"]
    return None
