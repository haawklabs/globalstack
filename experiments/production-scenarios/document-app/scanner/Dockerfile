FROM python:3.15-slim-bookworm@sha256:498829c717b1e59fc42f0e7865eafe4e04ca0f70a3769d4ae70ba218df54507c
RUN apt-get update && apt-get install --no-install-recommends -y \
    clamav clamav-daemon clamdscan clamav-freshclam yara poppler-utils tesseract-ocr tesseract-ocr-eng util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --uid 10001 --no-create-home scanner
WORKDIR /app
COPY worker.py server.py daemon.py rules.yar /app/
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
USER 10001:10001
EXPOSE 8080
CMD ["python", "/app/server.py"]
