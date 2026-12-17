"""The coach's tools (Garmin, Strava, plan, goals, events, knowledge) as a local MCP server for Claude Code.

Claude Code starts this process for each coach reply (`python -m cycling_coach.mcp_server`) and talks to it over stdio.
It uses the same tool functions as the API engine, so both engines behave the same.
"""

from __future__ import annotations

import logging
import sys

import anyio
import mcp.types as types
from mcp.server.lowlevel import Server
from mcp.server.stdio import stdio_server

# stdout is the MCP channel: every log line must go to stderr.
logging.basicConfig(level=logging.WARNING, stream=sys.stderr)

from .coach import TOOLS  # noqa: E402

_BY_NAME = {t.name: t for t in TOOLS}


async def _list_tools(ctx, params) -> types.ListToolsResult:
    return types.ListToolsResult(tools=[
        types.Tool(name=t.name, description=t.description or "", inputSchema=t.input_schema) for t in TOOLS
    ])


async def _call_tool(ctx, params: types.CallToolRequestParams) -> types.CallToolResult:
    tool = _BY_NAME.get(params.name)
    if tool is None:
        return types.CallToolResult(content=[types.TextContent(text=f"Unknown tool {params.name}")], isError=True)
    try:
        result = await anyio.to_thread.run_sync(tool.call, params.arguments or {})
        text = result if isinstance(result, str) else str(result)
        return types.CallToolResult(content=[types.TextContent(text=text)])
    except Exception as exc:
        logging.exception("tool %s failed", params.name)
        return types.CallToolResult(content=[types.TextContent(text=f"Error: {type(exc).__name__}: {exc}")], isError=True)


server = Server("coach", on_list_tools=_list_tools, on_call_tool=_call_tool)


async def _main() -> None:
    async with stdio_server() as (read, write):
        await server.run(read, write, server.create_initialization_options())


if __name__ == "__main__":
    anyio.run(_main)
