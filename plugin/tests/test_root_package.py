"""The repo root is an installable Hermes plugin that only re-exports plugin/.

`hermes plugins install` takes the repo root. Loading it the way Hermes does (as
`hermes_plugins.<slug>`, __path__ = the root) must yield the same register() as plugin/.
"""

from __future__ import annotations

import importlib.util
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
INSTALL_NAME = "hermes-approve-design-plugin"


def _manifest(path: Path) -> dict:
    """Tiny reader for the flat manifests used here (scalars and one-level string lists)."""
    out: dict = {}
    key = None
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        m = re.match(r"^(\w+):\s*(.*)$", line)
        if m:
            key, val = m.group(1), m.group(2).strip().strip('"')
            out[key] = val if val else []
        elif key and line.strip().startswith("- "):
            out[key].append(line.strip()[2:].strip())
    return out


def test_root_manifest_name_matches_the_install_name():
    root = _manifest(REPO / "plugin.yaml")
    assert root["name"] == INSTALL_NAME
    assert root["provides_tools"] == ["design_publish", "design_apply_plan"]


def test_root_manifest_matches_plugin_manifest_except_name():
    root = _manifest(REPO / "plugin.yaml")
    inner = _manifest(REPO / "plugin" / "plugin.yaml")
    assert inner["name"] == "design_approve"
    root.pop("name"), inner.pop("name")
    assert root == inner, "root plugin.yaml drifted from plugin/plugin.yaml"


def test_root_init_only_reexports_register():
    src = (REPO / "__init__.py").read_text(encoding="utf-8")
    assert "from .plugin import register" in src
    assert not re.search(r"^\s*(def|class)\s", src, re.M), "no logic in the root shim"


def test_root_loads_like_hermes_and_registers_both_tools():
    module_name = "hermes_plugins.hadp_root_test"
    spec = importlib.util.spec_from_file_location(
        module_name, REPO / "__init__.py", submodule_search_locations=[str(REPO)]
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    module.__package__ = module_name
    module.__path__ = [str(REPO)]
    sys.modules.setdefault("hermes_plugins", type(sys)("hermes_plugins")).__path__ = []
    sys.modules[module_name] = module
    try:
        spec.loader.exec_module(module)

        registered = []

        class Ctx:
            def register_tool(self, name, toolset, schema, handler, **kw):
                registered.append((name, toolset))

        module.register(Ctx())
        assert registered == [("design_publish", "design_approve"), ("design_apply_plan", "design_approve")]
        # the code is the one in plugin/, not a copy
        inner = sys.modules[f"{module_name}.plugin"]
        assert Path(inner.__file__).resolve() == (REPO / "plugin" / "__init__.py").resolve()
        assert module.register is inner.register
    finally:
        for name in [n for n in sys.modules if n == module_name or n.startswith(module_name + ".")]:
            del sys.modules[name]
