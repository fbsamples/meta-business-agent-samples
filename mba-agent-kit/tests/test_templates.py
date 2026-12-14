# Copyright (c) Meta Platforms, Inc. and affiliates.
# All rights reserved.
#
# This source code is licensed under the license found in the
# LICENSE file in the root directory of this source tree.

"""Every bundled template loads, validates against the schema, and has runnable evals."""

from __future__ import annotations

import shutil
import tempfile
import unittest
from pathlib import Path

import yaml
from mba.cli import TEMPLATES
from mba.config import load_agent

ENV: dict[str, str] = {"ORDERS_API_KEY": "secret-key-value"}
PHONE_MACRO = "WHATSAPP_PHONE_NUMBER"


def template_dirs() -> list[Path]:
    return sorted(p for p in TEMPLATES.iterdir() if (p / "agent.yaml").exists())


class TemplatesTest(unittest.TestCase):
    def test_every_template_loads_and_validates(self) -> None:
        for src in template_dirs():
            with self.subTest(template=src.name), tempfile.TemporaryDirectory() as tmp:
                dest = Path(tmp) / src.name
                shutil.copytree(src, dest)
                agent = load_agent(dest / "agent.yaml", ENV)
                self.assertTrue(agent["skills"])
                for skill in agent["skills"]:
                    self.assertTrue(skill.get("skill"), skill["title"])

    def test_every_tool_binds_the_customer_phone(self) -> None:
        for src in template_dirs():
            doc = yaml.safe_load((src / "agent.yaml").read_text())
            for connector in doc.get("connectors", []):
                for tool in connector["tools"]:
                    with self.subTest(template=src.name, tool=tool["name"]):
                        rd = tool["request_definition"]
                        params = {
                            **rd.get("path_parameters", {}),
                            **rd.get("query_parameters", {}),
                            **rd.get("body", {}).get("params", {}),
                        }
                        macros = [
                            p.get("binding", {}).get("macro") for p in params.values()
                        ]
                        self.assertIn(PHONE_MACRO, macros)

    def test_every_eval_has_turns_and_criteria(self) -> None:
        for src in template_dirs():
            for path in sorted((src / "evals").glob("*.yaml")):
                with self.subTest(template=src.name, scenario=path.stem):
                    doc = yaml.safe_load(path.read_text())
                    self.assertTrue(doc.get("turns"))
                    self.assertTrue(all(t.get("user") for t in doc["turns"]))
                    self.assertTrue(doc.get("success_criteria"))


if __name__ == "__main__":
    unittest.main()
