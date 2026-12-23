# -*- coding: utf-8 -*-
"""核心逻辑单元测试（不依赖网络、ffmpeg 与素材）。

运行：python -m unittest discover -s tests -v
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from pipeline import engine, registry, util  # noqa: E402
from pipeline.stages import subtitle  # noqa: E402


class TestCanonicalHash(unittest.TestCase):
    def test_int_float_equivalent(self):
        self.assertEqual(util.sha256_obj({"speed": 1, "gap": 0}), util.sha256_obj({"speed": 1.0, "gap": 0.0}))

    def test_float_rounding(self):
        self.assertEqual(util.sha256_obj({"speed": 1.15}), util.sha256_obj({"speed": 1.1500000001}))

    def test_bool_differs_from_int(self):
        self.assertNotEqual(util.sha256_obj({"enabled": True}), util.sha256_obj({"enabled": 1}))

    def test_different_values_differ(self):
        self.assertNotEqual(util.sha256_obj({"speed": 1.0}), util.sha256_obj({"speed": 1.4}))


class TestSubtitleAlign(unittest.TestCase):
    def test_split_sentences(self):
        parts = subtitle.split_sentences("第一句话。第二句话，还是第二句！最后一句？", 26)
        self.assertEqual(len(parts), 3)
        self.assertTrue(parts[0].startswith("第一句话"))
        self.assertTrue(parts[2].endswith("？"))

    def test_align_with_word_boundaries(self):
        words = [
            {"text": "你好", "start": 0.0, "end": 0.5},
            {"text": "世界", "start": 0.5, "end": 1.0},
            {"text": "再见", "start": 1.2, "end": 1.8},
        ]
        cues, mode = subtitle.align_cues(
            "你好世界。再见。", words, 1.8,
            {"max_chars": 26, "lead": 0.1, "tail": 0.3, "gap": 0.02, "min_duration": 0.4},
        )
        self.assertEqual(mode, "word_boundary")
        self.assertEqual(len(cues), 2)
        self.assertEqual(cues[0]["text"], "你好世界。")
        self.assertEqual(cues[1]["text"], "再见。")
        self.assertLessEqual(cues[0]["start"], 0.0 + 1e-6)
        # 延后 0.3s 但不得与下一条（提前 0.1s 出现 = 1.1s）重叠，间隔 0.02s → 1.08s
        self.assertAlmostEqual(cues[0]["end"], 1.08, places=2)
        self.assertAlmostEqual(cues[1]["start"], 1.1, places=2)
        self.assertTrue(all(not c["locked"] for c in cues))

    def test_align_fallback_proportional(self):
        cues, mode = subtitle.align_cues(
            "没有词级时间戳也能对齐。备用方案。", [],
            4.0, {"max_chars": 26, "lead": 0.1, "tail": 0.3, "gap": 0.02, "min_duration": 0.4},
        )
        self.assertEqual(mode, "proportional")
        self.assertEqual(len(cues), 2)
        self.assertLess(cues[0]["start"], cues[1]["start"])


class TestChangeSummary(unittest.TestCase):
    def base_params(self):
        return {
            "segments": {
                "seg1": {
                    "label": "段1 首页",
                    "tts": {"text": "原文", "voice": "v", "rate": "+0%", "paragraph_gap": 0.3},
                    "render": {"font_size": 46, "speed": 1.0},
                }
            },
            "assemble": {"intro": {"duration": 5.0}},
        }

    def test_first_generation(self):
        self.assertEqual(engine.change_summary(None, self.base_params()), ["首次生成"])

    def test_no_change(self):
        self.assertEqual(engine.change_summary(self.base_params(), self.base_params()), ["参数未变化（上游产物已更新）"])

    def test_label_text_and_font(self):
        old = self.base_params()
        new = self.base_params()
        new["segments"]["seg1"]["tts"]["text"] = "改过的文本"
        new["segments"]["seg1"]["render"]["font_size"] = 56
        labels = engine.change_summary(old, new)
        self.assertTrue(any("旁白文本" in x for x in labels), labels)
        self.assertTrue(any("字幕字号" in x for x in labels), labels)

    def test_number_type_not_treated_as_change(self):
        old = self.base_params()
        new = self.base_params()
        new["segments"]["seg1"]["render"]["speed"] = 1
        self.assertEqual(engine.change_summary(old, new), ["参数未变化（上游产物已更新）"])


class TestMisc(unittest.TestCase):
    def test_registry_stage_order(self):
        self.assertEqual(registry.STAGE_ORDER, ["ingest", "tts", "subtitle", "render_clip", "assemble"])
        for sid in registry.STAGE_ORDER:
            st = registry.STAGES[sid]
            self.assertTrue((REPO_ROOT / "pipeline" / "stages" / f"{sid}.py").is_file(), sid)
            self.assertEqual(st["id"], sid)

    def test_time_formats(self):
        self.assertEqual(util.srt_time(61.5), "00:01:01,500")
        self.assertEqual(util.ass_time(61.5), "0:01:01.50")
        self.assertAlmostEqual(util.parse_time_text("01:02.5"), 62.5)

    def test_describe_param_path(self):
        params = {"segments": {"seg2": {"label": "段2 创作者铸造"}}}
        label = engine.describe_param_path("segments.seg2.render.font_size", params)
        self.assertIn("单段渲染", label)
        self.assertIn("字幕字号", label)


if __name__ == "__main__":
    unittest.main()
