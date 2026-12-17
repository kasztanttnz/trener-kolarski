FROM python:3.12-slim
COPY --from=ghcr.io/astral-sh/uv:0.13.10 /uv /bin/uv
# Claude Code: the coach runs on the owner's Claude plan, logged in with CLAUDE_CODE_OAUTH_TOKEN from .env
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates bash git \
 && curl -fsSL https://claude.ai/install.sh | bash \
 && rm -rf /var/lib/apt/lists/*
ENV PATH="/root/.local/bin:${PATH}" COACH_CLAUDE_BIN=/root/.local/bin/claude COACH_IN_DOCKER=1
WORKDIR /app
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy COACH_DATA_DIR=/data
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
COPY src ./src
COPY .agents/skills/cycling-training ./.agents/skills/cycling-training
RUN uv sync --frozen --no-dev
VOLUME /data
EXPOSE 8787
CMD ["uv", "run", "--no-sync", "coach", "serve"]
