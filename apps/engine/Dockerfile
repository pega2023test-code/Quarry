# Quarry engine: Python 3.13 + headless Chromium (Playwright / crawl4ai).
# Build context is apps/engine (see render.yaml). Runs as a non-root user.
FROM python:3.13-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers \
    CRAWL4_AI_BASE_DIRECTORY=/home/quarry

COPY --from=ghcr.io/astral-sh/uv:0.11 /uv /usr/local/bin/uv

WORKDIR /app

# Dependencies first (cached until the lockfile changes).
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project

# Chromium and its system libraries, then crawl4ai's own setup.
RUN uv run --no-sync playwright install --with-deps chromium \
    && useradd --create-home --uid 10001 quarry \
    && mkdir -p /home/quarry \
    && chown -R quarry:quarry /home/quarry /opt/pw-browsers /app
RUN uv run --no-sync crawl4ai-setup

COPY quarry_engine ./quarry_engine
RUN uv sync --frozen --no-dev && chown -R quarry:quarry /app

USER quarry
EXPOSE 8080
ENV PORT=8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s CMD python -c "import urllib.request,os;urllib.request.urlopen('http://127.0.0.1:'+os.environ.get('PORT','8080')+'/health',timeout=4)"
CMD ["uv", "run", "--no-sync", "python", "-m", "quarry_engine.main"]
