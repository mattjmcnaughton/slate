"""Startup stays light: the Box waits only seconds for the port after a deploy."""

import subprocess
import sys

HEAVY = ("pydantic_ai", "openai", "fastmcp", "mcp")


def test_app_import_skips_the_agent_and_mcp_stacks():
    code = f"import sys, slate.app; print(','.join(m for m in {HEAVY!r} if m in sys.modules))"
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True)
    assert out.stdout.strip() == ""
