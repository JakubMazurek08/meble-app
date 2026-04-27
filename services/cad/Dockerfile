FROM mambaorg/micromamba:1.5.10

USER root
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    libgl1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    MAMBA_DOCKERFILE_ACTIVATE=1

# CadQuery/OpenCASCADE stack is most reliable via conda-forge.
RUN micromamba install -y -n base -c conda-forge \
      python=3.12 \
      cadquery \
      fastapi \
      uvicorn \
      pydantic \
      python-multipart \
    && micromamba clean --all --yes

COPY app /app/app

EXPOSE 8000

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]

