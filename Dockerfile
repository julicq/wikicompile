FROM python:3.12-slim

WORKDIR /app

COPY pyproject.toml ./
COPY wikicompile/ wikicompile/
COPY docker-entrypoint.sh /usr/local/bin/

RUN pip install --no-cache-dir -e .

ENV WIKICOMPILE_PROJECT=/data

EXPOSE 8765

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["wikicompile", "serve-web", "-p", "/data", "--host", "0.0.0.0", "--port", "8765"]
