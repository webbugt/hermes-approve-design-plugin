"""Install shim for `hermes plugins install` (the installer takes the repo root).

All code lives in plugin/ (source of truth). This file only re-exports `register`
so the repo root is a valid Hermes plugin directory. Do not add logic here.
"""

from __future__ import annotations

from .plugin import register

__all__ = ["register"]
