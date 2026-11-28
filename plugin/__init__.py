"""Hermes plugin: design review publish + kanban apply (SPEC section 12).

Registers two tools in the `design_approve` toolset. Installing or enabling
the plugin in a profile is a config change that needs the user's OK; nothing
here does it.
"""

from __future__ import annotations

from . import tools


def register(ctx) -> None:
    ctx.register_tool(
        name="design_publish",
        toolset=tools.TOOLSET,
        schema=tools.DESIGN_PUBLISH_SCHEMA,
        handler=tools.handle_design_publish,
        description=tools.DESIGN_PUBLISH_SCHEMA["description"],
        emoji="📐",
    )
    ctx.register_tool(
        name="design_apply_plan",
        toolset=tools.TOOLSET,
        schema=tools.DESIGN_APPLY_PLAN_SCHEMA,
        handler=tools.handle_design_apply_plan,
        description=tools.DESIGN_APPLY_PLAN_SCHEMA["description"],
        emoji="✅",
    )
