# -*- coding: utf-8 -*-
"""阶段 1 · 素材分段（ingest）

登记每段录屏素材：探测媒体信息、计算内容哈希，产物 meta.json 作为下游的素材指纹。
统一接口：run(ctx, params, inputs) -> {"meta": {...}}
"""
from __future__ import annotations

import json

from .. import util


def run(ctx, params, inputs):
    source = inputs["source"]
    info = util.probe(source)
    digest = util.sha256_file(source)
    meta = {
        "source": str(params.get("source") or ""),
        "duration": info["duration"],
        "width": info["width"],
        "height": info["height"],
        "fps": info["fps"],
        "size": info["size"],
        "hasAudio": info["has_audio"],
        "sha256": digest,
    }
    util.atomic_write_json(ctx.workdir / "meta.json", meta)
    ctx.log(
        "素材：%s | %.2fs | %dx%d | fps=%s | %s | sha256=%s…"
        % (params.get("source"), info["duration"], info["width"], info["height"],
           info["fps"], util.human_size(info["size"]), digest[:12])
    )
    return {"meta": meta}
